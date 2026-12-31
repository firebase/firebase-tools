import { expect } from "chai";
import * as childProcess from "child_process";
import { EventEmitter } from "events";
import * as path from "path";
import { PassThrough } from "stream";
import * as sinon from "sinon";
import * as fs from "fs-extra";

import * as downloadableEmulators from "./downloadableEmulators";
import * as commandUtils from "./commandUtils";
import { EmulatorLogger } from "./emulatorLogger";
import { Emulators } from "./types";
import * as emulatorUpdateDetails from "./downloadableEmulatorInfo.json";
import * as utils from "../utils";

type DownloadableEmulator = Emulators.FIRESTORE | Emulators.DATABASE | Emulators.PUBSUB;

function checkDownloadPath(name: DownloadableEmulator): void {
  const emulator = downloadableEmulators.getDownloadDetails(name);
  expect(path.basename(emulator.opts.remoteUrl)).to.eq(path.basename(emulator.downloadPath));
}

describe("downloadDetails", () => {
  let sandbox: sinon.SinonSandbox;
  let chmodStub: sinon.SinonStub;
  beforeEach(() => {
    chmodStub = sinon.stub(fs, "chmodSync").returns();
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    chmodStub.restore();
    sandbox.restore();
  });
  it("should match the basename of remoteUrl", () => {
    checkDownloadPath(Emulators.FIRESTORE);
    checkDownloadPath(Emulators.DATABASE);
    checkDownloadPath(Emulators.PUBSUB);
  });

  it("should apply environment varable overrides", () => {
    sandbox.stub(process, "env").value({
      ...process.env,
      FIRESTORE_EMULATOR_BINARY_PATH: "my/fake/firestore",
      DATABASE_EMULATOR_BINARY_PATH: "my/fake/database",
      PUBSUB_EMULATOR_BINARY_PATH: "my/fake/pubsub",
      DATACONNECT_EMULATOR_BINARY_PATH: "my/fake/dataconnect",
    });

    expect(downloadableEmulators.getDownloadDetails(Emulators.FIRESTORE).binaryPath).to.equal(
      "my/fake/firestore",
    );
    expect(downloadableEmulators.getDownloadDetails(Emulators.DATABASE).binaryPath).to.equal(
      "my/fake/database",
    );
    expect(downloadableEmulators.getDownloadDetails(Emulators.PUBSUB).binaryPath).to.equal(
      "my/fake/pubsub",
    );
    expect(downloadableEmulators.getDownloadDetails(Emulators.DATACONNECT).binaryPath).to.equal(
      "my/fake/dataconnect",
    );
    expect(chmodStub.callCount).to.equal(4);
  });

  it("should select the right binary for the host environment", () => {
    let downloadDetails;
    sandbox.stub(process, "platform").value("linux");
    downloadDetails = downloadableEmulators.getDownloadDetails(Emulators.DATACONNECT);
    expect(downloadDetails.opts.remoteUrl).to.equal(
      emulatorUpdateDetails.dataconnect.linux.remoteUrl,
    );

    sandbox.stub(process, "platform").value("win32");
    downloadDetails = downloadableEmulators.getDownloadDetails(Emulators.DATACONNECT);
    expect(downloadDetails.opts.remoteUrl).to.equal(
      emulatorUpdateDetails.dataconnect.win32.remoteUrl,
    );

    sandbox.stub(process, "platform").value("darwin");
    sandbox.stub(process, "arch").value("x64");
    downloadDetails = downloadableEmulators.getDownloadDetails(Emulators.DATACONNECT);
    expect(downloadDetails.opts.remoteUrl).to.equal(
      emulatorUpdateDetails.dataconnect.darwin.remoteUrl,
    );

    sandbox.stub(process, "arch").value("arm64");
    downloadDetails = downloadableEmulators.getDownloadDetails(Emulators.DATACONNECT);
    expect(downloadDetails.opts.remoteUrl).to.equal(
      emulatorUpdateDetails.dataconnect.darwin_arm64.remoteUrl,
    );
  });

  it("should override emulator version when PUBSUB_EMULATOR_VERSION is set", () => {
    const fakeVersion = "1.2.3";
    sandbox.stub(process, "env").value({
      ...process.env,
      PUBSUB_EMULATOR_VERSION: fakeVersion,
    });

    const pubsubEmulatorDetails = downloadableEmulators.getDownloadDetails(Emulators.PUBSUB);
    expect(pubsubEmulatorDetails.version).to.equal(fakeVersion);
    expect(pubsubEmulatorDetails.downloadPath).to.contain(fakeVersion);
    expect(pubsubEmulatorDetails.opts.remoteUrl).to.contain(fakeVersion);
    expect(pubsubEmulatorDetails.opts.skipChecksumAndSize).to.be.true;

    expect(downloadableEmulators.emulatorVersionOverride(Emulators.FIRESTORE)).to.be.undefined;
    expect(downloadableEmulators.emulatorVersionOverride(Emulators.DATABASE)).to.be.undefined;
    expect(downloadableEmulators.emulatorVersionOverride(Emulators.PUBSUB)).to.equal(fakeVersion);
  });

  describe("_getCommand", () => {
    it("should run the Pub/Sub fat jar directly with shell: false on Windows and forward JVM env opts", () => {
      sandbox.stub(utils, "IS_WINDOWS").value(true);
      const envCopy: Record<string, string | undefined> = {
        ...process.env,
        JAVA_OPTS: "-Xmx512m",
        CLOUD_PUBSUB_EMULATOR_OPTS: "-Dfoo=bar",
      };
      delete envCopy.PUBSUB_EMULATOR_BINARY_PATH;
      sandbox.stub(process, "env").value(envCopy);

      const details = downloadableEmulators.getDownloadDetails(Emulators.PUBSUB);
      const expectedJarSuffix = path.join(
        "pubsub-emulator",
        "lib",
        `cloud-pubsub-emulator-${details.version}-all.jar`,
      );

      const cmd = downloadableEmulators._getCommand(Emulators.PUBSUB, {
        host: "127.0.0.1",
        port: 8085,
      });

      expect(cmd.shell).to.be.false;
      expect(cmd.binary).to.equal(commandUtils.getJavaBinary());
      expect(cmd.args.slice(0, 6)).to.deep.equal([
        "-XX:+IgnoreUnrecognizedVMOptions",
        "-XX:UseAVX=2",
        "-Duser.language=en",
        "-Xmx512m",
        "-Dfoo=bar",
        "-jar",
      ]);
      expect(cmd.args[6].endsWith(expectedJarSuffix)).to.be.true;
      expect(cmd.args).to.include("--port=8085");
      expect(cmd.args).to.include("--host=127.0.0.1");
    });

    it("should prepend defensive JVM options for database, firestore, and storage emulators", () => {
      sandbox.stub(utils, "isRunningInWSL").returns(false);
      for (const emulator of [
        Emulators.DATABASE,
        Emulators.FIRESTORE,
        Emulators.STORAGE,
      ] as const) {
        const cmd = downloadableEmulators._getCommand(emulator, {});
        expect(cmd.args.slice(0, 2)).to.deep.equal([
          "-XX:+IgnoreUnrecognizedVMOptions",
          "-XX:UseAVX=2",
        ]);
        expect(cmd.args).to.include("-jar");
      }
    });

    it("should respect PUBSUB_EMULATOR_BINARY_PATH and keep shell: true on Windows", () => {
      sandbox.stub(utils, "IS_WINDOWS").value(true);
      sandbox.stub(process, "env").value({
        ...process.env,
        PUBSUB_EMULATOR_BINARY_PATH: "my/custom/pubsub.bat",
      });

      const cmd = downloadableEmulators._getCommand(Emulators.PUBSUB, {});

      expect(cmd.shell).to.be.true;
      expect(cmd.binary).to.equal("my/custom/pubsub.bat");
    });

    it("should use bin/cloud-pubsub-emulator and shell: true on POSIX", () => {
      sandbox.stub(utils, "IS_WINDOWS").value(false);
      const envCopy: Record<string, string | undefined> = { ...process.env };
      delete envCopy.PUBSUB_EMULATOR_BINARY_PATH;
      sandbox.stub(process, "env").value(envCopy);

      const cmd = downloadableEmulators._getCommand(Emulators.PUBSUB, {});

      expect(cmd.shell).to.be.true;
      expect(cmd.binary).to.contain("cloud-pubsub-emulator");
    });

    it("should not enforce the Java 21 gate on Pub/Sub via requiresJava", () => {
      expect(downloadableEmulators.requiresJava(Emulators.PUBSUB)).to.be.false;
    });

    it("should pass --eventarc_emulator to the Data Connect emulator when specified", () => {
      const cmd = downloadableEmulators._getCommand(Emulators.DATACONNECT, {
        listen: "127.0.0.1:9399",
        config_dir: "/my/dataconnect",
        eventarc_emulator: "127.0.0.1:9299",
      });

      expect(cmd.args).to.include("--listen=127.0.0.1:9399");
      expect(cmd.args).to.include("--config_dir=/my/dataconnect");
      expect(cmd.args).to.include("--eventarc_emulator=127.0.0.1:9299");
    });

    it("should omit --eventarc_emulator from the Data Connect emulator when undefined", () => {
      const cmd = downloadableEmulators._getCommand(Emulators.DATACONNECT, {
        listen: "127.0.0.1:9399",
        eventarc_emulator: undefined,
      });

      expect(cmd.args.some((arg) => arg.startsWith("--eventarc_emulator"))).to.be.false;
    });

    it("should forward --local_connection_string for the Data Connect emulator when provided", () => {
      const connStr = "postgres://127.0.0.1:5432/mydb?sslmode=disable";
      const cmd = downloadableEmulators._getCommand(Emulators.DATACONNECT, {
        listen: "127.0.0.1:9399",
        config_dir: "/workspace/dataconnect",
        local_connection_string: connStr,
      });

      expect(cmd.args).to.include(`--local_connection_string=${connStr}`);
    });

    it("should omit --local_connection_string for the Data Connect emulator when undefined", () => {
      const cmd = downloadableEmulators._getCommand(Emulators.DATACONNECT, {
        listen: "127.0.0.1:9399",
        config_dir: "/workspace/dataconnect",
        local_connection_string: undefined,
      });

      expect(cmd.args.some((arg) => arg.startsWith("--local_connection_string="))).to.be.false;
    });
  });

  describe("start", () => {
    afterEach(() => {
      for (const emulator of [
        Emulators.PUBSUB,
        Emulators.FIRESTORE,
        Emulators.DATACONNECT,
      ] as const) {
        const details = downloadableEmulators.get(emulator);
        details.instance = null;
        details.stdout = null;
      }
    });

    function stubSpawn(): sinon.SinonStub {
      sandbox.stub(fs, "existsSync").returns(true);
      sandbox.stub(fs, "createWriteStream").returns(new PassThrough() as unknown as fs.WriteStream);
      const fakeChild = new EventEmitter() as childProcess.ChildProcess;
      fakeChild.stdout = new PassThrough();
      fakeChild.stderr = new PassThrough();
      return sandbox.stub(childProcess, "spawn").returns(fakeChild);
    }

    it("should pass defensive JVM options via CLOUD_PUBSUB_EMULATOR_OPTS when starting Pub/Sub via wrapper script", async () => {
      sandbox.stub(utils, "IS_WINDOWS").value(false);
      const envCopy: Record<string, string | undefined> = { ...process.env };
      delete envCopy.PUBSUB_EMULATOR_BINARY_PATH;
      delete envCopy.CLOUD_PUBSUB_EMULATOR_OPTS;
      sandbox.stub(process, "env").value(envCopy);
      const spawnStub = stubSpawn();

      await downloadableEmulators.start(Emulators.PUBSUB, {});

      const spawnOpts = spawnStub.firstCall.args[2] as childProcess.SpawnOptions;
      expect(spawnOpts.env?.CLOUD_PUBSUB_EMULATOR_OPTS).to.equal(
        "-XX:+IgnoreUnrecognizedVMOptions -XX:UseAVX=2",
      );
    });

    it("should prepend defensive JVM options ahead of existing CLOUD_PUBSUB_EMULATOR_OPTS", async () => {
      sandbox.stub(utils, "IS_WINDOWS").value(false);
      const envCopy: Record<string, string | undefined> = {
        ...process.env,
        CLOUD_PUBSUB_EMULATOR_OPTS: "-Xmx512m",
      };
      delete envCopy.PUBSUB_EMULATOR_BINARY_PATH;
      sandbox.stub(process, "env").value(envCopy);
      const spawnStub = stubSpawn();

      await downloadableEmulators.start(Emulators.PUBSUB, {});

      const spawnOpts = spawnStub.firstCall.args[2] as childProcess.SpawnOptions;
      expect(spawnOpts.env?.CLOUD_PUBSUB_EMULATOR_OPTS).to.equal(
        "-XX:+IgnoreUnrecognizedVMOptions -XX:UseAVX=2 -Xmx512m",
      );
    });

    it("should not set CLOUD_PUBSUB_EMULATOR_OPTS when spawning direct Java emulators", async () => {
      const envCopy: Record<string, string | undefined> = { ...process.env };
      delete envCopy.CLOUD_PUBSUB_EMULATOR_OPTS;
      sandbox.stub(process, "env").value(envCopy);
      const spawnStub = stubSpawn();

      await downloadableEmulators.start(Emulators.FIRESTORE, {});

      const spawnArgs = spawnStub.firstCall.args[1] as string[];
      const spawnOpts = spawnStub.firstCall.args[2] as childProcess.SpawnOptions;
      expect(spawnArgs.slice(0, 2)).to.deep.equal([
        "-XX:+IgnoreUnrecognizedVMOptions",
        "-XX:UseAVX=2",
      ]);
      expect(spawnOpts.env?.CLOUD_PUBSUB_EMULATOR_OPTS).to.be.undefined;
    });

    it("should redact credentials from --local_connection_string in debug startup logs", async () => {
      const logStub = sandbox.stub(EmulatorLogger.prototype, "log");
      stubSpawn();

      await downloadableEmulators.start(Emulators.DATACONNECT, {
        listen: "127.0.0.1:9399",
        config_dir: "/workspace/dataconnect",
        local_connection_string:
          "postgres://alice:supersecret@127.0.0.1:5433/appdb?password=querysecret&sslmode=disable",
      });

      const debugMessages = logStub.getCalls().map((c) => String(c.args[1]));
      const startMsg = debugMessages.find((m) => m.includes("Starting") && m.includes("command"));
      expect(startMsg).to.be.a("string");
      expect(startMsg).to.include("REDACTED");
      for (const msg of debugMessages) {
        expect(msg).to.not.include("supersecret");
        expect(msg).to.not.include("querysecret");
      }
    });

    it("should redact unparseable --local_connection_string values in debug startup logs", async () => {
      const logStub = sandbox.stub(EmulatorLogger.prototype, "log");
      stubSpawn();

      await downloadableEmulators.start(Emulators.DATACONNECT, {
        listen: "127.0.0.1:9399",
        config_dir: "/workspace/dataconnect",
        local_connection_string: "not-a-valid-url?password=supersecret",
      });

      const debugMessages = logStub.getCalls().map((c) => String(c.args[1]));
      const startMsg = debugMessages.find((m) => m.includes("Starting") && m.includes("command"));
      expect(startMsg).to.include("--local_connection_string=REDACTED");
      for (const msg of debugMessages) {
        expect(msg).to.not.include("supersecret");
      }
    });
  });
});
