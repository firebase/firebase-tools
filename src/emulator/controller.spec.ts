import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { Emulators } from "./types";
import { EmulatorRegistry } from "./registry";
import { expect } from "chai";
import { FakeEmulator } from "./testing/fakeEmulator";
import {
  exportEmulatorData,
  findExportMetadata,
  getListenConfig,
  shouldStart,
  startAll,
} from "./controller";
import { Options } from "../options";
import { FirebaseError } from "../error";
import * as commandUtils from "./commandUtils";
import { HubExport } from "./hubExport";
import { EmulatorHubClient } from "./hubClient";

function createMockOptions(
  only: string | undefined,
  configValues: { [key: string]: any },
): Options {
  const config = {
    get: (key: string) => configValues[key],
    has: (key: string) => !!configValues[key],
    src: {
      emulators: configValues,
      functions: configValues.functions,
    },
  };
  return {
    only,
    config,
    project: "test-project",
  } as any;
}

describe("EmulatorController", () => {
  afterEach(async () => {
    sinon.restore();
    await EmulatorRegistry.stopAll();
  });

  it("should start and stop an emulator", async () => {
    const name = Emulators.FUNCTIONS;

    expect(EmulatorRegistry.isRunning(name)).to.be.false;

    const fake = await FakeEmulator.create(name);
    await EmulatorRegistry.start(fake);

    expect(EmulatorRegistry.isRunning(name)).to.be.true;
    expect(EmulatorRegistry.getInfo(name)!.port).to.eql(fake.getInfo().port);
  });

  describe("shouldStart", () => {
    it("should start the hub if a project is specified", () => {
      const options = { project: "test-project" } as Options;
      expect(shouldStart(options, Emulators.HUB)).to.be.true;
    });

    it("should start the hub even if no project is specified", () => {
      const options = {} as Options;
      expect(shouldStart(options, Emulators.HUB)).to.be.true;
    });

    it("should start the UI if options.ui is true", () => {
      const options = createMockOptions(undefined, {});
      options.ui = true;
      expect(shouldStart(options, Emulators.UI)).to.be.true;
    });

    it("should start the UI if a project is specified and a UI-supported emulator is running", () => {
      const options = createMockOptions("firestore", { firestore: {} });
      expect(shouldStart(options, Emulators.UI)).to.be.true;
    });

    it("should start the UI even if no project is specified", () => {
      const options = createMockOptions("firestore", { firestore: {} });
      delete options.project;
      expect(shouldStart(options, Emulators.UI)).to.be.true;
    });

    it("should not start the UI if no UI-supported emulator is running", () => {
      const options = createMockOptions(undefined, {});
      expect(shouldStart(options, Emulators.UI)).to.be.false;
    });

    it("should start an emulator if it's in the only string", () => {
      const options = createMockOptions("functions,hosting", {
        functions: { source: "functions" },
        hosting: {},
      });
      expect(shouldStart(options, Emulators.FUNCTIONS)).to.be.true;
    });

    it("should not start an emulator if it's not in the only string", () => {
      const options = createMockOptions("functions", {
        functions: { source: "functions" },
        hosting: {},
      });
      expect(shouldStart(options, Emulators.HOSTING)).to.be.false;
    });

    it("should not start an emulator if it's in the only string but has no config", () => {
      const options = createMockOptions("hosting,functions", {
        hosting: {},
      });
      expect(shouldStart(options, Emulators.FUNCTIONS)).to.be.false;
    });

    it("should not start functions emulator if source directory is not configured", () => {
      const options = createMockOptions("functions", {
        functions: {}, // Config is present, but no source
      });
      expect(shouldStart(options, Emulators.FUNCTIONS)).to.be.false;
    });
  });

  describe("startAll Java version check", () => {
    it("should error if Java major version is below 25", async () => {
      sinon.stub(commandUtils, "checkJavaMajorVersion").resolves(21);
      const options = createMockOptions("firestore", { firestore: {} });
      await expect(startAll(options)).to.be.rejectedWith(commandUtils.JAVA_DEPRECATION_WARNING);
    });

    it("should allow starting when Java major version is 25 or above", async () => {
      sinon.stub(commandUtils, "checkJavaMajorVersion").resolves(25);
      const options = createMockOptions("firestore,doesnotexist", { firestore: {} });
      await expect(startAll(options)).to.be.rejectedWith(/doesnotexist is not a valid emulator/);
    });
  });

  describe("startAll functions config validation", () => {
    it("should reject with the functions error when deprecated functions config fields are used", async () => {
      const options = createMockOptions(undefined, {
        functions: { source: "functions", remoteSource: { repository: "repo", ref: "main" } },
      });
      await expect(startAll(options)).to.be.rejectedWith(
        FirebaseError,
        /'remoteSource' is not supported in firebase\.json functions configuration/,
      );
    });

    it("should reject with the functions error even when extensions are also configured", async () => {
      const options = createMockOptions("functions,extensions", {
        functions: { source: "functions", prefix: "my-prefix" },
        extensions: { "my-ext": "firebase/firestore-bigquery-export@0.1.0" },
      });
      await expect(startAll(options)).to.be.rejectedWith(
        FirebaseError,
        /'prefix' is not supported in firebase\.json functions configuration/,
      );
    });
  });

  describe("getListenConfig", () => {
    it("should use the port set in the App Hosting start command", () => {
      const options = createMockOptions("apphosting", {
        apphosting: { startCommand: "ng serve --port 4000" },
      });
      expect(getListenConfig(options, Emulators.APPHOSTING)).to.deep.include({
        port: 4000,
        portFixed: true,
      });
    });

    it("should reject a start command port that differs from the configured App Hosting port", () => {
      const options = createMockOptions("apphosting", {
        apphosting: { port: 5004, startCommand: "ng serve --port 4000" },
      });
      expect(() => getListenConfig(options, Emulators.APPHOSTING)).to.throw(
        FirebaseError,
        /The start command sets port 4000, but `firebase.json#emulators.apphosting.port` is 5004/,
      );
    });

    it("should pick the App Hosting port if the start command uses $PORT", () => {
      const options = createMockOptions("apphosting", {
        apphosting: { startCommand: "npm run dev -- --port $PORT" },
      });
      expect(getListenConfig(options, Emulators.APPHOSTING)).to.deep.include({
        port: 5002,
        portFixed: false,
      });
    });
  });

  describe("findExportMetadata", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "controller-export-test-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("throws a FirebaseError when firebase-export-metadata.json is empty", () => {
      const metadataPath = path.join(tmpDir, HubExport.METADATA_FILE_NAME);
      fs.writeFileSync(metadataPath, "");

      expect(() => findExportMetadata(tmpDir)).to.throw(
        FirebaseError,
        `Export metadata file ${metadataPath} is empty`,
      );
    });

    it("throws a FirebaseError when firebase-export-metadata.json contains invalid JSON", () => {
      const metadataPath = path.join(tmpDir, HubExport.METADATA_FILE_NAME);
      fs.writeFileSync(metadataPath, "{not valid json");

      expect(() => findExportMetadata(tmpDir)).to.throw(
        FirebaseError,
        `Unable to parse export metadata file ${metadataPath}`,
      );
    });

    it("returns parsed metadata when firebase-export-metadata.json is valid", () => {
      const expected = { version: "16.0.0" };
      fs.writeFileSync(path.join(tmpDir, HubExport.METADATA_FILE_NAME), JSON.stringify(expected));

      expect(findExportMetadata(tmpDir)).to.deep.equal(expected);
    });

    it("returns undefined for an empty directory", () => {
      expect(findExportMetadata(tmpDir)).to.be.undefined;
    });
  });

  describe("exportEmulatorData", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "controller-export-data-test-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("overwrites a directory containing an empty firebase-export-metadata.json when force is set", async () => {
      fs.writeFileSync(path.join(tmpDir, HubExport.METADATA_FILE_NAME), "");
      sinon.stub(EmulatorHubClient.prototype, "foundHub").returns(true);
      sinon.stub(EmulatorHubClient.prototype, "getStatus").resolves("http://localhost:4400");
      const postExportStub = sinon.stub(EmulatorHubClient.prototype, "postExport").resolves();

      const options = {
        ...createMockOptions("firestore", { firestore: {} }),
        force: true,
      };
      await exportEmulatorData(tmpDir, options, "cli");

      expect(postExportStub.calledOnce).to.be.true;
    });
  });
}).timeout(2000);
