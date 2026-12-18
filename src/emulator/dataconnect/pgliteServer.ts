// https://github.com/supabase-community/pg-gateway

import { DebugLevel, Extension, PGlite, PGliteOptions } from "@electric-sql/pglite";
import * as net from "node:net";
import { Readable, Writable } from "node:stream";
import * as fs from "fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as zlib from "node:zlib";

// Built with `new Function` so neither tsc nor ts-node (which transpiles
// src/dynamicImport.js under mocha) can rewrite import() into require().
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importModule = new Function("url", "return import(url)") as (url: string) => Promise<unknown>;

/* eslint-disable camelcase */
declare const __webpack_require__: unknown;
declare const __non_webpack_require__: NodeRequire;
const nodeRequire: NodeRequire =
  typeof __webpack_require__ === "function" ? __non_webpack_require__ : require;
/* eslint-enable camelcase */

function loadEsm<T>(specifier: string): Promise<T> {
  return importModule(pathToFileURL(nodeRequire.resolve(specifier)).href) as Promise<T>;
}

interface VectorModule {
  vector: Extension;
}

interface UuidOsspModule {
  uuid_ossp: Extension;
}

interface PgDumpModule {
  pgDump: (opts: { pg: PGlite; args?: string[] }) => Promise<Blob>;
}

import {
  getMessages,
  PostgresConnection,
  type PostgresConnectionOptions,
  FrontendMessageCode,
  BackendMessageCode,
} from "pg-gateway";
import { logger } from "../../logger";
import { hasMessage, FirebaseError } from "../../error";
import { moveAll } from "../../fsutils";
import { StringDecoder } from "node:string_decoder";

export const TRUNCATE_TABLES_SQL = `
DO $do$
DECLARE _clear text;
BEGIN
   SELECT 'TRUNCATE TABLE ' || string_agg(oid::regclass::text, ', ') || ' CASCADE'
    FROM   pg_class
    WHERE  relkind = 'r'
    AND    relnamespace = 'public'::regnamespace
   INTO _clear;
  EXECUTE COALESCE(_clear, 'select now()');
END
$do$;`;

const decoder = new StringDecoder();

const PG16_VERSION = "16";
const TAR_BLOCK_SIZE = 512;
const GZIP_MAGIC_BYTE_0 = 0x1f;
const GZIP_MAGIC_BYTE_1 = 0x8b;

/**
 * Reads `PG_VERSION` from a tar or gzipped tar buffer created by PGlite's `dumpDataDir`.
 */
export function getTarPgVersion(archive: Buffer): string | undefined {
  let tarBuf = archive;
  if (archive.length >= 2 && archive[0] === GZIP_MAGIC_BYTE_0 && archive[1] === GZIP_MAGIC_BYTE_1) {
    try {
      tarBuf = zlib.gunzipSync(archive);
    } catch {
      return undefined;
    }
  }

  let offset = 0;
  while (offset + TAR_BLOCK_SIZE <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + TAR_BLOCK_SIZE);
    if (header.every((b) => b === 0)) {
      break;
    }
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${name}` : name;
    const sizeOctal = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    if (!Number.isFinite(size) || size < 0) {
      break;
    }
    if (
      (fullName === "PG_VERSION" ||
        fullName === "./PG_VERSION" ||
        fullName.endsWith("/PG_VERSION")) &&
      size > 0 &&
      size < 64
    ) {
      const dataStart = offset + TAR_BLOCK_SIZE;
      if (dataStart + size <= tarBuf.length) {
        return tarBuf
          .subarray(dataStart, dataStart + size)
          .toString("utf8")
          .trim();
      }
      return undefined;
    }
    offset += TAR_BLOCK_SIZE + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
  }
  return undefined;
}

export class PostgresServer {
  private baseDataDirectory?: string;
  private importPath?: string;
  private debug: DebugLevel;

  public db: PGlite | undefined = undefined;
  private server: net.Server | undefined = undefined;

  public async createPGServer(host = "127.0.0.1", port: number): Promise<net.Server> {
    const getDb = this.getDb.bind(this);

    const server = net.createServer((socket) => {
      const handleConnection = async (): Promise<void> => {
        const connection = await fromNodeSocket(socket, {
          serverVersion: "17.4 (PGlite 0.3.3)",
          auth: { method: "trust" },

          async *onMessage(data: Uint8Array, { isAuthenticated }: { isAuthenticated: boolean }) {
            // Only forward messages to PGlite after authentication
            if (!isAuthenticated) {
              return;
            }
            const db = await getDb();
            if (data[0] === FrontendMessageCode.Terminate) {
              // When the frontend terminates a connection, throw out all prepared statements
              // because the next client won't know about them (and may create overlapping statements)
              await db.query("DEALLOCATE ALL");
            }
            const response = await db.execProtocolRaw(data);
            for await (const message of extendedQueryPatch.getMessages(data, response)) {
              yield message;
            }

            // Extended query patch removes the extra Ready for Query messages that
            // pglite wrongly sends.
          },
        });

        const extendedQueryPatch: PGliteLoggerPatch = new PGliteLoggerPatch(connection);
        socket.on("end", () => {
          logger.debug("Postgres client disconnected");
        });
        // Log and destroy individual client socket errors instead of escalating them
        // to server-level errors.
        socket.on("error", (err) => {
          logger.debug(
            "Postgres client socket error (if this happened during request cancellation, it is expected and harmless):",
            err,
          );
          socket.destroy();
        });
      };
      handleConnection().catch((err: unknown) => {
        logger.debug("Postgres client connection setup failed:", err);
        socket.destroy();
      });
    });
    this.server = server;

    const listeningPromise = new Promise<void>((resolve) => {
      server.listen(port, host, () => {
        resolve();
      });
    });
    await listeningPromise;
    return server;
  }

  async getDb(): Promise<PGlite> {
    if (!this.db) {
      this.db = await this.forceCreateDB();
    }
    return this.db;
  }

  private async getExtensions(): Promise<{ vector: Extension; uuidOssp: Extension }> {
    const [vectorMod, uuidOsspMod] = await Promise.all([
      loadEsm<VectorModule>("@electric-sql/pglite/vector"),
      loadEsm<UuidOsspModule>("@electric-sql/pglite/contrib/uuid_ossp"),
    ]);
    return { vector: vectorMod.vector, uuidOssp: uuidOsspMod.uuid_ossp };
  }

  private async getPg16Extensions(): Promise<{ vector: Extension; uuidOssp: Extension }> {
    const [vectorMod, uuidOsspMod] = await Promise.all([
      loadEsm<VectorModule>("pglite-2/vector"),
      loadEsm<UuidOsspModule>("pglite-2/contrib/uuid_ossp"),
    ]);
    return { vector: vectorMod.vector, uuidOssp: uuidOsspMod.uuid_ossp };
  }

  public async clearDb(): Promise<void> {
    const db = await this.getDb();
    await db.query(TRUNCATE_TABLES_SQL);
  }

  public async exportData(exportPath: string): Promise<void> {
    const db = await this.getDb();
    const dump = await db.dumpDataDir();
    const arrayBuff = await dump.arrayBuffer();
    fs.writeFileSync(exportPath, new Uint8Array(arrayBuff));
  }

  private hasPg16DataDir(): boolean {
    if (!this.baseDataDirectory || !fs.existsSync(this.baseDataDirectory)) {
      return false;
    }
    const versionFilePath = path.join(this.baseDataDirectory, "PG_VERSION");
    if (!fs.existsSync(versionFilePath)) {
      return false;
    }
    const version = fs.readFileSync(versionFilePath, "utf-8").trim();
    logger.debug(`Found Postgres version file with version: ${version}`);
    return version === PG16_VERSION;
  }

  private archivePg16DataDir(): void {
    const pg16Dir = this.getVersionedDataDir(16);
    if (!this.baseDataDirectory || !pg16Dir) {
      return;
    }
    const pg17Dir = this.getVersionedDataDir(17);
    if (pg17Dir && fs.existsSync(pg17Dir)) {
      fs.rmSync(pg17Dir, { force: true, recursive: true });
    }
    if (fs.existsSync(pg16Dir)) {
      fs.rmSync(pg16Dir, { force: true, recursive: true });
    }
    logger.info(`Moving old database directory to ${pg16Dir}...`);
    moveAll(this.baseDataDirectory, pg16Dir);
    logger.info(
      "If you need to use an older version of the Firebase CLI, you can restore from that directory.",
    );
  }

  private async dumpPg16Db(db: PGlite): Promise<string> {
    const oldVersion = await db.query<{ version: string }>("SELECT version();");
    logger.debug(`Old database version: ${oldVersion.rows[0].version}`);
    if (!oldVersion.rows[0].version.includes("PostgreSQL 16")) {
      throw new FirebaseError("Migration started, but DB version is not PostgreSQL 16.");
    }

    logger.info("Dumping data from old database...");
    const { pgDump } = await loadEsm<PgDumpModule>("@electric-sql/pglite-tools/pg_dump");
    const dumpResult = await pgDump({ pg: db, args: ["--verbose", "--verbose"] });
    return dumpResult.text();
  }

  private async importSqlIntoPg17(dumpText: string, pg17Dir?: string): Promise<PGlite> {
    logger.info("Creating new database with Postgres 17...");
    if (pg17Dir && !fs.existsSync(pg17Dir)) {
      fs.mkdirSync(pg17Dir, { recursive: true });
    }
    const newDb = new PGlite({
      debug: this.debug,
      extensions: await this.getExtensions(),
      dataDir: pg17Dir,
    });
    await newDb.waitReady;

    logger.info("Importing data into new database...");
    await newDb.exec(dumpText);
    await newDb.exec("SET SEARCH_PATH = public;");

    logger.info("Postgres database migration successful.");
    return newDb;
  }

  private async migrateDb(): Promise<PGlite> {
    if (!this.baseDataDirectory) {
      throw new FirebaseError("Cannot migrate database without a data directory.");
    }

    type PGlite02Module = typeof import("pglite-2");
    const { PGlite: PGlite02 } = await loadEsm<PGlite02Module>("pglite-2");
    logger.info("Opening database with Postgres 16...");
    const extensions = await this.getPg16Extensions();
    const oldDb = new PGlite02({
      debug: this.debug,
      extensions,
      dataDir: this.baseDataDirectory,
    });

    let dumpText: string;
    try {
      await oldDb.waitReady;
      const dumpDir = await oldDb.dumpDataDir("none");
      const tempOldDb = await PGlite02.create({
        loadDataDir: dumpDir,
        extensions,
      });
      try {
        dumpText = await this.dumpPg16Db(tempOldDb as unknown as PGlite);
      } finally {
        await tempOldDb.close();
      }
    } finally {
      await oldDb.close();
    }

    this.archivePg16DataDir();
    return this.importSqlIntoPg17(dumpText, this.getVersionedDataDir(17));
  }

  private async migratePg16Tarball(file: File, pg17Dir?: string): Promise<PGlite> {
    type PGlite02Module = typeof import("pglite-2");
    const { PGlite: PGlite02 } = await loadEsm<PGlite02Module>("pglite-2");
    logger.info("Opening imported database with Postgres 16...");
    const extensions = await this.getPg16Extensions();
    const oldDb = await PGlite02.create({
      loadDataDir: file,
      debug: this.debug,
      extensions,
    });

    let dumpText: string;
    try {
      dumpText = await this.dumpPg16Db(oldDb as unknown as PGlite);
    } finally {
      await oldDb.close();
    }

    return this.importSqlIntoPg17(dumpText, pg17Dir);
  }

  // When we upgrade Postgres versions, we need to migrate old data. To make this simpler,
  // we started using versioned subdirectories of the dataDir.
  // Note that we did not do this originally, so PG16 data is often found in the baseDataDir
  private getVersionedDataDir(version: number): string | undefined {
    if (!this.baseDataDirectory) {
      return;
    }
    return path.join(this.baseDataDirectory, `pg${version}`);
  }

  async forceCreateDB(): Promise<PGlite> {
    const baseArgs: PGliteOptions = {
      debug: this.debug,
      extensions: await this.getExtensions(),
    };

    const pg17Dir = this.getVersionedDataDir(17);

    if (this.importPath) {
      logger.debug(`Importing from ${this.importPath}`);
      const rf = fs.readFileSync(this.importPath);
      const file = new File([rf as unknown as BlobPart], this.importPath);

      if (pg17Dir && fs.existsSync(pg17Dir)) {
        fs.rmSync(pg17Dir, { force: true, recursive: true });
      }
      if (this.hasPg16DataDir()) {
        this.archivePg16DataDir();
      }

      if (getTarPgVersion(rf) === PG16_VERSION) {
        logger.info(
          "Detected a Postgres 16 export from an older version of firebase-tools. Migrating to Postgres 17...",
        );
        return this.migratePg16Tarball(file, pg17Dir);
      }

      baseArgs.loadDataDir = file;
    } else if (this.hasPg16DataDir()) {
      logger.info(
        "Detected a Postgres 16 data directory from an older version of firebase-tools. Migrating to Postgres 17...",
      );
      return this.migrateDb();
    }

    // First, ensure that the data directory exists - PGLite tries to do this but doesn't do so recursively
    if (pg17Dir && !fs.existsSync(pg17Dir)) {
      fs.mkdirSync(pg17Dir, { recursive: true });
    }

    try {
      const db = new PGlite({ ...baseArgs, dataDir: pg17Dir });
      await db.waitReady;
      return db;
    } catch (err: unknown) {
      if (pg17Dir && hasMessage(err) && err.message.includes("Database already exists")) {
        // Clear out the current pglite data
        fs.rmSync(pg17Dir, { force: true, recursive: true });
        const db = new PGlite({ ...baseArgs, dataDir: pg17Dir });
        await db.waitReady;
        return db;
      }
      logger.warn(`Error from pglite: ${err}`);
      throw new FirebaseError("Unexpected error starting up Postgres.");
    }
  }

  public async stop(): Promise<void> {
    if (this.db) {
      await this.db.close();
    }
    if (this.server) {
      this.server.close();
    }
    return;
  }

  constructor(args: { dataDirectory?: string; importPath?: string; debug?: boolean }) {
    this.baseDataDirectory = args.dataDirectory;
    this.importPath = args.importPath;
    this.debug = args.debug ? 1 : 0;
  }
}

/**
 * Creates a `PostgresConnection` from a Node.js TCP/Unix `Socket`.
 *
 * `PostgresConnection` operates on web streams, so this helper
 * converts a `Socket` to/from the respective web streams.
 *
 * Also implements `upgradeTls()`, which makes Postgres `SSLRequest`
 * upgrades available in Node.js environments.
 */
export async function fromNodeSocket(socket: net.Socket, options?: PostgresConnectionOptions) {
  // Disable Nagle's algorithm to prevent delayed ACK latency (~40-100ms per query on Linux).
  // See https://github.com/firebase/firebase-tools/issues/11402
  socket.setNoDelay(true);
  const rs = Readable.toWeb(socket) as unknown as ReadableStream;
  const ws = Writable.toWeb(socket);
  const opts = options
    ? {
        ...options,
      }
    : undefined;

  return new PostgresConnection({ readable: rs, writable: ws }, opts);
}

const CODE_TO_FRONTEND_MESSAGE: Record<number, string> = {};
for (const key in FrontendMessageCode) {
  if (Object.prototype.hasOwnProperty.call(FrontendMessageCode, key)) {
    CODE_TO_FRONTEND_MESSAGE[FrontendMessageCode[key as keyof typeof FrontendMessageCode]] = key;
  }
}

const CODE_TO_BACKEND_MESSAGE: Record<number, string> = {};
for (const key in BackendMessageCode) {
  if (Object.prototype.hasOwnProperty.call(BackendMessageCode, key)) {
    CODE_TO_BACKEND_MESSAGE[BackendMessageCode[key as keyof typeof BackendMessageCode]] = key;
  }
}

function codeToFrontendMessageName(code: number): string {
  return CODE_TO_FRONTEND_MESSAGE[code] || `UNKNOWN_FRONTEND_CODE_${code}`;
}

function codeTogBackendMessageName(code: number): string {
  return CODE_TO_BACKEND_MESSAGE[code] || `UNKNOWN_BACKEND_CODE_${code}`;
}
export class PGliteLoggerPatch {
  pgliteDebugLog: fs.WriteStream;

  constructor(public connection: PostgresConnection) {
    this.pgliteDebugLog = fs.createWriteStream("pglite-debug.log");
  }

  async *getMessages(request: Uint8Array, response: Uint8Array) {
    this.pgliteDebugLog.write(
      `\n[-> ${codeToFrontendMessageName(request[0])}] ` + decoder.write(request as any as Buffer),
    );
    // A PGlite response can contain multiple messages
    // https://www.postgresql.org/docs/current/protocol-message-formats.html
    for await (const bm of getMessages(response)) {
      this.pgliteDebugLog.write(
        `\n[<- ${codeTogBackendMessageName(bm[0])}] ${decoder.write(bm as any as Buffer)}`,
      );
      yield bm;
    }
  }
}
