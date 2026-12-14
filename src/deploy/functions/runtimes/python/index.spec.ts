import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";

import * as python from ".";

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

    it("uses the py launcher and Scripts directory on windows", () => {
      const message = python.buildVersionMismatchMessage(
        "python312",
        "3.11",
        "3.12",
        SOURCE_DIR,
        "win32",
        NOW,
      );

      expect(message).to.include(
        "'py -3.12 -m venv --clear venv && venv\\Scripts\\python -m pip install -r requirements.txt'",
      );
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
});
