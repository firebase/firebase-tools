import { expect } from "chai";
import { PGlite } from "@electric-sql/pglite";
import * as fs from "node:fs";
import * as net from "node:net";
import { Client } from "pg";
import { PostgresServer, stripReadyForQuery } from "./pgliteServer";

function pgFrame(type: string, payload: Uint8Array): Uint8Array {
  const len = 4 + payload.length;
  const out = new Uint8Array(1 + len);
  out[0] = type.charCodeAt(0);
  out[1] = (len >>> 24) & 0xff;
  out[2] = (len >>> 16) & 0xff;
  out[3] = (len >>> 8) & 0xff;
  out[4] = len & 0xff;
  out.set(payload, 5);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

describe("pgliteServer", () => {
  describe("stripReadyForQuery", () => {
    const parseComplete = pgFrame("1", new Uint8Array(0));
    const bindComplete = pgFrame("2", new Uint8Array(0));
    const errorFrame = pgFrame("E", new Uint8Array([0x43, 0x32, 0x33, 0x35, 0x30, 0x35, 0x00]));
    const readyIdle = pgFrame("Z", new Uint8Array([0x49]));

    it("returns the original buffer without copying when no ReadyForQuery is present", () => {
      const buf = concatBytes(parseComplete, bindComplete);
      expect(stripReadyForQuery(buf)).to.equal(buf);
    });

    it("strips a trailing ReadyForQuery frame after ErrorResponse", () => {
      const buf = concatBytes(errorFrame, readyIdle);
      expect(stripReadyForQuery(buf)).to.deep.equal(errorFrame);
    });

    it("strips standalone and interleaved ReadyForQuery frames", () => {
      expect(stripReadyForQuery(readyIdle)).to.deep.equal(new Uint8Array(0));
      const mixed = concatBytes(readyIdle, parseComplete, readyIdle, errorFrame, readyIdle);
      expect(stripReadyForQuery(mixed)).to.deep.equal(concatBytes(parseComplete, errorFrame));
    });

    it("returns empty or malformed buffers unchanged", () => {
      const empty = new Uint8Array(0);
      expect(stripReadyForQuery(empty)).to.equal(empty);
      const badLen = new Uint8Array([0x5a, 0x00, 0x00, 0x00, 0x02]);
      expect(stripReadyForQuery(badLen)).to.equal(badLen);
    });
  });

  describe("PostgresServer extended protocol errors", () => {
    let debugLogExisted = false;

    before(() => {
      debugLogExisted = fs.existsSync("pglite-debug.log");
    });

    after(() => {
      if (!debugLogExisted) {
        try {
          fs.rmSync("pglite-debug.log", { force: true });
        } catch {
          // Ignore file-lock errors (e.g. Windows EBUSY/EPERM) during cleanup.
        }
      }
    });

    it("recovers cleanly across 20 consecutive unique-violation errors and follow-up queries", async () => {
      const pgServer = new PostgresServer({});
      pgServer.db = await PGlite.create({ database: "template1" });
      const netServer = await pgServer.createPGServer("127.0.0.1", 0);
      const { port } = netServer.address() as net.AddressInfo;
      const client = new Client({
        host: "127.0.0.1",
        port,
        user: "postgres",
        database: "postgres",
      });

      try {
        await client.connect();
        await client.query("CREATE TABLE uniq_test (id INT PRIMARY KEY)");
        await client.query("INSERT INTO uniq_test (id) VALUES ($1)", [1]);

        for (let i = 1; i <= 20; i++) {
          const [insertResult, selectResult] = await Promise.allSettled([
            client.query("INSERT INTO uniq_test (id) VALUES ($1)", [1]),
            client.query<{ n: number }>("SELECT $1::int AS n", [i]),
          ]);
          expect(insertResult.status).to.equal("rejected");
          expect((insertResult as PromiseRejectedResult).reason).to.have.property("code", "23505");
          expect(selectResult.status).to.equal("fulfilled");
          expect(
            (selectResult as PromiseFulfilledResult<{ rows: { n: number }[] }>).value.rows,
          ).to.deep.equal([{ n: i }]);
        }
      } finally {
        await client.end().catch(() => undefined);
        await pgServer.stop();
      }
    }).timeout(30000);
  });
});
