import { expect } from "chai";
import * as childProcess from "child_process";
import { EventEmitter } from "events";
import * as fs from "fs-extra";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as pg from "pg";
import { PassThrough } from "stream";
import * as sinon from "sinon";

import * as api from "../api";
import { Config } from "../config";
import * as loadModule from "../dataconnect/load";
import { FirebaseError } from "../error";
import * as experiments from "../experiments";
import { PostgresServer, TRUNCATE_TABLES_SQL } from "./dataconnect/pgliteServer";
import {
  DataConnectEmulator,
  DataConnectEmulatorArgs,
  DataConnectEmulatorClient,
  getEventarcEmulatorAddress,
} from "./dataconnectEmulator";
import * as downloadableEmulators from "./downloadableEmulators";
import { EmulatorLogger } from "./emulatorLogger";
import { EventarcEmulator } from "./eventarcEmulator";
import { EmulatorRegistry } from "./registry";
import { Emulators } from "./types";

const CONN_STRING = "postgres://localhost:5432/postgres?sslmode=disable";

describe("DataConnectEmulator", () => {
  let sandbox: sinon.SinonSandbox;
  let startStub: sinon.SinonStub;
  let stopStub: sinon.SinonStub;
  let loadStub: sinon.SinonStub;
  let connStrStub: sinon.SinonStub;
  let createPGServerStub: sinon.SinonStub;
  let pgStopStub: sinon.SinonStub;
  let getInfoStub: sinon.SinonStub;

  function makeArgs(overrides: Partial<DataConnectEmulatorArgs> = {}): DataConnectEmulatorArgs {
    const config = {
      path: (p: string) => `/workspace/${p}`,
      get: () => undefined,
    } as unknown as Config;
    return {
      projectId: "demo-test",
      listen: [{ address: "127.0.0.1", port: 9399, family: "IPv4" }],
      configDir: "dataconnect",
      auto_download: true,
      config,
      autoconnectToPostgres: true,
      postgresListen: [{ address: "127.0.0.1", port: 5432, family: "IPv4" }],
      enable_output_schema_extensions: true,
      enable_output_generated_sdk: true,
      ...overrides,
    };
  }

  function stubDatabaseName(database: string): void {
    loadStub.resolves({
      serviceName: "projects/demo-test/locations/us-central1/services/my-service",
      sourceDirectory: "/workspace/dataconnect",
      schemas: [],
      connectorInfo: [],
      dataConnectYaml: {
        serviceId: "my-service",
        location: "us-central1",
        connectorDirs: [],
        schema: { source: "./schema", datasource: { postgresql: { database } } },
      },
    });
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    startStub = sandbox.stub(downloadableEmulators, "start").resolves();
    stopStub = sandbox.stub(downloadableEmulators, "stop").resolves();
    sandbox.stub(DataConnectEmulator, "build").resolves({});
    loadStub = sandbox.stub(loadModule, "load");
    stubDatabaseName("appdb");
    connStrStub = sandbox.stub(api, "dataConnectLocalConnString").returns("");
    const fakePgServer = new EventEmitter() as net.Server;
    fakePgServer.address = () => ({ address: "127.0.0.1", family: "IPv4", port: 5432 });
    createPGServerStub = sandbox
      .stub(PostgresServer.prototype, "createPGServer")
      .resolves(fakePgServer);
    pgStopStub = sandbox.stub(PostgresServer.prototype, "stop").resolves();
    getInfoStub = sandbox.stub(DataConnectEmulatorClient.prototype, "getInfo").resolves({
      version: "",
      services: [
        {
          serviceId: "my-service",
          connectionString: "postgres://127.0.0.1:5432/appdb?sslmode=disable",
        },
      ],
    });
  });

  afterEach(() => {
    const details = downloadableEmulators.get(Emulators.DATACONNECT);
    details.instance = null;
    details.stdout = null;
    sandbox.restore();
  });

  it("starts PGlite before spawning fdc dev, passes --local_connection_string, and stops both", async () => {
    const emulator = new DataConnectEmulator(makeArgs());
    await emulator.start();

    expect(createPGServerStub).to.have.been.calledOnceWithExactly("127.0.0.1", 5432);
    expect(startStub).to.have.been.calledOnce;
    expect(createPGServerStub.calledBefore(startStub)).to.be.true;
    const startArgs = startStub.firstCall.args[1] as Record<string, unknown>;
    expect(startArgs.local_connection_string).to.equal(
      "postgres://127.0.0.1:5432/appdb?sslmode=disable",
    );

    await emulator.connect();
    await emulator.stop();
    await emulator.stop();
    expect(pgStopStub).to.have.been.calledOnce;
    expect(stopStub).to.have.been.calledWithExactly(Emulators.DATACONNECT);
  });

  it("brackets IPv6 listen addresses and URL-encodes the database name", async () => {
    stubDatabaseName("my db");
    const emulator = new DataConnectEmulator(
      makeArgs({ postgresListen: [{ address: "::", port: 5432, family: "IPv6" }] }),
    );
    await emulator.start();

    const startArgs = startStub.firstCall.args[1] as Record<string, unknown>;
    expect(startArgs.local_connection_string).to.equal(
      "postgres://[::1]:5432/my%20db?sslmode=disable",
    );
  });

  it("overrides DB name, strips dbname/password from flag, and passes PGPASSWORD via env without starting PGlite", async () => {
    const cases: { input: string; expected: string; expectedPassword?: string }[] = [
      {
        input: "postgres://alice:secret@127.0.0.1:5433/wrongdb?sslmode=disable",
        expected: "postgres://alice@127.0.0.1:5433/appdb?sslmode=disable",
        expectedPassword: "secret",
      },
      {
        input: "postgresql://user:p%40ss%2B1@localhost:5432?sslmode=disable",
        expected: "postgresql://user@localhost:5432/appdb?sslmode=disable",
        expectedPassword: "p@ss+1",
      },
      {
        input:
          "postgres://user@127.0.0.1:5432/old?dbname=legacy&password=query%20secret&sslmode=disable",
        expected: "postgres://user@127.0.0.1:5432/appdb?sslmode=disable",
        expectedPassword: "query secret",
      },
      {
        input: "postgres:///olddb?host=/var/run/postgresql",
        expected: "postgres:///appdb?host=/var/run/postgresql",
        expectedPassword: undefined,
      },
    ];

    const envWithoutPgPassword: Record<string, string | undefined> = { ...process.env };
    delete envWithoutPgPassword.PGPASSWORD;
    sandbox.stub(process, "env").value(envWithoutPgPassword);

    for (const { input, expected, expectedPassword } of cases) {
      connStrStub.returns(input);
      startStub.resetHistory();
      const emulator = new DataConnectEmulator(makeArgs({ postgresListen: undefined }));
      await emulator.start();

      expect(createPGServerStub).to.not.have.been.called;
      const startArgs = startStub.firstCall.args[1] as Record<string, unknown>;
      const startEnv = startStub.firstCall.args[2] as NodeJS.ProcessEnv;
      expect(startArgs.local_connection_string).to.equal(expected);
      expect(startEnv.PGPASSWORD).to.equal(expectedPassword);
    }
  });

  it("prefers FIREBASE_DATACONNECT_POSTGRESQL_STRING over postgresListen and keeps credentials out of argv and all logs", async () => {
    startStub.restore();
    sandbox.stub(fs, "existsSync").returns(true);
    sandbox.stub(fs, "createWriteStream").returns(new PassThrough() as unknown as fs.WriteStream);
    const fakeChild = new EventEmitter() as childProcess.ChildProcess;
    fakeChild.stdout = new PassThrough();
    fakeChild.stderr = new PassThrough();
    const spawnStub = sandbox.stub(childProcess, "spawn").returns(fakeChild);
    sandbox.stub(process, "env").value({ ...process.env, PGPASSWORD: "ambient-old-password" });
    const logStub = sandbox.stub(EmulatorLogger.prototype, "log");
    const logLabeledStub = sandbox.stub(EmulatorLogger.prototype, "logLabeled");

    connStrStub.returns(
      "postgres://alice:supersecret@127.0.0.1:5433/old?password=querysecret&sslmode=disable",
    );
    const emulator = new DataConnectEmulator(makeArgs());
    await emulator.start();

    expect(createPGServerStub).to.not.have.been.called;
    expect(spawnStub).to.have.been.calledOnce;
    const spawnArgs = spawnStub.firstCall.args[1];
    const spawnOpts = spawnStub.firstCall.args[2];
    expect(spawnArgs).to.include(
      "--local_connection_string=postgres://alice@127.0.0.1:5433/appdb?sslmode=disable",
    );
    expect(spawnOpts.env?.PGPASSWORD).to.equal("supersecret");
    for (const arg of spawnArgs) {
      expect(arg).to.not.include("supersecret");
      expect(arg).to.not.include("querysecret");
    }

    const debugMessages = logStub.getCalls().map((c) => String(c.args[1]));
    const labeledMessages = logLabeledStub.getCalls().map((c) => String(c.args[2]));
    expect(labeledMessages.some((m) => m.includes("REDACTED"))).to.be.true;
    expect(debugMessages.some((m) => m.includes("Starting") && m.includes("command"))).to.be.true;
    for (const msg of [...debugMessages, ...labeledMessages]) {
      expect(msg).to.not.include("supersecret");
      expect(msg).to.not.include("querysecret");
    }
  });

  it("preserves ambient PGPASSWORD when FIREBASE_DATACONNECT_POSTGRESQL_STRING has no password", async () => {
    sandbox.stub(process, "env").value({ ...process.env, PGPASSWORD: "ambient-password" });
    connStrStub.returns("postgres://alice@127.0.0.1:5433/old?sslmode=disable");
    const emulator = new DataConnectEmulator(makeArgs({ postgresListen: undefined }));
    await emulator.start();

    const startArgs = startStub.firstCall.args[1] as Record<string, unknown>;
    const startEnv = startStub.firstCall.args[2] as NodeJS.ProcessEnv;
    expect(startArgs.local_connection_string).to.equal(
      "postgres://alice@127.0.0.1:5433/appdb?sslmode=disable",
    );
    expect(startEnv.PGPASSWORD).to.equal("ambient-password");
  });

  it("defaults database name to postgres when omitted in dataconnect.yaml", async () => {
    loadStub.resolves({
      serviceName: "projects/demo-test/locations/us-central1/services/my-service",
      sourceDirectory: "/workspace/dataconnect",
      schemas: [],
      connectorInfo: [],
      dataConnectYaml: {
        serviceId: "my-service",
        location: "us-central1",
        connectorDirs: [],
        schema: { source: "./schema", datasource: { postgresql: {} } },
      },
    });
    const emulator = new DataConnectEmulator(makeArgs());
    await emulator.start();

    const startArgs = startStub.firstCall.args[1] as Record<string, unknown>;
    expect(startArgs.local_connection_string).to.equal(
      "postgres://127.0.0.1:5432/postgres?sslmode=disable",
    );
  });

  it("throws FirebaseError without echoing raw connection string in errors or logs when FIREBASE_DATACONNECT_POSTGRESQL_STRING is invalid", async () => {
    const logStub = sandbox.stub(EmulatorLogger.prototype, "logLabeled");
    connStrStub.returns("not-a-valid-url?password=supersecret");
    const emulator = new DataConnectEmulator(makeArgs({ postgresListen: undefined }));
    let caught: unknown;
    try {
      await emulator.start();
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).to.be.instanceOf(FirebaseError);
    expect((caught as FirebaseError).message).to.match(
      /Invalid FIREBASE_DATACONNECT_POSTGRESQL_STRING/,
    );
    expect((caught as FirebaseError).message).to.not.include("supersecret");
    for (const call of logStub.getCalls()) {
      expect(String(call.args[2])).to.not.include("supersecret");
    }
    expect(startStub).to.not.have.been.called;
  });

  it("throws FirebaseError without leaking password when URL password has malformed percent-encoding", async () => {
    const logStub = sandbox.stub(EmulatorLogger.prototype, "logLabeled");
    connStrStub.returns("postgres://alice:bad%ZZsecret@127.0.0.1:5433/old");
    const emulator = new DataConnectEmulator(makeArgs({ postgresListen: undefined }));
    let caught: unknown;
    try {
      await emulator.start();
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).to.be.instanceOf(FirebaseError);
    expect((caught as FirebaseError).message).to.match(
      /Invalid FIREBASE_DATACONNECT_POSTGRESQL_STRING/,
    );
    expect((caught as FirebaseError).message).to.not.include("bad%ZZsecret");
    for (const call of logStub.getCalls()) {
      expect(String(call.args[2])).to.not.include("bad%ZZsecret");
    }
    expect(startStub).to.not.have.been.called;
  });

  it("throws Invalid Postgres connection string when constructed local URL is invalid", async () => {
    const emulator = new DataConnectEmulator(
      makeArgs({ postgresListen: [{ address: "invalid host", port: 5432, family: "IPv4" }] }),
    );
    let caught: unknown;
    try {
      await emulator.start();
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).to.be.instanceOf(FirebaseError);
    expect((caught as FirebaseError).message).to.match(/Invalid Postgres connection string/);
    expect((caught as FirebaseError).message).to.not.include(
      "FIREBASE_DATACONNECT_POSTGRESQL_STRING",
    );
    expect(startStub).to.not.have.been.called;
  });

  it("omits local_connection_string and skips PGlite when autoconnectToPostgres is false", async () => {
    const emulator = new DataConnectEmulator(
      makeArgs({ autoconnectToPostgres: false, postgresListen: undefined }),
    );
    await emulator.start();

    expect(loadStub).to.not.have.been.called;
    expect(createPGServerStub).to.not.have.been.called;
    const startArgs = startStub.firstCall.args[1] as Record<string, unknown>;
    expect(startArgs.local_connection_string).to.be.undefined;

    getInfoStub.resolves({
      version: "",
      services: [{ serviceId: "my-service", connectionString: "" }],
    });
    await emulator.connect();
  });

  it("throws when autoconnectToPostgres is true with neither env var nor postgresListen", async () => {
    const emulator = new DataConnectEmulator(makeArgs({ postgresListen: undefined }));
    await expect(emulator.start()).to.be.rejectedWith(
      FirebaseError,
      /No Postgres connection found.*emulators\.dataconnect\.postgresPort.*FIREBASE_DATACONNECT_POSTGRESQL_STRING/,
    );
    expect(startStub).to.not.have.been.called;
  });

  it("rejects in connect() when getInfo() returns undefined", async () => {
    const logStub = sandbox.stub(EmulatorLogger.prototype, "logLabeled");
    getInfoStub.resolves(undefined);
    const emulator = new DataConnectEmulator(makeArgs());
    await emulator.start();
    await expect(emulator.connect()).to.be.rejectedWith(
      FirebaseError,
      /Could not connect to SQL Connect emulator/,
    );
    expect(logStub).to.have.been.calledWith(
      "ERROR",
      "dataconnect",
      sinon.match(/Could not connect to SQL Connect emulator/),
    );
  });

  it("succeeds in connect() when autoconnectToPostgres is true and connectionString is omitted", async () => {
    getInfoStub.resolves({
      version: "",
      services: [{ serviceId: "my-service" }],
    });
    const emulator = new DataConnectEmulator(makeArgs());
    await emulator.start();
    await emulator.connect();
  });

  it("omits getInfo().timeout so waitForPortUsed uses the default 60s startup timeout", () => {
    const emulator = new DataConnectEmulator(makeArgs());
    expect(emulator.getInfo().timeout).to.be.undefined;
  });

  describe("clearData", () => {
    let connectStub: sinon.SinonStub;
    let queryStub: sinon.SinonStub;
    let endStub: sinon.SinonStub;
    let emulator: DataConnectEmulator;

    beforeEach(() => {
      connectStub = sandbox.stub(pg.Client.prototype, "connect").resolves();
      queryStub = sandbox.stub(pg.Client.prototype, "query").resolves();
      endStub = sandbox.stub(pg.Client.prototype, "end").resolves();
      stubDatabaseName("fdcdb");
      connStrStub.returns(CONN_STRING);
      emulator = new DataConnectEmulator(makeArgs({ postgresListen: undefined }));
    });

    it("should connect to the external Postgres instance before truncating tables", async () => {
      await emulator.start();

      await emulator.clearData();

      expect(connectStub.calledOnce).to.be.true;
      expect(queryStub.calledOnceWithExactly(TRUNCATE_TABLES_SQL)).to.be.true;
      expect(connectStub.calledBefore(queryStub)).to.be.true;
      expect(endStub.calledAfter(queryStub)).to.be.true;
    });

    it("should truncate the database that the emulator was configured with", async () => {
      await emulator.start();

      await emulator.clearData();

      const client = connectStub.firstCall.thisValue as pg.Client;
      expect(client.host).to.equal("localhost");
      expect(client.port).to.equal(5432);
      expect(client.database).to.equal("fdcdb");
    });

    it("should forward extracted password to pg.Client when clearing an external Postgres instance", async () => {
      connStrStub.returns("postgres://alice:p%40ss%2B1@localhost:5433/wrongdb?sslmode=disable");
      await emulator.start();

      await emulator.clearData();

      const client = connectStub.firstCall.thisValue as pg.Client;
      expect(client.host).to.equal("localhost");
      expect(client.port).to.equal(5433);
      expect(client.database).to.equal("fdcdb");
      expect(client.user).to.equal("alice");
      expect(client.password).to.equal("p@ss+1");
    });

    it("should handle errors emitted by the Postgres client", async () => {
      await emulator.start();

      await emulator.clearData();

      const client = connectStub.firstCall.thisValue as pg.Client;
      expect(() =>
        client.emit("error", new Error("terminating connection due to administrator command")),
      ).not.to.throw();
    });

    it("should close the connection when truncating tables fails", async () => {
      await emulator.start();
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

      const exportStub = sandbox.stub(PostgresServer.prototype, "exportData").resolves();
      const emulator = new DataConnectEmulator(
        makeArgs({ config: new Config({}, { projectDir }) }),
      );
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
