import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";

import { command } from "./crashlytics-symbols-upload";
import * as buildToolsJarHelper from "../crashlytics/buildToolsJarHelper";
import { FirebaseError } from "../error";
import * as utils from "../utils";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("crashlytics:symbols:upload", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const jarPath = "/fake/crashlytics-buildtools.jar";

  let fetchJarStub: sinon.SinonStub;
  let runCommandStub: sinon.SinonStub;
  let tmpDir: string;

  beforeEach(() => {
    sinon.stub(command, "prepare").resolves();
    fetchJarStub = sinon.stub(buildToolsJarHelper, "fetchBuildtoolsJar").resolves(jarPath);
    runCommandStub = sinon.stub(buildToolsJarHelper, "runBuildtoolsCommand");
    sinon.stub(utils, "logBullet");
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "crashlytics-symbols-upload-test-"));
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function createExecutableBinary(name = "dump_syms"): string {
    const binPath = path.join(tmpDir, name);
    fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return binPath;
  }

  it("should omit -dumpSymsBinary when --breakpad-binary is not provided", async () => {
    await command.runner()(["./debug"], { app: appId });

    expect(fetchJarStub.calledOnce).to.be.true;
    expect(runCommandStub.callCount).to.equal(2);

    const generateArgs = runCommandStub.firstCall.args[1] as string[];
    expect(generateArgs).to.include("-generateNativeSymbols");
    expect(generateArgs).to.include("-unstrippedLibrary");
    expect(generateArgs).to.include("./debug");
    expect(generateArgs).to.not.include("-dumpSymsBinary");

    const uploadArgs = runCommandStub.secondCall.args[1] as string[];
    expect(uploadArgs).to.include("-uploadNativeSymbols");
    expect(uploadArgs).to.not.include("-dumpSymsBinary");
  });

  it("should pass -dumpSymsBinary during generation when --breakpad-binary is provided", async () => {
    const binPath = createExecutableBinary();

    await command.runner()(["./debug1", "./debug2"], {
      app: appId,
      breakpadBinary: binPath,
    });

    expect(fetchJarStub.calledOnce).to.be.true;
    expect(runCommandStub.callCount).to.equal(3);

    const firstGenerateArgs = runCommandStub.getCall(0).args[1] as string[];
    expect(firstGenerateArgs.slice(-4)).to.deep.equal([
      "-unstrippedLibrary",
      "./debug1",
      "-dumpSymsBinary",
      binPath,
    ]);

    const secondGenerateArgs = runCommandStub.getCall(1).args[1] as string[];
    expect(secondGenerateArgs.slice(-4)).to.deep.equal([
      "-unstrippedLibrary",
      "./debug2",
      "-dumpSymsBinary",
      binPath,
    ]);

    const uploadArgs = runCommandStub.getCall(2).args[1] as string[];
    expect(uploadArgs).to.include("-uploadNativeSymbols");
    expect(uploadArgs).to.not.include("-dumpSymsBinary");
  });

  it("should pass -dumpSymsBinary and skip upload when --dry-run is set", async () => {
    const binPath = createExecutableBinary();

    await command.runner()(["./debug"], {
      app: appId,
      breakpadBinary: binPath,
      dryRun: true,
    });

    expect(runCommandStub.callCount).to.equal(1);
    const generateArgs = runCommandStub.firstCall.args[1] as string[];
    expect(generateArgs.slice(-4)).to.deep.equal([
      "-unstrippedLibrary",
      "./debug",
      "-dumpSymsBinary",
      binPath,
    ]);
  });

  it("should reject empty --breakpad-binary before downloading buildtools jar", async () => {
    await expect(
      command.runner()(["./debug"], { app: appId, breakpadBinary: "   " }),
    ).to.be.rejectedWith(FirebaseError, /--breakpad-binary must be a non-empty file path/);
    expect(fetchJarStub.called).to.be.false;
  });

  it("should reject --breakpad-binary when --generator is csym", async () => {
    const binPath = createExecutableBinary();

    await expect(
      command.runner()(["./debug"], {
        app: appId,
        generator: "csym",
        breakpadBinary: binPath,
      }),
    ).to.be.rejectedWith(FirebaseError, /only be used with "--generator breakpad"/);
    expect(fetchJarStub.called).to.be.false;
  });

  it("should reject --breakpad-binary when the path does not exist", async () => {
    const missingPath = path.join(tmpDir, "nonexistent_dump_syms");

    await expect(
      command.runner()(["./debug"], { app: appId, breakpadBinary: missingPath }),
    ).to.be.rejectedWith(FirebaseError, /Breakpad binary not found/);
    expect(fetchJarStub.called).to.be.false;
  });

  it("should reject --breakpad-binary when the path is a directory", async () => {
    await expect(
      command.runner()(["./debug"], { app: appId, breakpadBinary: tmpDir }),
    ).to.be.rejectedWith(FirebaseError, /must point to a file/);
    expect(fetchJarStub.called).to.be.false;
  });

  if (process.platform !== "win32") {
    it("should preserve trailing whitespace in --breakpad-binary path", async () => {
      const binPath = createExecutableBinary("dump_syms ");

      await command.runner()(["./debug"], {
        app: appId,
        breakpadBinary: binPath,
        dryRun: true,
      });

      expect(runCommandStub.callCount).to.equal(1);
      const generateArgs = runCommandStub.firstCall.args[1] as string[];
      expect(generateArgs.slice(-2)).to.deep.equal(["-dumpSymsBinary", binPath]);
    });

    it("should report non-ENOENT stat errors with cause and original error", async () => {
      const loopPath = path.join(tmpDir, "dump_syms_loop");
      fs.symlinkSync(loopPath, loopPath);

      let caught: unknown;
      try {
        await command.runner()(["./debug"], { app: appId, breakpadBinary: loopPath });
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).to.be.instanceOf(FirebaseError);
      const firebaseErr = caught as FirebaseError;
      expect(firebaseErr.message).to.include(`Could not access Breakpad binary at "${loopPath}"`);
      expect(firebaseErr.message).to.include("ELOOP");
      expect(firebaseErr.message).to.not.match(/not found/i);
      expect(firebaseErr.exit).to.equal(1);
      expect((firebaseErr.original as NodeJS.ErrnoException)?.code).to.equal("ELOOP");
      expect(fetchJarStub.called).to.be.false;
    });

    it("should reject --breakpad-binary when the file is not executable", async () => {
      const nonExecPath = path.join(tmpDir, "dump_syms_noexec");
      fs.writeFileSync(nonExecPath, "not executable", { mode: 0o644 });

      await expect(
        command.runner()(["./debug"], { app: appId, breakpadBinary: nonExecPath }),
      ).to.be.rejectedWith(FirebaseError, /is not executable/);
      expect(fetchJarStub.called).to.be.false;
    });
  }
});
