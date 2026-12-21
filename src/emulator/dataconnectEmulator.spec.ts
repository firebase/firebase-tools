import { expect } from "chai";
import * as pg from "pg";
import * as sinon from "sinon";

import { Config } from "../config";
import { FirebaseError } from "../error";
import { TRUNCATE_TABLES_SQL } from "./dataconnect/pgliteServer";
import { DataConnectEmulator, DataConnectEmulatorClient } from "./dataconnectEmulator";

const CONN_STRING = "postgres://localhost:5432/postgres?sslmode=disable";

describe("DataConnectEmulator", () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("clearData", () => {
    let connectStub: sinon.SinonStub;
    let queryStub: sinon.SinonStub;
    let endStub: sinon.SinonStub;
    let emulator: DataConnectEmulator;

    beforeEach(() => {
      sandbox.stub(DataConnectEmulatorClient.prototype, "configureEmulator").resolves();
      connectStub = sandbox.stub(pg.Client.prototype, "connect").resolves();
      queryStub = sandbox.stub(pg.Client.prototype, "query").resolves();
      endStub = sandbox.stub(pg.Client.prototype, "end").resolves();
      emulator = new DataConnectEmulator({
        projectId: "demo-test",
        listen: [],
        configDir: "dataconnect",
        config: new Config({}, { projectDir: __dirname }),
        autoconnectToPostgres: false,
        enable_output_schema_extensions: false,
        enable_output_generated_sdk: false,
      });
    });

    it("should connect to the external Postgres instance before truncating tables", async () => {
      await emulator.connectToPostgres(new URL(CONN_STRING), "fdcdb");

      await emulator.clearData();

      expect(connectStub.calledOnce).to.be.true;
      expect(queryStub.calledOnceWithExactly(TRUNCATE_TABLES_SQL)).to.be.true;
      expect(connectStub.calledBefore(queryStub)).to.be.true;
      expect(endStub.calledAfter(queryStub)).to.be.true;
    });

    it("should truncate the database that the emulator was configured with", async () => {
      await emulator.connectToPostgres(new URL(CONN_STRING), "fdcdb");

      await emulator.clearData();

      const client = connectStub.firstCall.thisValue as pg.Client;
      expect(client.host).to.equal("localhost");
      expect(client.port).to.equal(5432);
      expect(client.database).to.equal("fdcdb");
    });

    it("should handle errors emitted by the Postgres client", async () => {
      await emulator.connectToPostgres(new URL(CONN_STRING), "fdcdb");

      await emulator.clearData();

      const client = connectStub.firstCall.thisValue as pg.Client;
      expect(() =>
        client.emit("error", new Error("terminating connection due to administrator command")),
      ).not.to.throw();
    });

    it("should close the connection when truncating tables fails", async () => {
      await emulator.connectToPostgres(new URL(CONN_STRING), "fdcdb");
      queryStub.rejects(new Error("permission denied"));

      await expect(emulator.clearData()).to.be.rejectedWith("permission denied");

      expect(endStub.calledOnce).to.be.true;
    });

    it("should throw without connecting when the emulator is not connected to Postgres", async () => {
      await expect(emulator.clearData()).to.be.rejectedWith(
        FirebaseError,
        "not connected to a Postgres database",
      );

      expect(connectStub.called).to.be.false;
    });
  });
});
