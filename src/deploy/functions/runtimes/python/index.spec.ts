import { ChildProcess } from "child_process";
import { EventEmitter } from "events";

import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";

import * as python from ".";
import * as pythonUtils from "../../../../functions/python";
import { IS_WINDOWS } from "../../../../utils";

const PROJECT_ID = "test-project";
const SOURCE_DIR = "/some/path/fns";

describe("PythonDelegate", () => {
  describe("getPythonBinary", () => {
    let platformMock: sinon.SinonStub;

    beforeEach(() => {
      platformMock = sinon.stub(process, "platform");
    });

    afterEach(() => {
      platformMock.restore();
    });

    it("returns specific version of the python binary corresponding to the runtime", () => {
      platformMock.value("darwin");
      const requestedRuntime = "python310";
      const delegate = new python.Delegate(PROJECT_ID, SOURCE_DIR, requestedRuntime);

      expect(delegate.getPythonBinary()).to.equal("python3.10");
    });

    it("always returns version-neutral, python.exe on windows", () => {
      platformMock.value("win32");
      const requestedRuntime = "python310";
      const delegate = new python.Delegate(PROJECT_ID, SOURCE_DIR, requestedRuntime);

      expect(delegate.getPythonBinary()).to.equal("python.exe");
    });
  });

  describe("getExpectedPythonVersion", () => {
    it("extracts the major.minor version encoded in the runtime name", () => {
      expect(python.getExpectedPythonVersion("python310")).to.equal("3.10");
      expect(python.getExpectedPythonVersion("python312")).to.equal("3.12");
    });
  });

  describe("getVenvPythonVersion", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "firebase-python-test-"));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("reads the version from pyvenv.cfg", () => {
      fs.mkdirSync(path.join(tmpDir, "venv"));
      fs.writeFileSync(
        path.join(tmpDir, "venv", "pyvenv.cfg"),
        "home = /usr/bin\nversion = 3.10.12\nexecutable = /usr/bin/python3.10\n",
      );

      expect(python.getVenvPythonVersion(tmpDir, "venv")).to.equal("3.10");
    });

    it("reads version_info when version is absent", () => {
      fs.mkdirSync(path.join(tmpDir, "venv"));
      fs.writeFileSync(
        path.join(tmpDir, "venv", "pyvenv.cfg"),
        "home = /usr/bin\nversion_info = 3.12.1.final.0\n",
      );

      expect(python.getVenvPythonVersion(tmpDir, "venv")).to.equal("3.12");
    });

    it("returns undefined when there is no venv", () => {
      expect(python.getVenvPythonVersion(tmpDir, "venv")).to.be.undefined;
    });

    it("returns undefined when pyvenv.cfg has no version line", () => {
      fs.mkdirSync(path.join(tmpDir, "venv"));
      fs.writeFileSync(path.join(tmpDir, "venv", "pyvenv.cfg"), "home = /usr/bin\n");

      expect(python.getVenvPythonVersion(tmpDir, "venv")).to.be.undefined;
    });
  });

  describe("buildVersionMismatchMessage", () => {
    const NOW = new Date("2026-06-01");

    it("tells the user to recreate the venv and reinstall requirements in the source directory", () => {
      const message = python.buildVersionMismatchMessage(
        "python312",
        "3.11",
        "3.12",
        SOURCE_DIR,
        "darwin",
        NOW,
      );

      expect(message).to.include(`virtual environment at "${path.join(SOURCE_DIR, "venv")}"`);
      expect(message).to.include("was created with Python 3.11");
      expect(message).to.include('the functions runtime is Python 3.12 ("python312")');
      expect(message).to.include(
        "'python3.12 -m venv --clear venv && venv/bin/python -m pip install -r requirements.txt'",
      );
      expect(message).to.include(`in "${SOURCE_DIR}"`);
      expect(message).to.include('"runtime": "python311"');
    });

    it("on windows, does not depend on the py launcher or on && and uses the Scripts directory", () => {
      const message = python.buildVersionMismatchMessage(
        "python312",
        "3.11",
        "3.12",
        SOURCE_DIR,
        "win32",
        NOW,
      );

      expect(message).to.include(
        "run 'python -m venv --clear venv' using a Python 3.12 interpreter " +
          "(or 'py -3.12 -m venv --clear venv' if the Python launcher is installed), " +
          "then 'venv\\Scripts\\python -m pip install -r requirements.txt', in",
      );
      expect(message).not.to.include("&&");
    });

    it("omits the runtime suggestion when the venv's python version isn't a supported runtime", () => {
      const message = python.buildVersionMismatchMessage(
        "python312",
        "3.9",
        "3.12",
        SOURCE_DIR,
        "darwin",
        NOW,
      );

      expect(message).to.include("was created with Python 3.9");
      expect(message).not.to.include('"runtime":');
    });

    it("omits the runtime suggestion once the venv's runtime is deprecated", () => {
      const beforeDeprecation = python.buildVersionMismatchMessage(
        "python312",
        "3.10",
        "3.12",
        SOURCE_DIR,
        "darwin",
        new Date("2026-10-03"),
      );
      const afterDeprecation = python.buildVersionMismatchMessage(
        "python312",
        "3.10",
        "3.12",
        SOURCE_DIR,
        "darwin",
        new Date("2026-10-05"),
      );

      expect(beforeDeprecation).to.include('"runtime": "python310"');
      expect(afterDeprecation).not.to.include('"runtime":');
    });
  });

  describe("modulesDir version mismatch", () => {
    let tmpDir: string;
    let platformMock: sinon.SinonStub;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "firebase-python-test-"));
      platformMock = sinon.stub(process, "platform").value("darwin");
    });

    afterEach(() => {
      platformMock.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("throws a clear error when the venv's python version doesn't match the runtime", async () => {
      fs.mkdirSync(path.join(tmpDir, "venv"));
      fs.writeFileSync(
        path.join(tmpDir, "venv", "pyvenv.cfg"),
        "home = /usr/bin\nversion = 3.10.12\nexecutable = /usr/bin/python3.10\n",
      );

      const delegate = new python.Delegate(PROJECT_ID, tmpDir, "python312");

      await expect(delegate.modulesDir()).to.eventually.be.rejectedWith(
        /Python version mismatch.*Python 3\.10.*Python 3\.12 \("python312"\)/s,
      );
    });

    it("falls back to the missing venv error when the venv's python version matches the runtime", async () => {
      fs.mkdirSync(path.join(tmpDir, "venv"));
      fs.writeFileSync(path.join(tmpDir, "venv", "pyvenv.cfg"), "version = 3.12.4\n");

      const delegate = new python.Delegate(PROJECT_ID, tmpDir, "python312");

      await expect(delegate.modulesDir()).to.eventually.be.rejectedWith(
        /Missing virtual environment/,
      );
    });

    it("falls back to the missing venv error when pyvenv.cfg has no version", async () => {
      fs.mkdirSync(path.join(tmpDir, "venv"));
      fs.writeFileSync(path.join(tmpDir, "venv", "pyvenv.cfg"), "home = /usr/bin\n");

      const delegate = new python.Delegate(PROJECT_ID, tmpDir, "python312");

      await expect(delegate.modulesDir()).to.eventually.be.rejectedWith(
        /Missing virtual environment/,
      );
    });
  });

  describe("serveAdmin", () => {
    const ADMIN_PORT = 8081;
    // Mirrors the constants in ./index.ts.
    const FORCE_KILL_DELAY_MS = 10_000;
    const SHUTDOWN_TIMEOUT_MS = 15_000;

    let sandbox: sinon.SinonSandbox;
    let clock: sinon.SinonFakeTimers;
    let child: ChildProcess;
    let runWithVirtualEnvStub: sinon.SinonStub;
    let killProcessTreeStub: sinon.SinonStub;
    let trackChildStub: sinon.SinonStub;
    let untrackChildStub: sinon.SinonStub;
    let fetchStub: sinon.SinonStub;
    let destroyStdoutStub: sinon.SinonStub;
    let destroyStderrStub: sinon.SinonStub;
    let unrefStub: sinon.SinonStub;
    let delegate: python.Delegate;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      child = new EventEmitter() as ChildProcess;
      destroyStdoutStub = sandbox.stub();
      destroyStderrStub = sandbox.stub();
      unrefStub = sandbox.stub();
      Object.assign(child, {
        pid: 4242,
        exitCode: null,
        signalCode: null,
        stdout: Object.assign(new EventEmitter(), { destroy: destroyStdoutStub }),
        stderr: Object.assign(new EventEmitter(), { destroy: destroyStderrStub }),
        unref: unrefStub,
      });
      runWithVirtualEnvStub = sandbox.stub(pythonUtils, "runWithVirtualEnv").returns(child);
      killProcessTreeStub = sandbox.stub(pythonUtils, "killProcessTree");
      // Stubbed because the real ones install process-level signal handlers.
      trackChildStub = sandbox.stub(pythonUtils, "trackVirtualEnvChild");
      untrackChildStub = sandbox.stub(pythonUtils, "untrackVirtualEnvChild");
      fetchStub = sandbox.stub(global, "fetch" as never);
      delegate = new python.Delegate(PROJECT_ID, SOURCE_DIR, "python312");
      sandbox.stub(delegate, "modulesDir").resolves("/some/site-packages/firebase_functions");
      clock = sandbox.useFakeTimers();
    });

    afterEach(() => {
      sandbox.restore();
    });

    it("spawns detached so the kill can reach Python under the venv shell wrapper", async () => {
      await delegate.serveAdmin(ADMIN_PORT, {});

      const spawnOpts = runWithVirtualEnvStub.firstCall.args[3] as { detached: boolean };
      expect(spawnOpts.detached).to.equal(!IS_WINDOWS);
    });

    it("tracks the child so the CLI's own exit can still reap it", async () => {
      await delegate.serveAdmin(ADMIN_PORT, {});

      expect(trackChildStub).to.have.been.calledOnceWithExactly(child);
    });

    it("asks the server to quit and resolves once it exits", async () => {
      fetchStub.resolves(new Response("", { status: 200 }));
      const killProcess = await delegate.serveAdmin(ADMIN_PORT, {});

      const shutdown = killProcess();
      child.emit("exit", 0);
      await shutdown;

      expect(fetchStub.firstCall.args[0]).to.equal(
        `http://127.0.0.1:${ADMIN_PORT}/__/quitquitquit`,
      );
      expect(killProcessTreeStub).to.not.have.been.called;
      // Nothing left to reap, so the signal handlers must come back off.
      expect(untrackChildStub).to.have.been.calledOnceWithExactly(child);
    });

    it("releases the child's handles after a clean exit too", async () => {
      fetchStub.resolves(new Response("", { status: 200 }));
      const killProcess = await delegate.serveAdmin(ADMIN_PORT, {});

      const shutdown = killProcess();
      // "exit" fires when the shell is reaped, which does not close its pipes.
      child.emit("exit", 0);
      await shutdown;

      expect(destroyStdoutStub).to.have.been.called;
      expect(destroyStderrStub).to.have.been.called;
      expect(unrefStub).to.have.been.called;
    });

    it("force-kills the process group when the server never answers quitquitquit", async () => {
      // A wedged server: bound to the port but not accepting connections.
      fetchStub.rejects(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));
      const killProcess = await delegate.serveAdmin(ADMIN_PORT, {});

      const shutdown = killProcess();
      await clock.tickAsync(FORCE_KILL_DELAY_MS);

      expect(killProcessTreeStub).to.have.been.calledOnceWithExactly(4242);

      child.emit("exit", null, "SIGKILL");
      await shutdown;
    });

    it("gives up instead of hanging the deploy when the process refuses to die", async () => {
      fetchStub.rejects(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));
      const killProcess = await delegate.serveAdmin(ADMIN_PORT, {});

      // The child never emits "exit".
      const shutdown = killProcess();
      let settled = false;
      void shutdown.then(() => (settled = true));

      await clock.tickAsync(SHUTDOWN_TIMEOUT_MS);
      await shutdown;

      expect(settled).to.be.true;
      // Untracking a survivor would drop the exit handler's last attempt at it.
      expect(untrackChildStub).to.not.have.been.called;
    });

    it("releases the surviving child's handles so it cannot hold the CLI open", async () => {
      fetchStub.rejects(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));
      const killProcess = await delegate.serveAdmin(ADMIN_PORT, {});

      const shutdown = killProcess();
      await clock.tickAsync(SHUTDOWN_TIMEOUT_MS);
      await shutdown;

      expect(destroyStdoutStub).to.have.been.called;
      expect(destroyStderrStub).to.have.been.called;
      expect(unrefStub).to.have.been.called;
    });

    it("does not reject when the child errors, so the real discovery error survives", async () => {
      fetchStub.rejects(new Error("connect ECONNREFUSED"));
      const killProcess = await delegate.serveAdmin(ADMIN_PORT, {});

      const shutdown = killProcess();
      child.emit("error", new Error("spawn failed"));

      await shutdown;
    });

    it("returns immediately when the server died before shutdown was called", async () => {
      fetchStub.rejects(new Error("connect ECONNREFUSED"));
      const killProcess = await delegate.serveAdmin(ADMIN_PORT, {});

      // A server that failed to start, e.g. a venv that could not be activated.
      child.emit("exit", 1);

      const shutdown = killProcess();
      let settled = false;
      void shutdown.then(() => (settled = true));

      await clock.tickAsync(0);
      expect(settled).to.be.true;
      await shutdown;

      // The pid may have been reaped and recycled by now.
      await clock.tickAsync(FORCE_KILL_DELAY_MS);
      expect(killProcessTreeStub).to.not.have.been.called;
    });

    it("returns immediately when the child failed to spawn before shutdown was called", async () => {
      fetchStub.rejects(new Error("connect ECONNREFUSED"));
      const killProcess = await delegate.serveAdmin(ADMIN_PORT, {});

      // A spawn failure leaves exitCode and signalCode null.
      child.emit("error", new Error("spawn ENOENT"));

      const shutdown = killProcess();
      let settled = false;
      void shutdown.then(() => (settled = true));

      await clock.tickAsync(0);
      expect(settled).to.be.true;
      await shutdown;
    });
  });
});
