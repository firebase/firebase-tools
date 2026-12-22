import { expect } from "chai";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as tmp from "tmp";
import { Extension, PGlite } from "@electric-sql/pglite";
import { getTarPgVersion, PostgresServer } from "./pgliteServer";

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importModule = new Function("url", "return import(url)") as (url: string) => Promise<unknown>;

function loadEsm<T>(specifier: string): Promise<T> {
  return importModule(pathToFileURL(require.resolve(specifier)).href) as Promise<T>;
}

interface VectorModule {
  vector: Extension;
}

interface UuidOsspModule {
  uuid_ossp: Extension;
}

async function createPg16Db(dataDir?: string): Promise<PGlite> {
  type PGlite02Module = typeof import("pglite-2");
  const [{ PGlite: PGlite02 }, { vector }, { uuid_ossp: uuidOssp }] = await Promise.all([
    loadEsm<PGlite02Module>("pglite-2"),
    loadEsm<VectorModule>("pglite-2/vector"),
    loadEsm<UuidOsspModule>("pglite-2/contrib/uuid_ossp"),
  ]);
  const db = new PGlite02({
    dataDir,
    extensions: { vector, uuidOssp },
  });
  await db.waitReady;
  return db as unknown as PGlite;
}

async function createPg17Tarball(tarPath: string, rowName: string): Promise<void> {
  const [{ vector }, { uuid_ossp: uuidOssp }] = await Promise.all([
    loadEsm<VectorModule>("@electric-sql/pglite/vector"),
    loadEsm<UuidOsspModule>("@electric-sql/pglite/contrib/uuid_ossp"),
  ]);
  const db = new PGlite({ extensions: { vector, uuidOssp } });
  try {
    await db.waitReady;
    await db.exec(
      `CREATE TABLE items (id INT PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, '${rowName}');`,
    );
    const dump = await db.dumpDataDir();
    fs.writeFileSync(tarPath, new Uint8Array(await dump.arrayBuffer()));
  } finally {
    await db.close();
  }
}

describe("pgliteServer", () => {
  let tmpDir: tmp.DirResult;
  const servers: PostgresServer[] = [];

  beforeEach(() => {
    tmpDir = tmp.dirSync({ unsafeCleanup: true });
  });

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.stop();
      }
    }
    tmpDir.removeCallback();
  });

  describe("getTarPgVersion", () => {
    it("reads PG_VERSION from a Postgres 16 tarball", async () => {
      const db = await createPg16Db();
      try {
        const dump = await db.dumpDataDir();
        const buf = Buffer.from(await dump.arrayBuffer());
        expect(getTarPgVersion(buf)).to.equal("16");
      } finally {
        await db.close();
      }
    }).timeout(15000);

    it("reads PG_VERSION from a Postgres 17 tarball", async () => {
      const tarPath = path.join(tmpDir.name, "pg17.tar.gz");
      await createPg17Tarball(tarPath, "pg17");
      const buf = fs.readFileSync(tarPath);
      expect(getTarPgVersion(buf)).to.equal("17");
    }).timeout(15000);

    it("returns undefined for invalid buffers", () => {
      expect(getTarPgVersion(Buffer.alloc(0))).to.be.undefined;
      expect(getTarPgVersion(Buffer.from("not-a-tarball"))).to.be.undefined;
    });
  });

  describe("Postgres 16 to 17 migration and import", () => {
    it("migrates an existing PG16 dataDir with extensions to PG17", async () => {
      const dataDir = path.join(tmpDir.name, "pgliteData");
      fs.mkdirSync(dataDir, { recursive: true });

      const oldDb = await createPg16Db(dataDir);
      try {
        await oldDb.exec(
          "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS \"uuid-ossp\"; CREATE TABLE items (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), name TEXT, emb vector(3)); INSERT INTO items (name, emb) VALUES ('from-dir', '[1,2,3]');",
        );
      } finally {
        await oldDb.close();
      }

      const server = new PostgresServer({ dataDirectory: dataDir });
      servers.push(server);
      const db = await server.getDb();

      const res = await db.query<{ name: string }>("SELECT name FROM items;");
      expect(res.rows).to.deep.equal([{ name: "from-dir" }]);
      expect(fs.existsSync(path.join(dataDir, "pg16", "PG_VERSION"))).to.be.true;
      expect(fs.existsSync(path.join(dataDir, "pg17", "PG_VERSION"))).to.be.true;
      expect(fs.existsSync(path.join(dataDir, "PG_VERSION"))).to.be.false;
    }).timeout(30000);

    it("imports a PG16 tarball when dataDir also has PG16 data", async () => {
      const dataDir = path.join(tmpDir.name, "pgliteData");
      fs.mkdirSync(dataDir, { recursive: true });
      const existingDb = await createPg16Db(dataDir);
      try {
        await existingDb.exec(
          "CREATE TABLE items (id INT PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'stale-dir');",
        );
      } finally {
        await existingDb.close();
      }

      const importPath = path.join(tmpDir.name, "postgres.tar.gz");
      const exportDb = await createPg16Db();
      try {
        await exportDb.exec(
          "CREATE EXTENSION IF NOT EXISTS vector; CREATE TABLE items (id INT PRIMARY KEY, name TEXT, emb vector(3)); INSERT INTO items VALUES (1, 'imported-pg16', '[4,5,6]');",
        );
        const dump = await exportDb.dumpDataDir();
        fs.writeFileSync(importPath, new Uint8Array(await dump.arrayBuffer()));
      } finally {
        await exportDb.close();
      }

      const server = new PostgresServer({ dataDirectory: dataDir, importPath });
      servers.push(server);
      const db = await server.getDb();

      const res = await db.query<{ name: string }>("SELECT name FROM items;");
      expect(res.rows).to.deep.equal([{ name: "imported-pg16" }]);
      expect(fs.existsSync(path.join(dataDir, "pg16", "PG_VERSION"))).to.be.true;
      expect(fs.existsSync(path.join(dataDir, "pg17", "PG_VERSION"))).to.be.true;
      expect(fs.existsSync(path.join(dataDir, "PG_VERSION"))).to.be.false;
    }).timeout(30000);

    it("imports a PG16 tarball without an existing dataDir", async () => {
      const importPath = path.join(tmpDir.name, "postgres.tar.gz");
      const exportDb = await createPg16Db();
      try {
        await exportDb.exec(
          "CREATE TABLE items (id INT PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'in-memory-pg16');",
        );
        const dump = await exportDb.dumpDataDir();
        fs.writeFileSync(importPath, new Uint8Array(await dump.arrayBuffer()));
      } finally {
        await exportDb.close();
      }

      const server = new PostgresServer({ importPath });
      servers.push(server);
      const db = await server.getDb();

      const res = await db.query<{ name: string }>("SELECT name FROM items;");
      expect(res.rows).to.deep.equal([{ name: "in-memory-pg16" }]);
    }).timeout(30000);

    it("imports a PG17 tarball when dataDir has stale PG16 data", async () => {
      const dataDir = path.join(tmpDir.name, "pgliteData");
      fs.mkdirSync(dataDir, { recursive: true });
      const existingDb = await createPg16Db(dataDir);
      try {
        await existingDb.exec(
          "CREATE TABLE items (id INT PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'stale-pg16');",
        );
      } finally {
        await existingDb.close();
      }

      const importPath = path.join(tmpDir.name, "postgres.tar.gz");
      await createPg17Tarball(importPath, "imported-pg17");

      const server = new PostgresServer({ dataDirectory: dataDir, importPath });
      servers.push(server);
      const db = await server.getDb();

      const res = await db.query<{ name: string }>("SELECT name FROM items;");
      expect(res.rows).to.deep.equal([{ name: "imported-pg17" }]);
      expect(fs.existsSync(path.join(dataDir, "pg16", "PG_VERSION"))).to.be.true;
      expect(fs.existsSync(path.join(dataDir, "pg17", "PG_VERSION"))).to.be.true;
      expect(fs.existsSync(path.join(dataDir, "PG_VERSION"))).to.be.false;
    }).timeout(30000);
  });
});
