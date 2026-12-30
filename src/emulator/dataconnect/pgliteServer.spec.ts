import { PGlite } from "@electric-sql/pglite";
import { expect } from "chai";
import * as fs from "fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as pg from "pg";
import { PostgresConnection } from "pg-gateway";
import * as sinon from "sinon";

import { PGliteLoggerPatch, PostgresServer } from "./pgliteServer";

interface WireMessage {
  code: string;
  body: string;
}

function buildWireMessage(code: string, payload: Buffer): Buffer {
  const buf = Buffer.alloc(5 + payload.length);
  buf[0] = code.charCodeAt(0);
  buf.writeInt32BE(4 + payload.length, 1);
  payload.copy(buf, 5);
  return buf;
}

function buildStartupMessage(user = "postgres", database = "postgres"): Buffer {
  const params = Buffer.from(`user\0${user}\0database\0${database}\0\0`);
  const startup = Buffer.alloc(8 + params.length);
  startup.writeInt32BE(startup.length, 0);
  startup.writeInt32BE(196608, 4); // protocol 3.0
  params.copy(startup, 8);
  return startup;
}

function buildParseMessage(sql: string, stmtName = ""): Buffer {
  return buildWireMessage(
    "P",
    Buffer.concat([Buffer.from(`${stmtName}\0`), Buffer.from(`${sql}\0`), Buffer.from([0, 0])]),
  );
}

function buildDescribeStatementMessage(stmtName = ""): Buffer {
  return buildWireMessage("D", Buffer.from(`S${stmtName}\0`));
}

function buildBindTextParamsMessage(params: string[], portal = "", stmtName = ""): Buffer {
  const parts: Buffer[] = [
    Buffer.from(`${portal}\0${stmtName}\0`),
    Buffer.from([0, 0]), // all parameter formats default (text)
    Buffer.alloc(2),
  ];
  parts[2].writeInt16BE(params.length, 0);
  for (const param of params) {
    const val = Buffer.from(param);
    const len = Buffer.alloc(4);
    len.writeInt32BE(val.length, 0);
    parts.push(len, val);
  }
  parts.push(Buffer.from([0, 0])); // all result formats default (text)
  return buildWireMessage("B", Buffer.concat(parts));
}

function buildExecuteMessage(portal = ""): Buffer {
  return buildWireMessage("E", Buffer.concat([Buffer.from(`${portal}\0`), Buffer.alloc(4)]));
}

function buildSyncMessage(): Buffer {
  return buildWireMessage("S", Buffer.alloc(0));
}

function buildQueryMessage(sql: string): Buffer {
  return buildWireMessage("Q", Buffer.from(`${sql}\0`));
}

function buildTerminateMessage(): Buffer {
  return buildWireMessage("X", Buffer.alloc(0));
}

async function waitForFileToInclude(
  filePath: string,
  expected: string,
  timeoutMs = 2000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let content = "";
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      content = fs.readFileSync(filePath, "utf8");
      if (content.includes(expected)) {
        return content;
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return content;
}

interface RawPgClient {
  socket: net.Socket;
  messages: WireMessage[];
  waitForReadyCount: (count: number, timeoutMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

async function connectRawPg(port: number): Promise<RawPgClient> {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  const messages: WireMessage[] = [];
  let residual = Buffer.alloc(0);
  const waiters: Array<() => void> = [];

  socket.on("data", (chunk: Buffer) => {
    residual = Buffer.concat([residual, chunk]);
    while (residual.length >= 5) {
      const len = residual.readInt32BE(1);
      if (residual.length < 1 + len) {
        break;
      }
      const code = String.fromCharCode(residual[0]);
      const body = residual.subarray(5, 1 + len).toString("utf8");
      messages.push({ code, body });
      residual = residual.subarray(1 + len);
    }
    for (const notify of waiters.splice(0)) {
      notify();
    }
  });

  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  const waitForReadyCount = async (target: number, timeoutMs = 5000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (messages.filter((m) => m.code === "Z").length < target) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for ${target} ReadyForQuery message(s); saw: ${JSON.stringify(messages)}`,
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 50));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  socket.write(buildStartupMessage());
  await waitForReadyCount(1);
  messages.length = 0;

  return {
    socket,
    messages,
    waitForReadyCount,
    close: async () => {
      if (!socket.destroyed) {
        await new Promise<void>((resolve) => {
          socket.once("close", resolve);
          socket.end();
        });
      }
    },
  };
}

describe("PostgresServer (PGlite)", function (this: Mocha.Suite) {
  this.timeout(30000);
  let origCwd: string;
  let tmpDir: string;
  let pgServer: PostgresServer;
  let port: number;

  before(async () => {
    origCwd = process.cwd();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pglite-server-test-"));
    process.chdir(tmpDir);

    pgServer = new PostgresServer({ debug: false });
    const db = new PGlite();
    await db.waitReady;
    pgServer.db = db;
    await db.exec(`
      CREATE TABLE "public"."user" ("id" text NOT NULL, PRIMARY KEY ("id"));
      CREATE TABLE "public"."list" (
        "id" uuid NOT NULL,
        "owner_id" text NOT NULL,
        "name" text NOT NULL,
        PRIMARY KEY ("id"),
        CONSTRAINT "list_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "public"."user" ("id")
      );
      CREATE TABLE "public"."items" ("id" int PRIMARY KEY, "label" text NOT NULL);
    `);
    const server = await pgServer.createPGServer("127.0.0.1", 0);
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }
    port = addr.port;
  });

  after(async () => {
    try {
      if (pgServer) {
        await pgServer.stop();
      }
    } finally {
      process.chdir(origCwd);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not emit bogus pg-gateway errors or extra ReadyForQuery after a Parse error", async () => {
    const client = await connectRawPg(port);
    try {
      client.socket.write(
        Buffer.concat([
          buildParseMessage('INSERT INTO "List" (name, "ownerId") VALUES ($1::text, $2)'),
          buildDescribeStatementMessage(),
          buildSyncMessage(),
        ]),
      );
      await client.waitForReadyCount(1);
      // Give any stray follow-up frames time to arrive.
      await new Promise((r) => setTimeout(r, 100));

      const errors = client.messages.filter((m) => m.code === "E");
      const readyMessages = client.messages.filter((m) => m.code === "Z");
      expect(errors).to.have.lengthOf(1);
      expect(errors[0].body).to.include("42P01");
      expect(errors[0].body).to.not.include("Message code not yet implemented");
      expect(readyMessages).to.have.lengthOf(1);

      // The same connection must remain synchronized and reusable.
      client.messages.length = 0;
      client.socket.write(buildQueryMessage("SELECT 1"));
      await client.waitForReadyCount(1);
      expect(client.messages.some((m) => m.code === "C" && m.body.includes("SELECT 1"))).to.be.true;
    } finally {
      await client.close();
    }
  });

  it("does not emit bogus pg-gateway errors or extra ReadyForQuery after a Bind error", async () => {
    const client = await connectRawPg(port);
    try {
      client.socket.write(
        Buffer.concat([
          buildParseMessage('SELECT * FROM "public"."list" WHERE id = $1'),
          buildDescribeStatementMessage(),
          buildSyncMessage(),
        ]),
      );
      await client.waitForReadyCount(1);
      client.messages.length = 0;

      client.socket.write(
        Buffer.concat([
          buildBindTextParamsMessage(["not-a-uuid"]),
          buildExecuteMessage(),
          buildSyncMessage(),
        ]),
      );
      await client.waitForReadyCount(1);
      await new Promise((r) => setTimeout(r, 100));

      const errors = client.messages.filter((m) => m.code === "E");
      const readyMessages = client.messages.filter((m) => m.code === "Z");
      expect(errors).to.have.lengthOf(1);
      expect(errors[0].body).to.include("22P02");
      expect(errors[0].body).to.not.include("Message code not yet implemented");
      expect(readyMessages).to.have.lengthOf(1);

      client.messages.length = 0;
      client.socket.write(buildQueryMessage("SELECT 2"));
      await client.waitForReadyCount(1);
      expect(client.messages.some((m) => m.code === "D" && m.body.includes("2"))).to.be.true;
    } finally {
      await client.close();
    }
  });

  it("keeps a pg.Client connection healthy after a parameterized Parse error", async () => {
    const client = new pg.Client({
      host: "127.0.0.1",
      port,
      user: "postgres",
      database: "postgres",
    });
    const unexpectedErrors: Error[] = [];
    client.on("error", (err: Error) => {
      unexpectedErrors.push(err);
    });
    await client.connect();
    try {
      let caughtErr: { code?: string } | undefined;
      try {
        await client.query('INSERT INTO "List" (name, "ownerId") VALUES ($1, $2)', ["a", "b"]);
      } catch (err: unknown) {
        caughtErr = err as { code?: string };
      }
      expect(caughtErr?.code).to.equal("42P01");
      expect(unexpectedErrors).to.have.lengthOf(0);

      const res = await client.query<{ ok: number }>("SELECT 1 AS ok");
      expect(res.rows).to.deep.equal([{ ok: 1 }]);
      expect(unexpectedErrors).to.have.lengthOf(0);
    } finally {
      await client.end();
    }
  });

  it("preserves an active concurrent transaction when another client sends Terminate", async () => {
    const conn1 = await connectRawPg(port);
    const conn2 = await connectRawPg(port);
    try {
      conn1.socket.write(buildQueryMessage("BEGIN"));
      await conn1.waitForReadyCount(1);
      conn1.messages.length = 0;

      conn1.socket.write(buildQueryMessage("INSERT INTO items (id, label) VALUES (1, 'alice')"));
      await conn1.waitForReadyCount(1);
      conn1.messages.length = 0;

      const conn2Closed = new Promise<void>((resolve) => {
        conn2.socket.once("close", resolve);
      });
      conn2.socket.write(buildTerminateMessage());
      await conn2Closed;

      conn1.socket.write(buildQueryMessage("COMMIT"));
      await conn1.waitForReadyCount(1);
      expect(conn1.messages.some((m) => m.code === "C" && m.body.includes("COMMIT"))).to.be.true;

      const db = await pgServer.getDb();
      const rows = await db.query<{ id: number; label: string }>(
        "SELECT id, label FROM items WHERE id = 1",
      );
      expect(rows.rows).to.deep.equal([{ id: 1, label: "alice" }]);
    } finally {
      await conn1.close();
      await conn2.close();
    }
  });

  it("recovers PGlite when a client terminates in an aborted transaction (25P02)", async () => {
    const conn1 = await connectRawPg(port);
    try {
      conn1.socket.write(buildQueryMessage("BEGIN"));
      await conn1.waitForReadyCount(1);
      conn1.messages.length = 0;

      conn1.socket.write(
        Buffer.concat([
          buildParseMessage('INSERT INTO "List" (name, "ownerId") VALUES ($1::text, $2)'),
          buildDescribeStatementMessage(),
          buildSyncMessage(),
        ]),
      );
      await conn1.waitForReadyCount(1);
      expect(conn1.messages.filter((m) => m.code === "Z")).to.have.lengthOf(1);

      const conn1Closed = new Promise<void>((resolve) => {
        conn1.socket.once("close", resolve);
      });
      conn1.socket.write(buildTerminateMessage());
      await conn1Closed;
    } finally {
      await conn1.close();
    }

    const conn2 = await connectRawPg(port);
    try {
      conn2.socket.write(buildQueryMessage("SELECT 1"));
      await conn2.waitForReadyCount(1);
      expect(conn2.messages.filter((m) => m.code === "E")).to.have.lengthOf(0);
      expect(conn2.messages.some((m) => m.code === "C" && m.body.includes("SELECT 1"))).to.be.true;
    } finally {
      await conn2.close();
    }
  });

  it("does not emit 25P01 warnings on idle Terminate when debug mode is enabled", async () => {
    const warnStub = sinon.stub(console, "warn");
    const debugServer = new PostgresServer({ debug: true });
    try {
      const debugDb = new PGlite({ debug: 1 });
      await debugDb.waitReady;
      debugServer.db = debugDb;
      const srv = await debugServer.createPGServer("127.0.0.1", 0);
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Expected TCP server address");
      }
      warnStub.resetHistory();

      const client = await connectRawPg(addr.port);
      const closed = new Promise<void>((resolve) => {
        client.socket.once("close", resolve);
      });
      client.socket.write(buildTerminateMessage());
      await closed;

      const warned25P01 = warnStub
        .getCalls()
        .some((c) => c.args.map(String).join(" ").includes("25P01"));
      expect(warned25P01).to.be.false;
      const debugLog = await waitForFileToInclude(
        path.join(tmpDir, "pglite-debug.log"),
        "[-> Terminate]",
      );
      expect(debugLog).to.include("[-> Terminate]");
    } finally {
      warnStub.restore();
      await debugServer.stop();
    }
  }).timeout(30000);

  it("ignores log writes after the per-connection debug log stream is closed", async () => {
    const loggerPatch = new PGliteLoggerPatch({} as PostgresConnection);
    const streamErrors: Error[] = [];
    loggerPatch.pgliteDebugLog.on("error", (err: Error) => {
      streamErrors.push(err);
    });

    const finished = new Promise<void>((resolve) => {
      loggerPatch.pgliteDebugLog.once("finish", resolve);
    });
    loggerPatch.close();
    await finished;

    expect(() => loggerPatch.logRequest(buildTerminateMessage())).to.not.throw();
    expect(streamErrors).to.have.lengthOf(0);
  });
});
