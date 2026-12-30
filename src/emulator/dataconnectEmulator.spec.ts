import { expect } from "chai";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as pg from "pg";
import * as sinon from "sinon";

import * as api from "../api";
import { Config } from "../config";
import * as dataconnectLoad from "../dataconnect/load";
import { FirebaseError } from "../error";
import * as experiments from "../experiments";
import { PostgresServer, TRUNCATE_TABLES_SQL } from "./dataconnect/pgliteServer";
import {
  DataConnectEmulator,
  DataConnectEmulatorClient,
  getEventarcEmulatorAddress,
} from "./dataconnectEmulator";
import * as downloadableEmulators from "./downloadableEmulators";
import { EventarcEmulator } from "./eventarcEmulator";
import { EmulatorRegistry } from "./registry";
import { Emulators } from "./types";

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

  describe("connectToPostgres", () => {
    let clock: sinon.SinonFakeTimers;

    beforeEach(() => {
      clock = sandbox.useFakeTimers();
    });

    function makeEmulator(post: sinon.SinonStub): DataConnectEmulator {
      sandbox.stub(EmulatorRegistry, "client").returns({ post } as any);
      return new DataConnectEmulator({} as any);
    }

    it("keeps retrying while the emulator binary is not yet listening (slow start)", async () => {
      const post = sandbox.stub();
      // Binary starts listening after ~7s: 14 failed attempts at 500ms intervals.
      post.callsFake(async () => {
        if (clock.now < 7000) {
          throw new FirebaseError(
            "Failed to make request to http://127.0.0.1:9499/emulator/configure",
          );
        }
      });
      const emulator = makeEmulator(post);

      const p = emulator.connectToPostgres(new URL(CONN_STRING));
      await clock.tickAsync(10000);

      expect(await p).to.equal(true);
      expect(post.callCount).to.be.greaterThan(3);
    });

    for (const status of [400, 500]) {
      it(`does not keep retrying when the emulator answers with HTTP ${status}`, async () => {
        const post = sandbox.stub().rejects(
          new FirebaseError(`HTTP Error: ${status}, bad postgres`, {
            context: { body: { message: "bad postgres" }, response: { statusCode: status } },
            status,
          }),
        );
        const emulator = makeEmulator(post);

        const p = emulator.connectToPostgres(new URL(CONN_STRING));
        const assertion = expect(p).to.be.rejectedWith("bad postgres");
        await clock.tickAsync(120000);

        await assertion;
        expect(post.callCount).to.equal(3);
      });
    }

    it("gives up with the last error if the emulator never starts listening", async () => {
      const post = sandbox.stub().rejects(new FirebaseError("Failed to make request"));
      const emulator = makeEmulator(post);

      const p = emulator.connectToPostgres(new URL(CONN_STRING));
      const assertion = expect(p).to.be.rejectedWith("Failed to make request");
      await clock.tickAsync(120000);

      await assertion;
    });
  });

  describe("exportData", () => {
    let originalCwd: string;
    let tmpRoot: string;

    beforeEach(() => {
      originalCwd = process.cwd();
      tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dc-emulator-test-")));
    });

    afterEach(() => {
      process.chdir(originalCwd);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    it("resolves a relative exportPath against cwd rather than config.projectDir", async () => {
      const projectDir = path.join(tmpRoot, "project");
      const subDir = path.join(projectDir, "functions");
      fs.mkdirSync(subDir, { recursive: true });

      sandbox.stub(DataConnectEmulator, "build").resolves({ metadata: {}, errors: [] });
      sandbox.stub(downloadableEmulators, "start").resolves();
      sandbox.stub(dataconnectLoad, "load").resolves({
        serviceName: "projects/demo-test/locations/us-central1/services/my-service",
        sourceDirectory: path.join(projectDir, "dataconnect"),
        schemas: [],
        connectorInfo: [],
        dataConnectYaml: {
          serviceId: "my-service",
          location: "us-central1",
          schema: {
            source: "./schema",
            datasource: {
              postgresql: { database: "postgres", cloudSql: { instanceId: "my-instance" } },
            },
          },
          connectorDirs: [],
        },
      });
      sandbox.stub(api, "dataConnectLocalConnString").returns("");

      const fakeServer = new net.Server();
      sandbox
        .stub(fakeServer, "address")
        .returns({ address: "127.0.0.1", family: "IPv4", port: 5432 });
      sandbox.stub(PostgresServer.prototype, "createPGServer").resolves(fakeServer);
      sandbox.stub(DataConnectEmulator.prototype, "connectToPostgres").resolves(true);
      const exportStub = sandbox.stub(PostgresServer.prototype, "exportData").resolves();

      const emulator = new DataConnectEmulator({
        projectId: "demo-test",
        listen: [{ address: "127.0.0.1", port: 9399, family: "IPv4" }],
        configDir: "dataconnect",
        config: new Config({}, { projectDir }),
        autoconnectToPostgres: true,
        postgresListen: [{ address: "127.0.0.1", port: 5432, family: "IPv4" }],
        enable_output_schema_extensions: false,
        enable_output_generated_sdk: false,
      });
      await emulator.start();

      process.chdir(subDir);
      await emulator.exportData("relative-export");

      expect(
        exportStub.calledOnceWithExactly(path.join(subDir, "relative-export", "postgres.tar.gz")),
      ).to.be.true;
    });
  });

  describe("getEventarcEmulatorAddress", () => {
    afterEach(() => {
      experiments.setEnabled("fsceventtriggers", null);
    });

    function stubRegistry(opts: { functionsRunning: boolean; eventarc?: EventarcEmulator }): void {
      sandbox
        .stub(EmulatorRegistry, "isRunning")
        .callsFake((emulator: Emulators) =>
          emulator === Emulators.FUNCTIONS
            ? opts.functionsRunning
            : emulator === Emulators.EVENTARC && !!opts.eventarc,
        );
      sandbox
        .stub(EmulatorRegistry, "get")
        .callsFake((emulator: Emulators) =>
          emulator === Emulators.EVENTARC ? opts.eventarc : undefined,
        );
    }

    it("returns undefined when fsceventtriggers experiment is disabled", () => {
      experiments.setEnabled("fsceventtriggers", false);
      stubRegistry({
        functionsRunning: true,
        eventarc: new EventarcEmulator({ host: "127.0.0.1", port: 9299 }),
      });

      expect(getEventarcEmulatorAddress()).to.be.undefined;
    });

    it("returns undefined when Functions emulator is not running", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({
        functionsRunning: false,
        eventarc: new EventarcEmulator({ host: "127.0.0.1", port: 9299 }),
      });

      expect(getEventarcEmulatorAddress()).to.be.undefined;
    });

    it("returns undefined when Eventarc emulator is not running", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({ functionsRunning: true });

      expect(getEventarcEmulatorAddress()).to.be.undefined;
    });

    it("maps 0.0.0.0 wildcard host to 127.0.0.1", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({
        functionsRunning: true,
        eventarc: new EventarcEmulator({ host: "0.0.0.0", port: 9299 }),
      });

      expect(getEventarcEmulatorAddress()).to.equal("127.0.0.1:9299");
    });

    it("maps :: wildcard host to bracketed ::1", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({
        functionsRunning: true,
        eventarc: new EventarcEmulator({ host: "::", port: 9301 }),
      });

      expect(getEventarcEmulatorAddress()).to.equal("[::1]:9301");
    });

    it("preserves explicit host and port", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({
        functionsRunning: true,
        eventarc: new EventarcEmulator({ host: "localhost", port: 9302 }),
      });

      expect(getEventarcEmulatorAddress()).to.equal("localhost:9302");
    });

    it("wraps IPv6 literal hosts in brackets", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({
        functionsRunning: true,
        eventarc: new EventarcEmulator({ host: "::1", port: 9303 }),
      });

      expect(getEventarcEmulatorAddress()).to.equal("[::1]:9303");
    });
  });
});
