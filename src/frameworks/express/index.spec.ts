import { expect } from "chai";
import * as express from "express";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import * as supertest from "supertest";
import { pathToFileURL } from "url";

import { build, discover, getBootstrapScript, ɵcodegenFunctionsDirectory } from ".";

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importModule = new Function("url", "return import(url)") as <T>(url: string) => Promise<T>;

describe("Express", () => {
  const tempDirs: string[] = [];

  async function createTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "firebase-express-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  describe("discover", () => {
    it("should return undefined when package.json is missing", async () => {
      const dir = await createTempDir();
      expect(await discover(dir)).to.be.undefined;
    });

    it("should return undefined when directories.serve is not configured", async () => {
      const dir = await createTempDir();
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "my-app" }));
      expect(await discover(dir)).to.be.undefined;
    });

    it("should discover a project with directories.serve", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "my-app",
          directories: { serve: "dist/client" },
        }),
      );
      expect(await discover(dir)).to.deep.equal({
        mayWantBackend: true,
        publicDirectory: join(dir, "dist/client"),
      });
    });
  });

  describe("getBootstrapScript", () => {
    it("should generate an ESM bootstrap script for ESM packages exporting app() with top-level await", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "esm-ssr-app",
          version: "1.0.0",
          type: "module",
          main: "server.js",
        }),
      );
      await writeFile(
        join(dir, "server.js"),
        `await Promise.resolve();
export function app() {
  const server = () => {};
  server.render = () => {};
  return server;
}
`,
      );

      const script = await getBootstrapScript(dir);
      expect(script).to.include('const bootstrap = import("esm-ssr-app");');
      expect(script).to.include("export const handle = async (req, res) =>");
      expect(script).to.not.include("exports.handle");
      expect(script).to.not.include("require(");
    });

    it("should generate an ESM bootstrap script even when server.js has no top-level await", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "dyvoxyz",
          version: "1.0.0",
          type: "module",
          main: "server.js",
        }),
      );
      await writeFile(
        join(dir, "server.js"),
        `export function app() {
  const server = () => {};
  server.render = () => {};
  return server;
}
`,
      );

      const script = await getBootstrapScript(dir);
      expect(script).to.include('const bootstrap = import("dyvoxyz");');
      expect(script).to.include("export const handle = async (req, res) =>");
      expect(script).to.not.include("require(");
      expect(script).to.not.include("exports.handle");
    });

    it("should generate an ESM bootstrap script for ESM packages exporting handle()", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "esm-handle-app",
          version: "1.0.0",
          type: "module",
          main: "server.js",
        }),
      );
      await writeFile(
        join(dir, "server.js"),
        `export function handle(req, res) {
  res.end("ok");
}
`,
      );

      const script = await getBootstrapScript(dir);
      expect(script).to.equal(
        'const bootstrap = import("esm-handle-app");\nexport const handle = async (req, res) => (await bootstrap).handle(req, res);',
      );
    });

    it("should resolve ESM packages configured with package.json exports instead of main", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "esm-exports-app",
          version: "1.0.0",
          type: "module",
          exports: {
            ".": {
              import: "./server.js",
            },
          },
        }),
      );
      await writeFile(
        join(dir, "server.js"),
        `export function handle(req, res) {
  res.end("ok");
}
`,
      );

      const script = await getBootstrapScript(dir);
      expect(script).to.equal(
        'const bootstrap = import("esm-exports-app");\nexport const handle = async (req, res) => (await bootstrap).handle(req, res);',
      );
    });

    it("should resolve default-exported ESM objects", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "esm-default-app",
          version: "1.0.0",
          type: "module",
          main: "server.js",
        }),
      );
      await writeFile(
        join(dir, "server.js"),
        `export default Promise.resolve({
  handle(req, res) {
    res.end("ok");
  },
});
`,
      );

      const script = await getBootstrapScript(dir);
      expect(script).to.equal(
        'const bootstrap = import("esm-default-app").then(({ default: defaultExport }) => defaultExport);\n'.replace(
          "{ default: defaultExport }) => defaultExport",
          "{ default }) => default",
        ) + "export const handle = async (req, res) => (await bootstrap).handle(req, res);",
      );
    });

    it("should support direct Express app exports without throwing", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "esm-direct-app",
          version: "1.0.0",
          type: "module",
          main: "server.js",
        }),
      );
      await writeFile(
        join(dir, "server.js"),
        `export const app = () => {};
app.render = () => {};
`,
      );

      const script = await getBootstrapScript(dir);
      expect(script).to.equal(
        'const bootstrap = import("esm-direct-app");\nexport const handle = async (req, res) => (await bootstrap).app(req, res);',
      );
    });

    it("should generate a CJS bootstrap script for CommonJS packages", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "cjs-app",
          version: "1.0.0",
          main: "server.js",
        }),
      );
      await writeFile(
        join(dir, "server.js"),
        `exports.app = function app() {
  const server = () => {};
  server.render = () => {};
  return server;
};
`,
      );

      const script = await getBootstrapScript(dir);
      expect(script).to.include('const bootstrap = Promise.resolve(require("cjs-app"));');
      expect(script).to.include("exports.handle = async (req, res) =>");
      expect(script).to.not.include("export const handle");
    });

    it("should fall back to import() with CJS export when a CJS package points to an .mjs entry", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "cjs-mjs-entry",
          version: "1.0.0",
          main: "server.mjs",
        }),
      );
      await writeFile(
        join(dir, "server.mjs"),
        `await Promise.resolve();
export function handle(req, res) {
  res.end("ok");
}
`,
      );

      const script = await getBootstrapScript(dir);
      expect(script).to.equal(
        'const bootstrap = import("cjs-mjs-entry");\nexports.handle = async (req, res) => (await bootstrap).handle(req, res);',
      );
    });

    it("should return undefined when neither app nor handle is exported", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "static-only-app",
          version: "1.0.0",
          type: "module",
          main: "server.js",
        }),
      );
      await writeFile(join(dir, "server.js"), "export const notAServer = 42;\n");

      expect(await getBootstrapScript(dir)).to.be.undefined;
    });

    it("should execute the generated ESM bootstrap script and invoke the Express app returned by app()", async () => {
      const appDir = await createTempDir();
      const functionsDir = await createTempDir();
      const serverSource = `import { createRequire } from "module";
const express = createRequire(import.meta.url)(${JSON.stringify(require.resolve("express"))});
let creations = 0;
export function app() {
  creations += 1;
  const server = express();
  server.get("/ping", (_req, res) => {
    res.json({ ok: true, creations });
  });
  return server;
}
`;
      await writeFile(
        join(appDir, "package.json"),
        JSON.stringify({
          name: "runtime-esm-app",
          version: "1.0.0",
          type: "module",
          main: "server.js",
        }),
      );
      await writeFile(join(appDir, "server.js"), serverSource);

      const script = await getBootstrapScript(appDir);
      if (!script) {
        throw new Error("Expected bootstrap script to be generated");
      }

      // Simulate functionsDist layout with the packed app in node_modules
      await writeFile(
        join(functionsDir, "package.json"),
        JSON.stringify({
          name: "runtime-esm-app",
          version: "1.0.0",
          type: "module",
        }),
      );
      const installedPkgDir = join(functionsDir, "node_modules", "runtime-esm-app");
      await mkdir(installedPkgDir, { recursive: true });
      await writeFile(
        join(installedPkgDir, "package.json"),
        JSON.stringify({
          name: "runtime-esm-app",
          version: "1.0.0",
          type: "module",
          main: "server.js",
        }),
      );
      await writeFile(join(installedPkgDir, "server.js"), serverSource);
      await writeFile(join(functionsDir, "bootstrap.js"), script);

      const bootstrap = await importModule<{
        handle: (req: express.Request, res: express.Response) => Promise<void>;
      }>(pathToFileURL(join(functionsDir, "bootstrap.js")).href);

      const wrapper = express();
      wrapper.use((req, res, next) => {
        void bootstrap.handle(req, res).catch(next);
      });

      await supertest(wrapper).get("/ping").expect(200, { ok: true, creations: 1 });
      await supertest(wrapper).get("/ping").expect(200, { ok: true, creations: 1 });
    });
  });

  describe("build", () => {
    it("should report wantsBackend: true for an ESM Express SSR project", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "esm-build-app",
          version: "1.0.0",
          type: "module",
          directories: { serve: "dist/client" },
          main: "server.js",
          scripts: { build: "node -e ''" },
        }),
      );
      await writeFile(
        join(dir, "server.js"),
        `await Promise.resolve();
export function app() {
  const server = () => {};
  server.render = () => {};
  return server;
}
`,
      );

      expect(await build(dir)).to.deep.equal({ wantsBackend: true });
    });

    it("should report wantsBackend: false when no server handler is exported", async () => {
      const dir = await createTempDir();
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "esm-static-build-app",
          version: "1.0.0",
          type: "module",
          directories: { serve: "dist/client" },
          main: "server.js",
          scripts: { build: "node -e ''" },
        }),
      );
      await writeFile(join(dir, "server.js"), "export const x = 1;\n");

      expect(await build(dir)).to.deep.equal({ wantsBackend: false });
    });
  });

  describe("ɵcodegenFunctionsDirectory", () => {
    it("should throw when no bootstrap script can be generated", async () => {
      const root = await createTempDir();
      const dest = await createTempDir();
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name: "no-entry-app",
          version: "1.0.0",
          type: "module",
          main: "missing.js",
        }),
      );

      await expect(ɵcodegenFunctionsDirectory(root, dest)).to.be.rejectedWith(
        "Cloud not find bootstrapScript",
      );
    });

    it("should pack an ESM Express package and return an ESM bootstrap script", async () => {
      const root = await createTempDir();
      const dest = join(await createTempDir(), "functions");
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name: "packed-esm-app",
          version: "1.0.0",
          type: "module",
          files: ["server.js"],
          main: "server.js",
        }),
      );
      await writeFile(
        join(root, "server.js"),
        `export function app() {
  const server = () => {};
  server.render = () => {};
  return server;
}
`,
      );

      const result = await ɵcodegenFunctionsDirectory(root, dest);
      expect(result.bootstrapScript).to.include('const bootstrap = import("packed-esm-app");');
      expect(result.bootstrapScript).to.include("export const handle = async (req, res) =>");
      expect(result.packageJson.type).to.equal("module");
      expect(result.packageJson.dependencies?.["packed-esm-app"]).to.equal(
        "file:packed-esm-app-1.0.0.tgz",
      );
    });
  });
});
