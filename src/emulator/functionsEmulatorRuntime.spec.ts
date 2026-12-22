import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";

import { loadTriggers } from "./functionsEmulatorRuntime";
import { EmulatorLog } from "./types";

describe("FunctionsEmulatorRuntime", () => {
  describe("loadTriggers", () => {
    let originalCwd: string;
    let tempDir: string;
    let loadCount: number;

    beforeEach(() => {
      originalCwd = process.cwd();
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "load-triggers-"));
      loadCount = 0;
      (globalThis as Record<string, unknown>).__testLoadTriggersCount = () => {
        loadCount += 1;
      };
    });

    afterEach(() => {
      sinon.restore();
      process.chdir(originalCwd);
      for (const cacheKey of Object.keys(require.cache)) {
        if (cacheKey.startsWith(tempDir)) {
          delete require.cache[cacheKey];
        }
      }
      delete (globalThis as Record<string, unknown>).__testLoadTriggersCount;
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it("does not reload a CommonJS entry module when ERR_REQUIRE_ESM comes from a dependency", async () => {
      const logStub = sinon.stub(EmulatorLog.prototype, "log");
      fs.writeFileSync(path.join(tempDir, "package.json"), JSON.stringify({ main: "index.js" }));
      const depPath = path.join(tempDir, "dep.mjs");
      fs.writeFileSync(
        path.join(tempDir, "index.js"),
        [
          "globalThis.__testLoadTriggersCount();",
          "const err = new Error(",
          `  "require() of ES Module " + ${JSON.stringify(depPath)} + " from " + __filename + " not supported."`,
          ");",
          'err.code = "ERR_REQUIRE_ESM";',
          "throw err;",
        ].join("\n"),
      );
      process.chdir(tempDir);

      let caught: unknown;
      try {
        await loadTriggers();
      } catch (err: unknown) {
        caught = err;
      }

      expect(loadCount).to.equal(1);
      expect(caught).to.be.instanceOf(Error);
      expect((caught as { code?: unknown }).code).to.equal("ERR_REQUIRE_ESM");
      expect(
        logStub.thisValues.some(
          (v) => (v as EmulatorLog).type === "function-code-resolution-failed",
        ),
      ).to.be.true;
    });

    it("loads an ES module entry point once", async () => {
      fs.writeFileSync(
        path.join(tempDir, "package.json"),
        JSON.stringify({ type: "module", main: "index.js" }),
      );
      fs.writeFileSync(
        path.join(tempDir, "index.js"),
        ["globalThis.__testLoadTriggersCount();", "export const hello = 'world';"].join("\n"),
      );
      process.chdir(tempDir);

      const mod = (await loadTriggers()) as { hello?: string };
      expect(loadCount).to.equal(1);
      expect(mod.hello).to.equal("world");
    });
  });
});
