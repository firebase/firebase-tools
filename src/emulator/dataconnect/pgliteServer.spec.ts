import { expect } from "chai";
import { EventEmitter } from "events";
import { PGlite } from "@electric-sql/pglite";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import * as os from "os";
import * as pg from "pg";

import { PostgresServer } from "./pgliteServer";

interface PgClientWithConnection extends pg.Client {
  connection: EventEmitter & { stream: net.Socket };
  lastTxStatus?: string;
}

async function connectClient(port: number): Promise<PgClientWithConnection> {
  const client = new pg.Client({
    host: "127.0.0.1",
    port,
    database: "postgres",
    user: "postgres",
  }) as PgClientWithConnection;
  await client.connect();
  client.connection.on("readyForQuery", (msg: { status?: string }) => {
    client.lastTxStatus = msg.status;
  });
  return client;
}

describe("PostgresServer", () => {
  let server: PostgresServer;
  let port: number;
  let tempDir: string;
  let origCwd: string;

  beforeEach(async () => {
    origCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pglite-server-test-"));
    // Isolate pglite-debug.log created by PGliteLoggerPatch outside the repo tree.
    process.chdir(tempDir);

    server = new PostgresServer({});
    const db = new PGlite();
    await db.waitReady;
    server.db = db;
    const netServer = await server.createPGServer("127.0.0.1", 0);
    const address = netServer.address() as net.AddressInfo;
    port = address.port;
  });

  afterEach(async () => {
    try {
      await server.stop();
    } finally {
      process.chdir(origCwd);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("serializes transactions across connections without cross-connection rollback or deadlock on empty queries", async () => {
    const a = await connectClient(port);
    const b = await connectClient(port);
    try {
      await a.query("CREATE TABLE items (id int)");

      await a.query("BEGIN");
      expect(a.lastTxStatus).to.equal("T");
      await a.query("INSERT INTO items VALUES (1)");

      // An empty query check on another connection must answer immediately with its own 'I' status.
      await b.query(";");
      expect(b.lastTxStatus).to.equal("I");

      // Queue B's query + transaction while A is still open; B runs only after A commits.
      const bPromise = (async () => {
        const res = await b.query<{ n: number }>("SELECT count(*)::int AS n FROM items");
        expect(b.lastTxStatus).to.equal("I");
        await b.query("BEGIN");
        await b.query("INSERT INTO items VALUES (2)");
        await b.query("ROLLBACK");
        return res.rows[0].n;
      })();

      await new Promise((resolve) => setTimeout(resolve, 25));
      await a.query("COMMIT");
      expect(a.lastTxStatus).to.equal("I");

      const seenAfterCommit = await bPromise;
      expect(seenAfterCommit).to.equal(1);

      const finalCount = await a.query<{ n: number }>("SELECT count(*)::int AS n FROM items");
      expect(finalCount.rows[0].n).to.equal(1);
    } finally {
      await a.end().catch(() => undefined);
      await b.end().catch(() => undefined);
    }
  });

  it("rolls back an abandoned transaction when a client disconnects mid-transaction", async () => {
    const a = await connectClient(port);
    a.on("error", () => undefined);
    try {
      await a.query("CREATE TABLE items (id int)");
      await a.query("BEGIN");
      expect(a.lastTxStatus).to.equal("T");
      await a.query("INSERT INTO items VALUES (99)");

      // Abruptly destroy socket without COMMIT/ROLLBACK or Terminate.
      await new Promise<void>((resolve) => {
        a.connection.stream.once("close", () => resolve());
        a.connection.stream.destroy();
      });
    } finally {
      await a.end().catch(() => undefined);
    }

    const b = await connectClient(port);
    try {
      const notices: string[] = [];
      b.on("notice", (msg) => {
        if (msg.message) {
          notices.push(msg.message);
        }
      });

      await b.query("BEGIN");
      expect(b.lastTxStatus).to.equal("T");
      expect(notices.some((m) => m.includes("already a transaction in progress"))).to.be.false;

      const countRes = await b.query<{ n: number }>("SELECT count(*)::int AS n FROM items");
      expect(countRes.rows[0].n).to.equal(0);
      await b.query("COMMIT");
    } finally {
      await b.end().catch(() => undefined);
    }
  });

  it("handles concurrent parameterized queries across multiple connections cleanly", async () => {
    const clients = await Promise.all([
      connectClient(port),
      connectClient(port),
      connectClient(port),
    ]);
    try {
      await clients[0].query("CREATE TABLE kv (k int, v text)");
      await Promise.all(
        clients.map((client, idx) =>
          Promise.all(
            Array.from({ length: 5 }, (_, j) =>
              client.query("INSERT INTO kv (k, v) VALUES ($1, $2)", [
                idx * 10 + j,
                `v-${idx}-${j}`,
              ]),
            ),
          ),
        ),
      );

      const res = await clients[0].query<{ n: number }>("SELECT count(*)::int AS n FROM kv");
      expect(res.rows[0].n).to.equal(15);
    } finally {
      await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
    }
  });
});
