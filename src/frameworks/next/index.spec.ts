import { expect } from "chai";
import * as sinon from "sinon";
import { EventEmitter } from "events";
import { Writable } from "stream";
import { ChildProcess } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as crossSpawn from "cross-spawn";
import * as portfinder from "portfinder";
import * as fsExtra from "fs-extra";

import { getDevModeHandle, ɵcodegenFunctionsDirectory } from ".";
import * as frameworkUtils from "../utils";
import * as nextUtils from "./utils";
import { FirebaseError } from "../../error";
import { ESBUILD_VERSION } from "./constants";

function createMockChildProcess(): ChildProcess & { kill: sinon.SinonStub } {
  const proc = new EventEmitter() as ChildProcess & { kill: sinon.SinonStub };
  proc.stdin = new Writable();
  proc.stdout = new EventEmitter() as ChildProcess["stdout"];
  proc.stderr = new EventEmitter() as ChildProcess["stderr"];
  proc.kill = sinon.stub().returns(true);
  return proc;
}

describe("Next.js framework", () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("getDevModeHandle", () => {
    it("should spawn next dev in the app directory and resolve with Next 14+ output", async () => {
      const proc = createMockChildProcess();
      const cli = "/app/my-next-app/node_modules/.bin/next";
      sandbox
        .stub(frameworkUtils, "getNodeModuleBin")
        .withArgs("next", "/app/my-next-app")
        .returns(cli);
      sandbox.stub(portfinder, "getPortPromise").withArgs({ port: 3000 }).resolves(3456);
      const spawnStub = sandbox.stub(crossSpawn, "spawn").returns(proc);

      const handlePromise = getDevModeHandle("/app/my-next-app", "development", {
        name: "hosting" as never,
        host: "127.0.0.1",
        port: 5000,
      });

      await new Promise((resolve) => setImmediate(resolve));

      proc.stdout?.emit(
        "data",
        "\u001b[32m  ▲ Next.js 15.5.0\u001b[39m\n  - Local:        http://localhost:3456/base\n",
      );

      const handle = await handlePromise;
      expect(handle).to.be.a("function");
      sinon.assert.calledOnceWithExactly(spawnStub, cli, ["dev", "-p", "3456"], {
        cwd: "/app/my-next-app",
      });

      proc.emit("exit", 0, null);
    });

    it("should resolve with Next 12/13 dev server output", async () => {
      const proc = createMockChildProcess();
      const cli = "/app/my-next-app/node_modules/.bin/next";
      sandbox
        .stub(frameworkUtils, "getNodeModuleBin")
        .withArgs("next", "/app/my-next-app")
        .returns(cli);
      sandbox.stub(portfinder, "getPortPromise").withArgs({ port: 3000 }).resolves(3000);
      sandbox.stub(crossSpawn, "spawn").returns(proc);

      const handlePromise = getDevModeHandle("/app/my-next-app", "development", {
        name: "hosting" as never,
        host: "127.0.0.1",
        port: 5000,
      });

      await new Promise((resolve) => setImmediate(resolve));

      proc.stdout?.emit(
        "data",
        "ready - started server on 0.0.0.0:3000, url: http://localhost:3000\n",
      );

      const handle = await handlePromise;
      expect(handle).to.be.a("function");

      proc.emit("exit", 0, null);
    });

    it("should reject if next dev exits before becoming ready", async () => {
      const proc = createMockChildProcess();
      const cli = "/app/my-next-app/node_modules/.bin/next";
      sandbox
        .stub(frameworkUtils, "getNodeModuleBin")
        .withArgs("next", "/app/my-next-app")
        .returns(cli);
      sandbox.stub(portfinder, "getPortPromise").resolves(3000);
      sandbox.stub(crossSpawn, "spawn").returns(proc);

      const handlePromise = getDevModeHandle("/app/my-next-app", "development", {
        name: "hosting" as never,
        host: "127.0.0.1",
        port: 5000,
      });

      await new Promise((resolve) => setImmediate(resolve));

      proc.emit("exit", 1, null);

      await expect(handlePromise).to.eventually.be.rejectedWith(
        FirebaseError,
        "Next.js dev server exited unexpectedly (code 1)",
      );
    });

    it("should reject if firebase serve is used with Next.js middleware", async () => {
      sandbox
        .stub(nextUtils, "isUsingMiddleware")
        .withArgs("/app/my-next-app", true)
        .resolves(true);

      await expect(
        getDevModeHandle("/app/my-next-app", "development"),
      ).to.eventually.be.rejectedWith(FirebaseError, "does not support Next.js Middleware");
    });
  });

  describe("ɵcodegenFunctionsDirectory", () => {
    let tempRoot: string;
    let outsideDir: string;
    let sourceDir: string;
    let destDir: string;
    let originalCwd: string;

    beforeEach(() => {
      originalCwd = process.cwd();
      tempRoot = mkdtempSync(join(tmpdir(), "next-cwd-test-"));
      outsideDir = join(tempRoot, "outside");
      sourceDir = join(tempRoot, "my-app");
      destDir = join(tempRoot, "dest");
      fsExtra.mkdirpSync(outsideDir);
      fsExtra.mkdirpSync(sourceDir);
      fsExtra.mkdirpSync(destDir);
      writeFileSync(
        join(sourceDir, "package.json"),
        JSON.stringify({ name: "my-app", dependencies: {} }),
      );
      writeFileSync(join(sourceDir, "next.config.js"), "module.exports = {};");
      process.chdir(outsideDir);
    });

    afterEach(() => {
      process.chdir(originalCwd);
      rmSync(tempRoot, { recursive: true, force: true });
    });

    it("should run getConfig and esbuild discovery/install in sourceDir and restore cwd", async () => {
      sandbox.stub(nextUtils, "whichNextConfigFile").withArgs(sourceDir).resolves("next.config.js");
      sandbox.stub(nextUtils, "getNextVersion").withArgs(sourceDir).returns("15.5.0");
      let cwdDuringLoadConfig: string | undefined;
      sandbox.stub(frameworkUtils, "relativeRequire").callsFake((_dir: string, mod: string) => {
        if (mod === "next/dist/server/config") {
          return Promise.resolve({
            default: () => {
              cwdDuringLoadConfig = process.cwd();
              return Promise.resolve({ distDir: ".next" });
            },
          });
        }
        if (mod === "next/constants") {
          return Promise.resolve({ PHASE_PRODUCTION_BUILD: "phase-production-build" });
        }
        return Promise.reject(new Error(`Unexpected relativeRequire: ${mod}`));
      });
      const findEsbuildStub = sandbox.stub(nextUtils, "findEsbuildPath");
      findEsbuildStub.onFirstCall().returns(null);
      findEsbuildStub.onSecondCall().returns(null);
      const installEsbuildStub = sandbox.stub(nextUtils, "installEsbuild");
      sandbox.stub(nextUtils, "isUsingImageOptimization").resolves(false);
      sandbox.stub(nextUtils, "getProductionDistDirFiles").resolves([]);
      sandbox.stub(console, "warn");

      await ɵcodegenFunctionsDirectory(sourceDir, destDir, "production");

      expect(cwdDuringLoadConfig).to.equal(fsExtra.realpathSync(sourceDir));
      expect(process.cwd()).to.equal(fsExtra.realpathSync(outsideDir));
      sinon.assert.calledWithExactly(findEsbuildStub, sourceDir);
      sinon.assert.calledWithExactly(installEsbuildStub, ESBUILD_VERSION, sourceDir);
    });

    it("should restore cwd even if loading next config throws", async () => {
      sandbox.stub(nextUtils, "whichNextConfigFile").withArgs(sourceDir).resolves("next.config.js");
      sandbox.stub(nextUtils, "getNextVersion").withArgs(sourceDir).returns("15.5.0");
      sandbox.stub(frameworkUtils, "relativeRequire").callsFake((_dir: string, mod: string) => {
        if (mod === "next/dist/server/config") {
          return Promise.resolve({
            default: () => Promise.reject(new Error("boom")),
          });
        }
        if (mod === "next/constants") {
          return Promise.resolve({ PHASE_PRODUCTION_BUILD: "phase-production-build" });
        }
        return Promise.reject(new Error(`Unexpected relativeRequire: ${mod}`));
      });

      await expect(
        ɵcodegenFunctionsDirectory(sourceDir, destDir, "production"),
      ).to.eventually.be.rejectedWith("boom");
      expect(process.cwd()).to.equal(fsExtra.realpathSync(outsideDir));
    });
  });
});
