import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { DebugLevel, Extension, PGlite, PGliteOptions } from "@electric-sql/pglite";

import { getErrMsg } from "../../error";
import { EmulatorLogger } from "../emulatorLogger";
import { Emulators } from "../types";
import { PGliteMux } from "./pgliteMux";

// Avoid tsc/ts-node rewriting import() into require() and bypass webpack's require (see src/streamJson.ts).
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importModule = new Function("url", "return import(url)") as (url: string) => Promise<unknown>;
/* eslint-disable camelcase */
declare const __webpack_require__: unknown;
declare const __non_webpack_require__: NodeRequire;
const nodeRequire: NodeRequire =
  typeof __webpack_require__ === "function" ? __non_webpack_require__ : require;
/* eslint-enable camelcase */

const DATA_SUBDIR = "sql_pg17";

const EXTENSION_SPECS: ReadonlyArray<readonly [subpath: string, exportName: string]> = [
  ["vector", "vector"],
  ["contrib/uuid_ossp", "uuid_ossp"],
  ["contrib/pgcrypto", "pgcrypto"],
  ["contrib/unaccent", "unaccent"],
  ["contrib/citext", "citext"],
  ["contrib/pg_trgm", "pg_trgm"],
  ["contrib/hstore", "hstore"],
  ["contrib/fuzzystrmatch", "fuzzystrmatch"],
  ["contrib/btree_gin", "btree_gin"],
  ["contrib/btree_gist", "btree_gist"],
];

async function loadExtensions(): Promise<Record<string, Extension>> {
  const entries = await Promise.all(
    EXTENSION_SPECS.map(async ([subpath, exportName]) => {
      const specifier = `@electric-sql/pglite/${subpath}`;
      const mod = (await importModule(
        pathToFileURL(nodeRequire.resolve(specifier)).href,
      )) as Record<string, Extension | undefined>;
      const ext = mod[exportName];
      if (!ext) throw new Error(`Missing PGlite extension "${exportName}" from ${specifier}`);
      return [exportName, ext] as const;
    }),
  );
  return Object.fromEntries(entries);
}

interface EmscriptenFsLike {
  readFile(filePath: string, opts: { encoding: "utf8" }): string;
  writeFile(filePath: string, data: string): void;
}

function markVectorExtensionTrusted(db: PGlite, logger: EmulatorLogger): void {
  const prefix = db.Module?.WASM_PREFIX || "/pglite";
  const controlPath = `${prefix}/share/postgresql/extension/vector.control`;
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
  const emFs: EmscriptenFsLike | undefined = db.Module?.FS;
  if (!emFs) {
    logger.log(
      "WARN",
      `Unable to mark pgvector trusted: Emscripten FS unavailable (${controlPath})`,
    );
    return;
  }
  try {
    const content = emFs.readFile(controlPath, { encoding: "utf8" });
    if (/^\s*trusted\s*=\s*true\b/m.test(content)) return;
    emFs.writeFile(
      controlPath,
      content.endsWith("\n") ? `${content}trusted = true\n` : `${content}\ntrusted = true\n`,
    );
  } catch (err: unknown) {
    logger.log("WARN", `Unable to mark pgvector trusted at ${controlPath}: ${getErrMsg(err)}`);
  }
}

/** Configuration options for {@link SqlPostgresServer}. */
export interface SqlPostgresServerOptions {
  /** Base directory for persistent PGlite storage (`<dataDirectory>/sql_pg17`). In-memory when omitted. */
  dataDirectory?: string;
  debug?: boolean;
}

/** Local PostgreSQL TCP server backed by PGlite 0.4.6 and {@link PGliteMux}. */
export class SqlPostgresServer {
  private readonly dataDirectory?: string;
  private readonly debugLevel: DebugLevel;
  private readonly logger = EmulatorLogger.forEmulator(Emulators.DATACONNECT);

  private db: PGlite | undefined;
  private mux: PGliteMux | undefined;
  private server: net.Server | undefined;
  private startPromise: Promise<net.Server> | undefined;
  private stopPromise: Promise<void> | undefined;
  private stopped = false;

  constructor(options: SqlPostgresServerOptions = {}) {
    this.dataDirectory = options.dataDirectory;
    this.debugLevel = options.debug ? 1 : 0;
  }

  /** Initializes PGlite and starts listening for PostgreSQL v3 TCP connections. */
  public start(host = "127.0.0.1", port = 0): Promise<net.Server> {
    if (this.stopped) return Promise.reject(new Error("SqlPostgresServer is stopped"));
    if (this.server) return Promise.resolve(this.server);
    if (!this.startPromise) {
      this.startPromise = this.startImpl(host, port).finally(() => {
        this.startPromise = undefined;
      });
    }
    return this.startPromise;
  }

  /** Stops the TCP server, aborts active/queued multiplexer work, and closes PGlite. */
  public stop(): Promise<void> {
    this.stopped = true;
    if (!this.stopPromise) this.stopPromise = this.stopImpl();
    return this.stopPromise;
  }

  private async startImpl(host: string, port: number): Promise<net.Server> {
    const { db, mux } = await this.initialize();
    const server = net.createServer((socket) => mux.attach(socket));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      if (this.stopped) {
        throw new Error("SqlPostgresServer stopped during start");
      }
    } catch (err: unknown) {
      const serverClosed = server.listening
        ? new Promise<void>((resolve) => server.close(() => resolve()))
        : undefined;
      await mux.stop().catch(() => undefined);
      if (serverClosed) await serverClosed;
      await db.close().catch(() => undefined);
      throw err;
    }
    this.db = db;
    this.mux = mux;
    this.server = server;
    return server;
  }

  private async stopImpl(): Promise<void> {
    if (this.startPromise) await this.startPromise.catch(() => undefined);
    const server = this.server;
    const mux = this.mux;
    const db = this.db;
    this.server = undefined;
    this.mux = undefined;
    this.db = undefined;
    const serverClosed = server
      ? new Promise<void>((resolve) => server.close(() => resolve()))
      : undefined;
    if (mux) await mux.stop();
    if (serverClosed) await serverClosed;
    if (db) await db.close().catch(() => undefined);
  }

  private async initialize(): Promise<{ db: PGlite; mux: PGliteMux }> {
    const opts: PGliteOptions = { debug: this.debugLevel, extensions: await loadExtensions() };
    if (this.dataDirectory) {
      const pgDir = path.join(this.dataDirectory, DATA_SUBDIR);
      await fs.mkdir(pgDir, { recursive: true });
      opts.dataDir = pgDir;
    }
    if (this.stopped) throw new Error("SqlPostgresServer stopped during start");
    const db = new PGlite(opts);
    try {
      await db.waitReady;
      if (this.stopped) throw new Error("SqlPostgresServer stopped during start");
      markVectorExtensionTrusted(db, this.logger);
      // Enables non-superuser roles to run CREATE EXTENSION.
      await db.exec("GRANT CREATE ON DATABASE postgres TO PUBLIC;");
      if (this.stopped) throw new Error("SqlPostgresServer stopped during start");
      const mux = new PGliteMux(db, {
        logger: { warn: (msg) => this.logger.log("WARN", msg) },
      });
      return { db, mux };
    } catch (err: unknown) {
      await db.close().catch(() => undefined);
      throw err;
    }
  }
}
