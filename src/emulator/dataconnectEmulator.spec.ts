import { expect } from "chai";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";

import * as api from "../api";
import { Config } from "../config";
import * as dataconnectLoad from "../dataconnect/load";
import { ServiceInfo } from "../dataconnect/types";
import { FirebaseError } from "../error";
import { DataConnectEmulator, DataConnectEmulatorArgs } from "./dataconnectEmulator";
import { PostgresServer } from "./dataconnect/pgliteServer";
import * as downloadableEmulators from "./downloadableEmulators";
import { HubExport } from "./hubExport";
import { EmulatorRegistry } from "./registry";
import { Emulators } from "./types";

describe("DataConnectEmulator", () => {
  let sandbox: sinon.SinonSandbox;
  let originalCwd: string;
  let tmpRoot: string;
  let projectDir: string;
  let subDir: string;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    originalCwd = process.cwd();
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dc-emulator-test-")));
    projectDir = path.join(tmpRoot, "project");
    subDir = path.join(projectDir, "functions");
    fs.mkdirSync(subDir, { recursive: true });
  });

  afterEach(() => {
    process.chdir(originalCwd);
    sandbox.restore();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function createArgs(overrides: Partial<DataConnectEmulatorArgs> = {}): DataConnectEmulatorArgs {
    const config = new Config({}, { projectDir });
    return {
      projectId: "test-project",
      listen: [{ address: "127.0.0.1", port: 9399, family: "IPv4" }],
      configDir: "dataconnect",
      config,
      autoconnectToPostgres: true,
      postgresListen: [{ address: "127.0.0.1", port: 5432, family: "IPv4" }],
      enable_output_schema_extensions: false,
      enable_output_generated_sdk: false,
      ...overrides,
    };
  }

  function stubEmbeddedPostgresStartup(): sinon.SinonStub<[string], Promise<void>> {
    sandbox.stub(DataConnectEmulator, "build").resolves({ metadata: {}, errors: [] });
    sandbox.stub(downloadableEmulators, "start").resolves();
    const fakeServiceInfo: ServiceInfo = {
      serviceName: "projects/test-project/locations/us-central1/services/my-service",
      sourceDirectory: path.join(projectDir, "dataconnect"),
      schemas: [],
      connectorInfo: [],
      dataConnectYaml: {
        serviceId: "my-service",
        location: "us-central1",
        schema: {
          source: "./schema",
          datasource: {
            postgresql: {
              database: "postgres",
              cloudSql: { instanceId: "my-instance" },
            },
          },
        },
        connectorDirs: [],
      },
    };
    sandbox.stub(dataconnectLoad, "load").resolves(fakeServiceInfo);
    sandbox.stub(api, "dataConnectLocalConnString").returns("");

    const fakeServer = new EventEmitter() as net.Server;
    fakeServer.address = () => ({ address: "127.0.0.1", family: "IPv4", port: 5432 });
    sandbox.stub(PostgresServer.prototype, "createPGServer").resolves(fakeServer);
    sandbox.stub(DataConnectEmulator.prototype, "connectToPostgres").resolves(true);

    return sandbox.stub(PostgresServer.prototype, "exportData").callsFake((targetPath: string) => {
      fs.writeFileSync(targetPath, "fake-postgres-dump");
      return Promise.resolve();
    });
  }

  describe("exportData", () => {
    it("resolves a relative exportPath against cwd rather than config.projectDir", async () => {
      const exportStub = stubEmbeddedPostgresStartup();
      const emulator = new DataConnectEmulator(createArgs());
      await emulator.start();

      process.chdir(subDir);
      const relExportDir = path.join("relative-export", "dataconnect_export");
      fs.mkdirSync(relExportDir, { recursive: true });

      await emulator.exportData(relExportDir);

      const expectedFile = path.join(subDir, relExportDir, "postgres.tar.gz");
      expect(exportStub).to.have.been.calledOnceWithExactly(expectedFile);
      expect(fs.existsSync(expectedFile)).to.be.true;
    });

    it("allows exporting to a relative path outside config.projectDir", async () => {
      const exportStub = stubEmbeddedPostgresStartup();
      const emulator = new DataConnectEmulator(createArgs());
      await emulator.start();

      process.chdir(projectDir);
      const outsideRelDir = path.join("..", "outside-export", "dataconnect_export");
      fs.mkdirSync(outsideRelDir, { recursive: true });

      await emulator.exportData(outsideRelDir);

      const expectedFile = path.join(
        tmpRoot,
        "outside-export",
        "dataconnect_export",
        "postgres.tar.gz",
      );
      expect(exportStub).to.have.been.calledOnceWithExactly(expectedFile);
      expect(fs.existsSync(expectedFile)).to.be.true;
    });

    it("supports an absolute exportPath", async () => {
      const exportStub = stubEmbeddedPostgresStartup();
      const emulator = new DataConnectEmulator(createArgs());
      await emulator.start();

      const absExportDir = path.join(tmpRoot, "abs-export", "dataconnect_export");
      fs.mkdirSync(absExportDir, { recursive: true });

      await emulator.exportData(absExportDir);

      const expectedFile = path.join(absExportDir, "postgres.tar.gz");
      expect(exportStub).to.have.been.calledOnceWithExactly(expectedFile);
      expect(fs.existsSync(expectedFile)).to.be.true;
    });

    it("throws FirebaseError when connected to an external Postgres instance", async () => {
      const emulator = new DataConnectEmulator(createArgs({ autoconnectToPostgres: false }));

      await expect(emulator.exportData(subDir)).to.be.rejectedWith(
        FirebaseError,
        "Export is not supported",
      );
    });

    it("exports via HubExport when invoked from a subdirectory of projectDir", async () => {
      stubEmbeddedPostgresStartup();
      const emulator = new DataConnectEmulator(createArgs());
      await emulator.start();

      sandbox
        .stub(EmulatorRegistry, "isRunning")
        .callsFake((name: Emulators) => name === Emulators.DATACONNECT);
      sandbox
        .stub(EmulatorRegistry, "get")
        .callsFake((name: Emulators) => (name === Emulators.DATACONNECT ? emulator : undefined));

      process.chdir(subDir);
      const finalExportDir = path.join(subDir, "emulator-data");
      const hubExport = new HubExport("test-project", {
        path: finalExportDir,
        initiatedBy: "test",
        targets: [Emulators.DATACONNECT],
      });

      await hubExport.exportAll();

      expect(fs.existsSync(path.join(finalExportDir, HubExport.METADATA_FILE_NAME))).to.be.true;
      expect(fs.existsSync(path.join(finalExportDir, "dataconnect_export", "postgres.tar.gz"))).to
        .be.true;
    });
  });
});
