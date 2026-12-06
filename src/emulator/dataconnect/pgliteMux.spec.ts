import { expect } from "chai";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import * as pg from "pg";

import {
  CANCEL_REQUEST_CODE,
  FrameBuffer,
  GSSENC_REQUEST_CODE,
  isEmptyQuery,
  SSL_REQUEST_CODE,
  WireFrame,
} from "./pgWire";
import { PGliteMux, PGliteMuxOptions } from "./pgliteMux";
import { SqlPostgresServer } from "./sqlPostgresServer";

const cstr = (s: string): Buffer => Buffer.from(`${s}\0`, "utf8");

function wireMsg(typeChar: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const out = Buffer.allocUnsafe(5 + body.length);
  out[0] = typeChar.charCodeAt(0);
  out.writeInt32BE(4 + body.length, 1);
  body.copy(out, 5);
  return out;
}

function startupPacket(params: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(params)) parts.push(cstr(k), cstr(v));
  parts.push(Buffer.from([0]));
  const body = Buffer.concat(parts);
  const out = Buffer.allocUnsafe(8 + body.length);
  out.writeInt32BE(8 + body.length, 0);
  out.writeInt32BE(3 << 16, 4);
  body.copy(out, 8);
  return out;
}

function int32Packet(...ints: number[]): Buffer {
  const out = Buffer.allocUnsafe(ints.length * 4);
  ints.forEach((v, i) => out.writeInt32BE(v, i * 4));
  return out;
}

interface ParsedBackendMsg {
  type: string;
  body: Buffer;
}

function parseErrorFields(body: Buffer): Record<string, string> {
  const fields: Record<string, string> = {};
  for (let pos = 0; pos < body.length && body[pos] !== 0; ) {
    const tag = String.fromCharCode(body[pos++]);
    const end = body.indexOf(0, pos);
    if (end === -1) break;
    fields[tag] = body.toString("utf8", pos, end);
    pos = end + 1;
  }
  return fields;
}

async function expectPgErrorCode(
  promise: Promise<unknown>,
  expectedCode: string,
  expectedSeverity?: string,
): Promise<void> {
  try {
    await promise;
    expect.fail(`expected PG error ${expectedCode}`);
  } catch (err: unknown) {
    const pgErr = err as { code?: string; severity?: string };
    expect(pgErr.code).to.equal(expectedCode);
    if (expectedSeverity) expect(pgErr.severity).to.equal(expectedSeverity);
  }
}

/** Raw TCP client helper for exact PG v3 wire-protocol scenarios. */
class RawPgClient {
  private buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  private closed = false;

  private constructor(private readonly socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.notify();
    });
    socket.on("close", () => {
      this.closed = true;
      this.notify();
    });
    socket.on("error", () => {
      this.closed = true;
      this.notify();
    });
  }

  public static async connect(port: number): Promise<RawPgClient> {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection({ host: "127.0.0.1", port }, () => resolve(s));
      s.once("error", reject);
    });
    return new RawPgClient(socket);
  }

  public write(buf: Buffer): void {
    this.socket.write(buf);
  }

  public destroy(): void {
    this.socket.destroy();
  }

  public async handshake(params: Record<string, string> = {}): Promise<ParsedBackendMsg[]> {
    this.write(startupPacket({ user: "postgres", database: "postgres", ...params }));
    return this.readUntilReady();
  }

  public async readByte(): Promise<string> {
    while (this.buffer.length < 1) {
      if (this.closed) throw new Error("socket closed before byte arrived");
      await this.waitForEvent();
    }
    const ch = String.fromCharCode(this.buffer[0]);
    this.buffer = this.buffer.subarray(1);
    return ch;
  }

  public async readUntilReady(): Promise<ParsedBackendMsg[]> {
    const msgs: ParsedBackendMsg[] = [];
    while (true) {
      const msg = await this.readOneFrame();
      msgs.push(msg);
      if (msg.type === "Z") return msgs;
    }
  }

  public async readOneFrame(): Promise<ParsedBackendMsg> {
    while (true) {
      if (this.buffer.length >= 5) {
        const total = 1 + this.buffer.readInt32BE(1);
        if (this.buffer.length >= total) {
          const type = String.fromCharCode(this.buffer[0]);
          const body = Buffer.from(this.buffer.subarray(5, total));
          this.buffer = this.buffer.subarray(total);
          return { type, body };
        }
      }
      if (this.closed) throw new Error("socket closed before frame arrived");
      await this.waitForEvent();
    }
  }

  public async waitForClose(): Promise<void> {
    while (!this.closed) await this.waitForEvent();
  }

  private notify(): void {
    for (const fn of this.waiters.splice(0)) fn();
  }

  private waitForEvent(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

interface MuxHarness {
  mux: PGliteMux;
  port: number;
  connectPg: (extra?: pg.ClientConfig) => Promise<pg.Client>;
  connectRaw: () => Promise<RawPgClient>;
  close: () => Promise<void>;
}

async function attachMux(db: PGlite, options: PGliteMuxOptions = {}): Promise<MuxHarness> {
  const mux = new PGliteMux(db, options);
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    mux.attach(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  const openClients: pg.Client[] = [];
  const openRaw: RawPgClient[] = [];

  return {
    mux,
    port,
    connectPg: async (extra: pg.ClientConfig = {}) => {
      const client = new pg.Client({
        host: "127.0.0.1",
        port,
        user: "postgres",
        database: "postgres",
        ...extra,
      });
      client.on("error", () => undefined);
      await client.connect();
      openClients.push(client);
      return client;
    },
    connectRaw: async () => {
      const raw = await RawPgClient.connect(port);
      openRaw.push(raw);
      return raw;
    },
    close: async () => {
      openRaw.forEach((r) => r.destroy());
      await Promise.all(openClients.map((c) => c.end().catch(() => undefined)));
      const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
      await mux.stop();
      await serverClosed;
    },
  };
}

describe("pgWire", () => {
  it("reassembles >2 MiB frames in O(n) across many small chunks", () => {
    const fb = new FrameBuffer();
    const sql = `SELECT '${"a".repeat(2 * 1024 * 1024 + 4096)}'`;
    const frame = wireMsg("Q", cstr(sql));

    let decoded: WireFrame | undefined;
    for (let off = 0; off < frame.length; off += 4096) {
      fb.push(frame.subarray(off, Math.min(frame.length, off + 4096)));
      decoded = fb.readMessage();
      if (off + 4096 < frame.length) expect(decoded).to.be.undefined;
    }
    expect(decoded?.raw.equals(frame)).to.be.true;
  });

  it("classifies empty simple queries safely without backtracking", () => {
    for (const sql of ["", ";", "  ; ; ", "-- ping", "-- ping\n;"]) {
      expect(isEmptyQuery(sql), JSON.stringify(sql)).to.be.true;
    }
    for (const sql of [
      "/* a */ DELETE FROM t /* b */",
      "-- x\rDELETE FROM t",
      `${"-".repeat(80)}\nSELECT 1`,
    ]) {
      expect(isEmptyQuery(sql), JSON.stringify(sql)).to.be.false;
    }
  });
});

describe("PGliteMux", function (this: Mocha.Suite) {
  this.timeout(30_000);

  let sharedDb: PGlite;
  let harness: MuxHarness | undefined;

  before(async () => {
    sharedDb = await PGlite.create();
  });

  afterEach(async () => {
    if (harness) {
      await harness.close();
      harness = undefined;
    }
    if (sharedDb.isInTransaction()) await sharedDb.exec("ROLLBACK;");
    await sharedDb.exec('SET SESSION AUTHORIZATION "postgres";');
    await sharedDb.exec("DISCARD ALL;");
    await sharedDb.exec("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  });

  after(async () => {
    await sharedDb.close();
  });

  it("serializes concurrent pg clients interleaving transactions and extended queries", async () => {
    const h = (harness = await attachMux(sharedDb));
    const setup = await h.connectPg();
    await setup.query("CREATE TABLE items (worker int, seq int)");

    const workers = await Promise.all(Array.from({ length: 6 }, () => h.connectPg()));
    await Promise.all(
      workers.map(async (client, idx) => {
        await client.query("BEGIN");
        await client.query("INSERT INTO items VALUES ($1, $2)", [idx, 1]);
        const mid = await client.query<{ cnt: string }>(
          "SELECT count(*)::text AS cnt FROM items WHERE worker = $1",
          [idx],
        );
        expect(mid.rows[0].cnt).to.equal("1");
        await client.query(idx % 2 === 0 ? "COMMIT" : "ROLLBACK");
      }),
    );

    const committed = await setup.query<{ worker: number }>(
      "SELECT worker FROM items ORDER BY worker",
    );
    expect(committed.rows.map((r) => r.worker)).to.deep.equal([0, 2, 4]);
  });

  it("isolates 2-RTT unnamed prepared statements across interleaved clients", async () => {
    harness = await attachMux(sharedDb);
    const a = await harness.connectRaw();
    const b = await harness.connectRaw();
    await a.handshake();
    await b.handshake();

    a.write(
      Buffer.concat([
        wireMsg("P", cstr(""), cstr("SELECT 111 AS v"), Buffer.from([0, 0])),
        wireMsg("S"),
      ]),
    );
    expect((await a.readUntilReady()).map((m) => m.type)).to.include("1");

    b.write(
      Buffer.concat([
        wireMsg("P", cstr(""), cstr("SELECT 222 AS v"), Buffer.from([0, 0])),
        wireMsg("B", cstr(""), cstr(""), Buffer.from([0, 0, 0, 0, 0, 0])),
        wireMsg("E", cstr(""), Buffer.from([0, 0, 0, 0])),
        wireMsg("S"),
      ]),
    );
    expect(
      (await b.readUntilReady()).find((m) => m.type === "D")?.body.toString("utf8"),
    ).to.include("222");

    a.write(
      Buffer.concat([
        wireMsg("B", cstr(""), cstr(""), Buffer.from([0, 0, 0, 0, 0, 0])),
        wireMsg("E", cstr(""), Buffer.from([0, 0, 0, 0])),
        wireMsg("S"),
      ]),
    );
    expect(
      (await a.readUntilReady()).find((m) => m.type === "D")?.body.toString("utf8"),
    ).to.include("111");

    // Re-parsing unnamed "" overwrites cleanly without 42P05
    a.write(
      Buffer.concat([
        wireMsg("P", cstr(""), cstr("SELECT 333 AS v"), Buffer.from([0, 0])),
        wireMsg("B", cstr(""), cstr(""), Buffer.from([0, 0, 0, 0, 0, 0])),
        wireMsg("E", cstr(""), Buffer.from([0, 0, 0, 0])),
        wireMsg("S"),
      ]),
    );
    const aReExec = await a.readUntilReady();
    expect(aReExec.some((m) => m.type === "E")).to.be.false;
    expect(aReExec.find((m) => m.type === "D")?.body.toString("utf8")).to.include("333");
  });

  it("namespaces duplicate and >63-byte named statements and cleans up on Close/disconnect", async () => {
    harness = await attachMux(sharedDb);
    const c1 = await harness.connectPg();
    const c2 = await harness.connectPg();

    const r1 = await c1.query<{ v: number }>({
      name: "stmtcache_shared",
      text: "SELECT $1::int + 10 AS v",
      values: [5],
    });
    const r2 = await c2.query<{ v: number }>({
      name: "stmtcache_shared",
      text: "SELECT $1::int * 10 AS v",
      values: [5],
    });
    expect(r1.rows[0].v).to.equal(15);
    expect(r2.rows[0].v).to.equal(50);

    const rLong = await c1.query<{ v: number }>({
      name: `stmt_${"x".repeat(80)}`,
      text: "SELECT $1::int AS v",
      values: [42],
    });
    expect(rLong.rows[0].v).to.equal(42);

    const raw = await harness.connectRaw();
    await raw.handshake();
    raw.write(
      Buffer.concat([
        wireMsg("P", cstr("ephemeral"), cstr("SELECT 1"), Buffer.from([0, 0])),
        wireMsg("C", Buffer.from("S"), cstr("ephemeral")),
        wireMsg("S"),
      ]),
    );
    expect((await raw.readUntilReady()).map((m) => m.type)).to.include("3");
    raw.destroy();

    await c1.end();
    const r2Again = await c2.query<{ v: number }>({
      name: "stmtcache_shared",
      text: "SELECT $1::int * 10 AS v",
      values: [7],
    });
    expect(r2Again.rows[0].v).to.equal(70);
    const stmts = await c2.query<{ name: string }>("SELECT name FROM pg_prepared_statements");
    expect(stmts.rows).to.have.lengthOf(1);
  });

  it("isolates DEALLOCATE [PREPARE] ALL and DISCARD ALL without breaking peer prepared statements", async () => {
    harness = await attachMux(sharedDb);
    const c1 = await harness.connectPg();
    const c2 = await harness.connectPg();
    await c1.query("CREATE SCHEMA IF NOT EXISTS reset_s;");

    expect(
      (
        await c2.query<{ v: number }>({
          name: "peer_keep",
          text: "SELECT $1::int + 100 AS v",
          values: [5],
        })
      ).rows[0].v,
    ).to.equal(105);

    // DEALLOCATE ALL clears only c1's prepared statements, keeping c2's intact
    await c1.query({ name: "c1_s1", text: "SELECT 1" });
    await c1.query("DEALLOCATE ALL");
    expect(
      (await c2.query<{ name: string }>("SELECT name FROM pg_prepared_statements")).rows,
    ).to.have.lengthOf(1);
    expect(
      (
        await c2.query<{ v: number }>({
          name: "peer_keep",
          text: "SELECT $1::int + 100 AS v",
          values: [6],
        })
      ).rows[0].v,
    ).to.equal(106);

    // DEALLOCATE PREPARE ALL also isolates to c1
    await c1.query({ name: "c1_s2", text: "SELECT 2" });
    await c1.query("/* cleanup */ DEALLOCATE PREPARE ALL;");
    expect(
      (await c2.query<{ name: string }>("SELECT name FROM pg_prepared_statements")).rows,
    ).to.have.lengthOf(1);

    // DISCARD ALL resets c1's statements & session settings without breaking c2's statement
    await c1.query({ name: "c1_s3", text: "SELECT 3" });
    await c1.query("SET search_path = reset_s");
    await c1.query("DISCARD ALL");
    expect(
      (await c1.query<{ search_path: string }>("SHOW search_path")).rows[0].search_path,
    ).to.equal("public");
    expect(
      (await c2.query<{ name: string }>("SELECT name FROM pg_prepared_statements")).rows,
    ).to.have.lengthOf(1);
    expect(
      (
        await c2.query<{ v: number }>({
          name: "peer_keep",
          text: "SELECT $1::int + 100 AS v",
          values: [7],
        })
      ).rows[0].v,
    ).to.equal(107);

    // DISCARD ALL inside a transaction is forwarded to PGlite for native 25001
    await c1.query("BEGIN");
    await expectPgErrorCode(c1.query("DISCARD ALL"), "25001");
    await c1.query("ROLLBACK");
  });

  it("forwards solo-client DEALLOCATE ALL and DISCARD ALL natively to PGlite", async () => {
    harness = await attachMux(sharedDb);
    const solo = await harness.connectPg();

    await solo.query("PREPARE p AS SELECT 1 AS v");
    await solo.query("DEALLOCATE ALL");
    await solo.query("PREPARE p AS SELECT 2 AS v");
    expect((await solo.query<{ v: number }>("EXECUTE p")).rows[0].v).to.equal(2);

    await solo.query("DROP ROLE IF EXISTS discard_role; CREATE ROLE discard_role;");
    try {
      await solo.query("CREATE TEMP TABLE solo_tmp (x int)");
      await solo.query("SELECT pg_advisory_lock(424242)");
      await solo.query("DECLARE solo_cur CURSOR WITH HOLD FOR SELECT 1");
      await solo.query("SET SESSION AUTHORIZATION discard_role");

      await solo.query("DISCARD ALL");

      await expectPgErrorCode(solo.query("SELECT * FROM solo_tmp"), "42P01");
      await expectPgErrorCode(solo.query("FETCH 1 FROM solo_cur"), "34000");
      expect(
        (await solo.query<{ unlocked: boolean }>("SELECT pg_advisory_unlock(424242) AS unlocked"))
          .rows[0].unlocked,
      ).to.be.false;
      expect((await solo.query<{ su: string }>("SELECT session_user AS su")).rows[0].su).to.equal(
        "postgres",
      );
    } finally {
      await solo.query("DROP ROLE IF EXISTS discard_role").catch(() => undefined);
    }
  });

  it("blames the outgoing client (not incoming) when saving session state fails during handoff", async () => {
    await sharedDb.exec("CREATE SCHEMA IF NOT EXISTS save_fail_s;");
    let failSaveOnce = true;
    const wrappedDb = new Proxy(sharedDb, {
      get(target, prop, receiver) {
        if (prop === "query") {
          return (sql: string, ...rest: unknown[]) => {
            if (failSaveOnce && sql.includes("pg_catalog.pg_settings")) {
              failSaveOnce = false;
              const err = Object.assign(new Error("permission denied for pg_settings"), {
                code: "42501",
              });
              return Promise.reject(err);
            }
            return (target.query as (...args: unknown[]) => unknown)(sql, ...rest);
          };
        }
        const val = Reflect.get(target, prop, receiver) as unknown;
        return typeof val === "function"
          ? (val as (...args: unknown[]) => unknown).bind(target)
          : val;
      },
    });

    harness = await attachMux(wrappedDb);
    const outgoing = await harness.connectRaw();
    await outgoing.handshake();
    outgoing.write(wireMsg("Q", cstr("SET search_path = save_fail_s")));
    await outgoing.readUntilReady();

    // Incoming client triggers handoff; failed SAVE_SESSION_SQL must close outgoing, not incoming
    const incoming = await harness.connectPg();
    expect(
      (await incoming.query<{ search_path: string }>("SHOW search_path")).rows[0].search_path,
    ).to.equal("public");
    expect((await incoming.query<{ v: number }>("SELECT 42 AS v")).rows[0].v).to.equal(42);

    const fatalFrame = await outgoing.readOneFrame();
    expect(fatalFrame.type).to.equal("E");
    const fields = parseErrorFields(fatalFrame.body);
    expect(fields.S).to.equal("FATAL");
    expect(fields.C).to.equal("42501");
    await outgoing.waitForClose();
  });

  it("handles deferred FK error (23503) at Sync without swallowing the next extended batch", async () => {
    harness = await attachMux(sharedDb);
    const client = await harness.connectPg();
    await client.query("CREATE TABLE parent_t (id int PRIMARY KEY)");
    await client.query(
      "CREATE TABLE child_t (id int PRIMARY KEY, pid int REFERENCES parent_t(id) DEFERRABLE INITIALLY DEFERRED)",
    );

    await expectPgErrorCode(client.query("INSERT INTO child_t VALUES ($1, $2)", [1, 999]), "23503");
    expect((await client.query<{ ok: number }>("SELECT $1::int AS ok", [123])).rows[0].ok).to.equal(
      123,
    );
  });

  it("recovers cleanly after a mid-batch extended-query error before Sync", async () => {
    harness = await attachMux(sharedDb);
    const raw = await harness.connectRaw();
    await raw.handshake();

    raw.write(
      Buffer.concat([
        wireMsg("P", cstr("bad"), cstr("SELECT * FROM missing_table"), Buffer.from([0, 0])),
        wireMsg("B", cstr(""), cstr("bad"), Buffer.from([0, 0, 0, 0, 0, 0])),
        wireMsg("E", cstr(""), Buffer.from([0, 0, 0, 0])),
        wireMsg("S"),
      ]),
    );
    const errBatch = await raw.readUntilReady();
    expect(errBatch.filter((m) => m.type === "E")).to.have.lengthOf(1);
    expect(errBatch.filter((m) => m.type === "Z")).to.have.lengthOf(1);

    raw.write(
      Buffer.concat([
        wireMsg("P", cstr("ok"), cstr("SELECT 99"), Buffer.from([0, 0])),
        wireMsg("B", cstr(""), cstr("ok"), Buffer.from([0, 0, 0, 0, 0, 0])),
        wireMsg("E", cstr(""), Buffer.from([0, 0, 0, 0])),
        wireMsg("S"),
      ]),
    );
    const okBatch = await raw.readUntilReady();
    expect(okBatch.some((m) => m.type === "E")).to.be.false;
    expect(okBatch.find((m) => m.type === "D")?.body.toString("utf8")).to.include("99");
  });

  it("allows extended unnamed Parse('ABORT') rollback in an aborted transaction without 42P05", async () => {
    harness = await attachMux(sharedDb);
    const raw = await harness.connectRaw();
    await raw.handshake();

    raw.write(wireMsg("Q", cstr("BEGIN")));
    expect((await raw.readUntilReady()).pop()?.body.toString("ascii")).to.equal("T");

    raw.write(
      Buffer.concat([
        wireMsg("P", cstr(""), cstr("SELECT 1 / 0"), Buffer.from([0, 0])),
        wireMsg("B", cstr(""), cstr(""), Buffer.from([0, 0, 0, 0, 0, 0])),
        wireMsg("E", cstr(""), Buffer.from([0, 0, 0, 0])),
        wireMsg("S"),
      ]),
    );
    const errMsgs = await raw.readUntilReady();
    const errFrame = errMsgs.find((m) => m.type === "E");
    expect(errFrame && parseErrorFields(errFrame.body).C).to.equal("22012");
    expect(errMsgs[errMsgs.length - 1].body.toString("ascii")).to.equal("E");

    raw.write(
      Buffer.concat([
        wireMsg("P", cstr(""), cstr("ABORT"), Buffer.from([0, 0])),
        wireMsg("B", cstr(""), cstr(""), Buffer.from([0, 0, 0, 0, 0, 0])),
        wireMsg("E", cstr(""), Buffer.from([0, 0, 0, 0])),
        wireMsg("S"),
      ]),
    );
    const abortMsgs = await raw.readUntilReady();
    expect(abortMsgs.some((m) => m.type === "E")).to.be.false;
    expect(abortMsgs[abortMsgs.length - 1].body.toString("ascii")).to.equal("I");
  });

  it("rolls back uncommitted pipelined extended writes on mid-batch disconnect", async () => {
    harness = await attachMux(sharedDb);
    const observer = await harness.connectPg();
    await observer.query("CREATE TABLE batch_t (v int)");

    const dying = await harness.connectRaw();
    await dying.handshake();
    dying.write(
      Buffer.concat([
        wireMsg("P", cstr("ins"), cstr("INSERT INTO batch_t VALUES (777)"), Buffer.from([0, 0])),
        wireMsg("B", cstr(""), cstr("ins"), Buffer.from([0, 0, 0, 0, 0, 0])),
        wireMsg("E", cstr(""), Buffer.from([0, 0, 0, 0])),
        wireMsg("H"),
      ]),
    );
    // Wait until ParseComplete + BindComplete + CommandComplete arrive via Flush, then drop TCP.
    expect((await dying.readOneFrame()).type).to.equal("1");
    expect((await dying.readOneFrame()).type).to.equal("2");
    expect((await dying.readOneFrame()).type).to.equal("C");
    dying.destroy();

    const rows = await observer.query<{ cnt: string }>("SELECT count(*)::text AS cnt FROM batch_t");
    expect(rows.rows[0].cnt).to.equal("0");
  });

  it("rolls back abrupt mid-tx disconnect without wiping peer state and cleans temp tables on last disconnect", async () => {
    harness = await attachMux(sharedDb);
    const peer = await harness.connectPg();
    await peer.query("CREATE TABLE ledger (v int)");
    await peer.query("CREATE TEMP TABLE peer_tmp (x int)");
    await peer.query("INSERT INTO peer_tmp VALUES (7)");
    await peer.query({ name: "peer_stmt", text: "SELECT x FROM peer_tmp" });

    const dying = await harness.connectRaw();
    await dying.handshake();
    dying.write(wireMsg("Q", cstr("BEGIN; INSERT INTO ledger VALUES (999);")));
    expect((await dying.readUntilReady()).pop()?.body.toString("ascii")).to.equal("T");
    dying.destroy();

    expect(
      (await peer.query<{ cnt: string }>("SELECT count(*)::text AS cnt FROM ledger")).rows[0].cnt,
    ).to.equal("0");
    expect(
      (await peer.query<{ x: number }>({ name: "peer_stmt", text: "SELECT x FROM peer_tmp" }))
        .rows[0].x,
    ).to.equal(7);

    await peer.end();
    const fresh = await harness.connectPg();
    await expectPgErrorCode(fresh.query("SELECT * FROM peer_tmp"), "42P01");
  });

  it("isolates SET SESSION AUTHORIZATION and fails closed with FATAL 22023 when role is dropped", async () => {
    harness = await attachMux(sharedDb);
    const c1 = await harness.connectPg();
    const c2 = await harness.connectPg();
    await c1.query("DROP ROLE IF EXISTS sa_role; CREATE ROLE sa_role;");
    try {
      await c1.query("SET SESSION AUTHORIZATION sa_role");
      expect(
        (
          await c1.query<{ su: string; cu: string }>(
            "SELECT session_user AS su, current_user AS cu",
          )
        ).rows[0],
      ).to.deep.equal({ su: "sa_role", cu: "sa_role" });

      // Client B must remain postgres (never demoted by Client A's SET SESSION AUTHORIZATION)
      expect(
        (
          await c2.query<{ su: string; cu: string }>(
            "SELECT session_user AS su, current_user AS cu",
          )
        ).rows[0],
      ).to.deep.equal({ su: "postgres", cu: "postgres" });

      // Client A regains its saved session_authorization cleanly
      expect(
        (
          await c1.query<{ su: string; cu: string }>(
            "SELECT session_user AS su, current_user AS cu",
          )
        ).rows[0],
      ).to.deep.equal({ su: "sa_role", cu: "sa_role" });

      // Dropping sa_role forces Client A to fail closed with FATAL 22023, never falling back to postgres
      await c2.query("DROP ROLE sa_role");
      await expectPgErrorCode(c1.query("SELECT current_user"), "22023", "FATAL");
      expect((await c2.query<{ u: string }>("SELECT current_user AS u")).rows[0].u).to.equal(
        "postgres",
      );
    } finally {
      await c2.query("DROP ROLE IF EXISTS sa_role").catch(() => undefined);
    }
  });

  it("isolates set_config(..., false), DO-block SET, and allowlisted startup params across clients", async () => {
    harness = await attachMux(sharedDb);
    const c1 = await harness.connectPg();
    const c2 = await harness.connectPg();
    await c1.query("CREATE SCHEMA IF NOT EXISTS iso_s1; CREATE SCHEMA IF NOT EXISTS iso_s2;");

    // set_config(..., false) must not leak to c2 and must restore on c1
    await c1.query("SELECT set_config('search_path', 'iso_s1', false)");
    expect(
      (await c2.query<{ search_path: string }>("SHOW search_path")).rows[0].search_path,
    ).to.equal("public");
    expect(
      (await c1.query<{ search_path: string }>("SHOW search_path")).rows[0].search_path,
    ).to.equal("iso_s1");

    // DO $$ BEGIN SET ...; END $$ must not leak to c2 and must restore on c1
    await c1.query("DO $$ BEGIN SET search_path = iso_s2; END $$;");
    expect(
      (await c2.query<{ search_path: string }>("SHOW search_path")).rows[0].search_path,
    ).to.equal("public");
    expect(
      (await c1.query<{ search_path: string }>("SHOW search_path")).rows[0].search_path,
    ).to.equal("iso_s2");

    // Allowlisted startup param (search_path) is applied; cosmetic and prototype keys are ignored
    const startupRaw = await harness.connectRaw();
    await startupRaw.handshake({
      search_path: "iso_s1",
      application_name: "ignored_app",
      constructor: "foo",
    });
    startupRaw.write(
      wireMsg(
        "Q",
        cstr("SELECT current_setting('search_path'), current_setting('application_name')"),
      ),
    );
    const res = await startupRaw.readUntilReady();
    expect(res.some((m) => m.type === "E")).to.be.false;
    const rowText = res.find((m) => m.type === "D")?.body.toString("utf8") ?? "";
    expect(rowText).to.include("iso_s1");
    expect(rowText).to.not.include("ignored_app");
  });

  it("rejects COPY FROM STDIN via CopyFail without SQL parsing or false positives", async () => {
    harness = await attachMux(sharedDb);
    const client = await harness.connectPg();
    await client.query('CREATE TABLE copy_t (x int); CREATE TABLE "a;b" (x int);');
    await client.query("INSERT INTO copy_t VALUES (1)");

    // String literals and dollar-quoted function bodies containing COPY FROM STDIN must succeed
    expect(
      (await client.query<{ s: string }>("SELECT 'a; COPY t FROM STDIN' AS s")).rows[0].s,
    ).to.equal("a; COPY t FROM STDIN");
    await client.query(
      "CREATE FUNCTION copy_literal_fn() RETURNS text LANGUAGE sql AS $$ SELECT 'x; COPY t FROM STDIN' $$",
    );
    expect((await client.query<{ s: string }>("SELECT copy_literal_fn() AS s")).rows[0].s).to.equal(
      "x; COPY t FROM STDIN",
    );

    // Quoted identifiers, options mentioning 'to stdout', and multi-statement COPY fail cleanly with 57014
    await expectPgErrorCode(client.query('COPY "a;b" FROM STDIN'), "57014");
    await expectPgErrorCode(
      client.query("COPY copy_t FROM STDIN WITH (NULL 'to stdout')"),
      "57014",
    );
    await expectPgErrorCode(client.query("SELECT 1; COPY copy_t FROM STDIN;"), "57014");
    expect((await client.query<{ ok: number }>("SELECT 1 AS ok")).rows[0].ok).to.equal(1);

    // COPY TO STDOUT continues to stream CopyOutResponse ('H') without interference
    const raw = await harness.connectRaw();
    await raw.handshake();
    raw.write(wireMsg("Q", cstr("COPY (SELECT 'from stdin') TO STDOUT")));
    const stdoutMsgs = await raw.readUntilReady();
    expect(stdoutMsgs.some((m) => m.type === "H")).to.be.true;
    expect(stdoutMsgs.some((m) => m.type === "E")).to.be.false;

    raw.write(wireMsg("Q", cstr("COPY copy_t TO STDOUT")));
    const tableStdout = await raw.readUntilReady();
    expect(tableStdout.some((m) => m.type === "H")).to.be.true;
    expect(tableStdout.some((m) => m.type === "E")).to.be.false;

    // COPY FROM STDIN inside BEGIN aborts the tx ('E') and rolls back prior writes
    await expectPgErrorCode(
      client.query("BEGIN; INSERT INTO copy_t VALUES (77); COPY copy_t FROM STDIN;"),
      "57014",
    );
    await expectPgErrorCode(client.query("SELECT 1"), "25P02");
    await client.query("ROLLBACK");
    expect(
      (await client.query<{ cnt: string }>("SELECT count(*)::text AS cnt FROM copy_t")).rows[0].cnt,
    ).to.equal("1");

    // Extended pipelined INSERT + COPY FROM STDIN strips CopyInResponse ('G'), fails 57014, and rolls back INSERT
    raw.write(
      Buffer.concat([
        wireMsg("P", cstr("i1"), cstr("INSERT INTO copy_t VALUES (55)"), Buffer.from([0, 0])),
        wireMsg("B", cstr(""), cstr("i1"), Buffer.from([0, 0, 0, 0, 0, 0])),
        wireMsg("E", cstr(""), Buffer.from([0, 0, 0, 0])),
        wireMsg("P", cstr("c1"), cstr("COPY copy_t FROM STDIN"), Buffer.from([0, 0])),
        wireMsg("B", cstr(""), cstr("c1"), Buffer.from([0, 0, 0, 0, 0, 0])),
        wireMsg("E", cstr(""), Buffer.from([0, 0, 0, 0])),
        wireMsg("S"),
      ]),
    );
    const pipeMsgs = await raw.readUntilReady();
    expect(pipeMsgs.some((m) => m.type === "G")).to.be.false;
    const copyErr = pipeMsgs.find((m) => m.type === "E");
    expect(copyErr && parseErrorFields(copyErr.body).C).to.equal("57014");
    expect(
      (await client.query<{ cnt: string }>("SELECT count(*)::text AS cnt FROM copy_t")).rows[0].cnt,
    ).to.equal("1");
  });

  it("ignores pipelined CopyData/CopyDone/CopyFail outside COPY mode without disconnecting", async () => {
    harness = await attachMux(sharedDb);
    const raw = await harness.connectRaw();
    await raw.handshake();
    raw.write(wireMsg("Q", cstr("CREATE TABLE copy_pipe (x int)")));
    await raw.readUntilReady();

    raw.write(
      Buffer.concat([
        wireMsg("Q", cstr("COPY copy_pipe FROM STDIN")),
        wireMsg("d", Buffer.from("1\n")),
        wireMsg("c"),
        wireMsg("f", cstr("cancel")),
        wireMsg("Q", cstr("SELECT 42 AS v")),
      ]),
    );
    const copyMsgs = await raw.readUntilReady();
    expect(copyMsgs.some((m) => m.type === "G")).to.be.false;
    const copyErr = copyMsgs.find((m) => m.type === "E");
    expect(copyErr && parseErrorFields(copyErr.body).C).to.equal("57014");

    const okMsgs = await raw.readUntilReady();
    expect(okMsgs.some((m) => m.type === "E")).to.be.false;
    expect(okMsgs.find((m) => m.type === "D")?.body.toString("utf8")).to.include("42");
  });

  it("releases lock after Parse + Flush followed by simple Query, while keeping aborted batches intact", async () => {
    harness = await attachMux(sharedDb, { idleTransactionTimeoutMs: 0 });
    const raw = await harness.connectRaw();
    const peer = await harness.connectPg();
    await raw.handshake();

    raw.write(
      Buffer.concat([
        wireMsg("P", cstr("pf_stmt"), cstr("SELECT 1"), Buffer.from([0, 0])),
        wireMsg("H"),
        wireMsg("Q", cstr("SELECT 7 AS v")),
      ]),
    );
    expect((await raw.readOneFrame()).type).to.equal("1");
    const qMsgs = await raw.readUntilReady();
    expect(qMsgs.find((m) => m.type === "D")?.body.toString("utf8")).to.include("7");

    // Lock must already be released (idleTransactionTimeoutMs is 0, so a leak would hang forever).
    expect((await peer.query<{ v: number }>("SELECT 99 AS v")).rows[0].v).to.equal(99);

    // Simple Query while batchAborted returns 0 bytes and must NOT mark mux dead or clear batchAborted.
    raw.write(
      Buffer.concat([
        wireMsg("P", cstr("bad_stmt"), cstr("SELECT * FROM nonexistent_tbl"), Buffer.from([0, 0])),
        wireMsg("Q", cstr("SELECT 1")),
        wireMsg("S"),
      ]),
    );
    const abortedMsgs = await raw.readUntilReady();
    expect(abortedMsgs.filter((m) => m.type === "E")).to.have.lengthOf(1);
    expect((await peer.query<{ v: number }>("SELECT 100 AS v")).rows[0].v).to.equal(100);
  });

  it("marks mux dead cleanly on LATIN1 encoding crash for both same-client and 2-client handoff", async () => {
    // 1. Same-client 0-byte reply after SET client_encoding = 'LATIN1'
    const db1 = await PGlite.create();
    const h1 = await attachMux(db1);
    try {
      const c1 = await h1.connectPg();
      await c1.query("SET client_encoding = 'LATIN1'");
      await expectPgErrorCode(c1.query("SELECT 1"), "57P01", "FATAL");
    } finally {
      await h1.close();
      await db1.close().catch(() => undefined);
    }

    // 2. Two-client handoff where SAVE_SESSION_SQL throws Emscripten TypeError
    const db2 = await PGlite.create();
    const h2 = await attachMux(db2);
    try {
      const c1 = await h2.connectPg();
      const c2 = await h2.connectPg();
      await c1.query("SET client_encoding = 'LATIN1'");
      await expectPgErrorCode(c2.query("SELECT 1"), "57P01", "FATAL");
    } finally {
      await h2.close();
      await db2.close().catch(() => undefined);
    }
  });

  it("does not wedge the lock on a standalone idle Flush ('H')", async () => {
    harness = await attachMux(sharedDb);
    const raw = await harness.connectRaw();
    const peer = await harness.connectPg();
    await raw.handshake();

    raw.write(wireMsg("H"));
    expect((await peer.query<{ v: number }>("SELECT 42 AS v")).rows[0].v).to.equal(42);
  });

  it("closes client with FATAL 08P01 on unknown or malformed frontend frames", async () => {
    const warnings: string[] = [];
    harness = await attachMux(sharedDb, { logger: { warn: (msg) => warnings.push(msg) } });
    const peer = await harness.connectPg();

    for (const badFrame of [wireMsg("!"), wireMsg("P", Buffer.from("no_nul"))]) {
      const raw = await harness.connectRaw();
      await raw.handshake();
      raw.write(badFrame);
      const errFrame = await raw.readOneFrame();
      expect(errFrame.type).to.equal("E");
      const fields = parseErrorFields(errFrame.body);
      expect(fields.S).to.equal("FATAL");
      expect(fields.C).to.equal("08P01");
      await raw.waitForClose();
    }
    expect(warnings).to.deep.equal([]);
    expect((await peer.query<{ v: number }>("SELECT 1 AS v")).rows[0].v).to.equal(1);
  });

  it("marks mux dead on WASM trap, logs cleanly, and sends FATAL 57P01 to new sockets", async () => {
    let rawCalls = 0;
    const warnings: string[] = [];
    const fakeDb = {
      execProtocolRaw: async () => {
        rawCalls++;
        // Emscripten ExitStatus is a plain object, not an Error instance.
        const exitStatus: unknown = { name: "ExitStatus", status: 1 };
        throw exitStatus;
      },
    } as unknown as PGlite;

    harness = await attachMux(fakeDb, { logger: { warn: (msg) => warnings.push(msg) } });
    const raw = await harness.connectRaw();
    await raw.handshake();

    raw.write(wireMsg("Q", cstr("SELECT 1")));
    const fatalFrame = await raw.readOneFrame();
    expect(fatalFrame.type).to.equal("E");
    expect(parseErrorFields(fatalFrame.body).S).to.equal("FATAL");
    await raw.waitForClose();
    expect(rawCalls).to.equal(1);
    expect(warnings).to.have.lengthOf(1);
    expect(warnings[0]).to.include("ExitStatus(1)");
    expect(warnings[0]).to.not.include("[object Object]");

    // Subsequent sockets attaching to the dead mux receive FATAL 57P01 and never call execProtocolRaw
    const late = await harness.connectRaw();
    const lateFatal = await late.readOneFrame();
    expect(lateFatal.type).to.equal("E");
    const lateFields = parseErrorFields(lateFatal.body);
    expect(lateFields.S).to.equal("FATAL");
    expect(lateFields.C).to.equal("57P01");
    expect(lateFields.M).to.include("restart the emulator");
    await late.waitForClose();
    expect(rawCalls).to.equal(1);
  });

  it("evicts idle tx or stalled batch with 25P03 only when waiter queues and timeout > 0", async () => {
    harness = await attachMux(sharedDb, { idleTransactionTimeoutMs: 0 });
    const a0 = await harness.connectPg();
    const b0 = await harness.connectPg();
    await a0.query("BEGIN");
    const b0Pending = b0.query<{ v: number }>("SELECT 1 AS v");
    await new Promise((r) => setImmediate(r));
    await a0.query("COMMIT");
    expect((await b0Pending).rows[0].v).to.equal(1);
    await harness.close();

    harness = await attachMux(sharedDb, { idleTransactionTimeoutMs: 50 });
    const waiter = await harness.connectPg();
    for (const stallWire of [
      wireMsg("Q", cstr("BEGIN")),
      wireMsg("P", cstr("s_stall"), cstr("SELECT 1"), Buffer.from([0, 0])),
    ]) {
      const holder = await harness.connectRaw();
      await holder.handshake();
      holder.write(stallWire);
      if (stallWire[0] === "Q".charCodeAt(0)) await holder.readUntilReady();
      else expect((await holder.readOneFrame()).type).to.equal("1");

      const waiterRes = waiter.query<{ v: number }>("SELECT 7 AS v");
      const evicted = await holder.readOneFrame();
      expect(evicted.type).to.equal("E");
      const fields = parseErrorFields(evicted.body);
      expect(fields.S).to.equal("FATAL");
      expect(fields.C).to.equal("25P03");
      await holder.waitForClose();
      expect((await waiterRes).rows[0].v).to.equal(7);
    }
  });

  it("does not evict idle tx when queued clients disconnect before timeout", async () => {
    harness = await attachMux(sharedDb, { idleTransactionTimeoutMs: 120 });
    const holder = await harness.connectPg();
    await holder.query("CREATE TABLE keep_alive (v int)");

    const cleanupPeer = await harness.connectRaw();
    await cleanupPeer.handshake();
    cleanupPeer.write(
      Buffer.concat([
        wireMsg("P", cstr("cleanup_stmt"), cstr("SELECT 1"), Buffer.from([0, 0])),
        wireMsg("S"),
      ]),
    );
    await cleanupPeer.readUntilReady();

    const transientWaiter = await harness.connectRaw();
    await transientWaiter.handshake();

    await holder.query("BEGIN");
    await holder.query("INSERT INTO keep_alive VALUES (42)");

    // Disconnecting peer with prepared statement queues for cleanup; must not arm idle eviction.
    cleanupPeer.destroy();
    // Live waiter queues and arms the idle timer, then disconnects before timeout; must disarm it.
    transientWaiter.write(wireMsg("Q", cstr("SELECT 1")));
    await new Promise((r) => setTimeout(r, 20));
    transientWaiter.destroy();

    await new Promise((r) => setTimeout(r, 220));
    await holder.query("COMMIT");
    expect((await holder.query<{ v: number }>("SELECT v FROM keep_alive")).rows).to.deep.equal([
      { v: 42 },
    ]);
  });

  it("short-circuits idle empty-query pings while another client holds a transaction", async () => {
    harness = await attachMux(sharedDb, { idleTransactionTimeoutMs: 80 });
    const holder = await harness.connectPg();
    await holder.query("CREATE TABLE ping_t (v int)");

    const pinger = await harness.connectRaw();
    await pinger.handshake();

    await holder.query("BEGIN");
    await holder.query("INSERT INTO ping_t VALUES (1)");

    for (const sql of [";", "-- ping"]) {
      pinger.write(wireMsg("Q", cstr(sql)));
      const msgs = await pinger.readUntilReady();
      expect(msgs.map((m) => m.type)).to.deep.equal(["I", "Z"]);
      expect(msgs[1].body.toString("ascii")).to.equal("I");
    }

    await new Promise((r) => setTimeout(r, 150));
    await holder.query("COMMIT");
    expect((await holder.query<{ v: number }>("SELECT v FROM ping_t")).rows).to.deep.equal([
      { v: 1 },
    ]);
  });

  it("drains concurrent stop() calls cleanly with an active tx client and queued client waiter", async () => {
    const h = (harness = await attachMux(sharedDb, { idleTransactionTimeoutMs: 0 }));
    const holder = await h.connectRaw();
    const waiter = await h.connectRaw();
    await holder.handshake();
    await waiter.handshake();

    holder.write(wireMsg("Q", cstr("BEGIN")));
    expect((await holder.readUntilReady()).pop()?.body.toString("ascii")).to.equal("T");

    // Queue waiter behind holder's open transaction, then trigger concurrent stop() calls
    waiter.write(wireMsg("Q", cstr("SELECT 1")));
    await new Promise((r) => setImmediate(r));
    await Promise.all([h.mux.stop(), h.mux.stop()]);

    for (const sock of [holder, waiter]) {
      const frame = await sock.readOneFrame();
      expect(frame.type).to.equal("E");
      const fields = parseErrorFields(frame.body);
      expect(fields.S).to.equal("FATAL");
      expect(fields.C).to.equal("57P01");
      await sock.waitForClose();
    }
  });

  it("handles SSL/GSS rejection and CancelRequest clean close", async () => {
    harness = await attachMux(sharedDb);
    const raw = await harness.connectRaw();
    raw.write(int32Packet(8, SSL_REQUEST_CODE));
    expect(await raw.readByte()).to.equal("N");
    raw.write(int32Packet(8, GSSENC_REQUEST_CODE));
    expect(await raw.readByte()).to.equal("N");

    const handshake = await raw.handshake();
    expect(handshake.some((m) => m.type === "R")).to.be.true;
    expect(handshake[handshake.length - 1].type).to.equal("Z");

    const cancel = await harness.connectRaw();
    cancel.write(int32Packet(16, CANCEL_REQUEST_CODE, 1, 12345));
    await cancel.waitForClose();
  });
});

describe("SqlPostgresServer", function (this: Mocha.Suite) {
  this.timeout(30_000);

  it("supports CONCURRENTLY, PL/pgSQL EXCEPTION WHEN, non-superuser pgvector, and persistence", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sql-pg-server-"));
    const dataDir = path.join(tmpDir, "data");
    const server = new SqlPostgresServer({ dataDirectory: dataDir });

    try {
      const [srv1, srv2] = await Promise.all([
        server.start("127.0.0.1", 0),
        server.start("127.0.0.1", 0),
      ]);
      expect(srv1).to.equal(srv2);
      const { port } = srv1.address() as net.AddressInfo;

      const client = new pg.Client({
        host: "127.0.0.1",
        port,
        user: "postgres",
        database: "postgres",
      });
      await client.connect();
      try {
        await client.query("CREATE TABLE docs (id int PRIMARY KEY, body text)");
        await client.query("CREATE INDEX CONCURRENTLY docs_body_idx ON docs (body)");
        await client.query("INSERT INTO docs VALUES (1, 'hello')");
        await client.query(
          "DO $$ BEGIN PERFORM 1 / 0; EXCEPTION WHEN division_by_zero THEN NULL; END $$;",
        );

        await client.query("CREATE ROLE app_migrator");
        await client.query("GRANT CREATE ON SCHEMA public TO app_migrator");
        await client.query("SET ROLE app_migrator");
        await client.query("CREATE EXTENSION vector");
        expect(
          (await client.query<{ v: string }>("SELECT '[1,2,3]'::vector::text AS v")).rows[0].v,
        ).to.equal("[1,2,3]");
        await client.query("RESET ROLE");
      } finally {
        await client.end();
      }
    } finally {
      await server.stop();
    }

    // Reopen dataDirectory to verify persistence across restart
    const reopened = new SqlPostgresServer({ dataDirectory: dataDir });
    try {
      const netSrv = await reopened.start("127.0.0.1", 0);
      const { port } = netSrv.address() as net.AddressInfo;
      const client = new pg.Client({
        host: "127.0.0.1",
        port,
        user: "postgres",
        database: "postgres",
      });
      await client.connect();
      try {
        expect((await client.query("SELECT id, body FROM docs")).rows).to.deep.equal([
          { id: 1, body: "hello" },
        ]);
      } finally {
        await client.end();
      }
    } finally {
      await reopened.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles stop() racing start() without leaking and stops cleanly with live TCP clients", async () => {
    // 1. stop() called while start() is still booting must abort start() cleanly
    const racing = new SqlPostgresServer();
    const startP = racing.start("127.0.0.1", 0);
    await Promise.all([racing.stop(), racing.stop()]);
    let raceErr = "";
    try {
      await startP;
    } catch (err: unknown) {
      raceErr = err instanceof Error ? err.message : String(err);
    }
    expect(raceErr).to.include("stopped");

    // 2. stop() while live idle and mid-transaction TCP clients are connected
    const server = new SqlPostgresServer();
    const netSrv = await server.start("127.0.0.1", 0);
    const { port } = netSrv.address() as net.AddressInfo;
    const idleClient = new pg.Client({
      host: "127.0.0.1",
      port,
      user: "postgres",
      database: "postgres",
    });
    const txClient = new pg.Client({
      host: "127.0.0.1",
      port,
      user: "postgres",
      database: "postgres",
    });
    idleClient.on("error", () => undefined);
    txClient.on("error", () => undefined);
    await idleClient.connect();
    await txClient.connect();
    await idleClient.query("SELECT 1");
    await txClient.query("BEGIN");

    await Promise.all([server.stop(), server.stop()]);
    await Promise.all([
      idleClient.end().catch(() => undefined),
      txClient.end().catch(() => undefined),
    ]);
  });

  it("rejects pg.Client with 57P01 after mux dies and resolves stop() promptly", async () => {
    const server = new SqlPostgresServer();
    let killer: pg.Client | undefined;
    let late: pg.Client | undefined;
    try {
      const netSrv = await server.start("127.0.0.1", 0);
      const { port } = netSrv.address() as net.AddressInfo;

      killer = new pg.Client({
        host: "127.0.0.1",
        port,
        user: "postgres",
        database: "postgres",
      });
      killer.on("error", () => undefined);
      await killer.connect();
      await killer.query("SET client_encoding = 'LATIN1'");
      await expectPgErrorCode(killer.query("SELECT 1"), "57P01", "FATAL");

      late = new pg.Client({
        host: "127.0.0.1",
        port,
        user: "postgres",
        database: "postgres",
      });
      late.on("error", () => undefined);
      await expectPgErrorCode(late.connect(), "57P01", "FATAL");
    } finally {
      // Stop before ending clients to ensure dead-mux sockets never block server.close().
      await server.stop();
      await killer?.end().catch(() => undefined);
      await late?.end().catch(() => undefined);
    }
  });
});
