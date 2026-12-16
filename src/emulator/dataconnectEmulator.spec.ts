import { expect } from "chai";
import * as pg from "pg";
import * as sinon from "sinon";

import * as api from "../api";
import { Config } from "../config";
import { FirebaseError } from "../error";
import { TRUNCATE_TABLES_SQL } from "./dataconnect/pgliteServer";
import { DataConnectEmulator } from "./dataconnectEmulator";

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
    let connStringStub: sinon.SinonStub;
    let connectStub: sinon.SinonStub;
    let queryStub: sinon.SinonStub;
    let endStub: sinon.SinonStub;
    let emulator: DataConnectEmulator;

    beforeEach(() => {
      connStringStub = sandbox.stub(api, "dataConnectLocalConnString").returns(CONN_STRING);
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
      await emulator.clearData();

      expect(connectStub.calledOnce).to.be.true;
      expect(queryStub.calledOnceWithExactly(TRUNCATE_TABLES_SQL)).to.be.true;
      expect(connectStub.calledBefore(queryStub)).to.be.true;
      expect(endStub.calledAfter(queryStub)).to.be.true;
    });

    it("should close the connection when truncating tables fails", async () => {
      queryStub.rejects(new Error("permission denied"));

      await expect(emulator.clearData()).to.be.rejectedWith("permission denied");

      expect(endStub.calledOnce).to.be.true;
    });

    it("should throw without connecting when there is no Postgres connection string", async () => {
      connStringStub.returns("");

      await expect(emulator.clearData()).to.be.rejectedWith(
        FirebaseError,
        "not connected to a Postgres database",
      );

      expect(connectStub.called).to.be.false;
    });
  });
});
