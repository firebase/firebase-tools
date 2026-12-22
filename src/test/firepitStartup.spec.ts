import { expect } from "chai";
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vm from "vm";

const REPO_ROOT = path.resolve(__dirname, "../..");
const WELCOME_JS_PATH = path.join(REPO_ROOT, "standalone/welcome.js");
const FIREPIT_JS_PATH = path.join(REPO_ROOT, "standalone/firepit.js");

interface RunResult {
  code: number | undefined;
  stdout: string;
  stderr: string;
}

function runNode(args: readonly string[], env?: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code === null ? undefined : code,
        stdout,
        stderr,
      });
    });
  });
}

describe("standalone startup (welcome.js & firepit.js)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "firepit-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("welcome.js", () => {
    function createMockFirebaseBin(dir: string): string {
      const binPath = path.join(dir, "mock-firebase.js");
      fs.writeFileSync(
        binPath,
        `const args = process.argv.slice(2);
if (args[0] === "projects:list" && args.includes("--json")) {
  console.log(JSON.stringify({ status: "success", result: [] }));
} else if (args[0] === "login") {
  console.log("Already logged in");
}
`,
      );
      return binPath;
    }

    it("handles multi-token [runtime, script] arguments and paths with spaces", async () => {
      const tmp = makeTempDir();
      const spacedDir = path.join(tmp, "dir with spaces");
      fs.mkdirSync(spacedDir, { recursive: true });
      const mockBin = createMockFirebaseBin(spacedDir);
      const stateFile = path.join(tmp, "setup-done");
      const mockFirepit = path.join(spacedDir, "mock-firepit.js");
      fs.writeFileSync(
        mockFirepit,
        `const fs = require("fs");
const args = process.argv.slice(2);
if (args.includes("--tool:setup-check")) {
  const bins = fs.existsSync(${JSON.stringify(stateFile)}) ? [${JSON.stringify(mockBin)}] : [];
  console.log(JSON.stringify({ bins }));
} else if (args.includes("--tool:force-setup")) {
  fs.writeFileSync(${JSON.stringify(stateFile)}, "ok");
  console.log("setup complete");
}
`,
      );

      const res = await runNode([WELCOME_JS_PATH, process.execPath, mockFirepit]);
      expect(res.stderr).to.not.include("SyntaxError: Unexpected end of JSON input");
      expect(res.code).to.equal(0);
      expect(res.stdout).to.include("You can now use the 'firebase' or 'npm' commands!");
      expect(fs.existsSync(stateFile)).to.be.true;
    });

    it("clears PKG_EXECPATH when spawning a single packaged binary path so pkg does not treat --tool:* flags as scripts", async () => {
      const tmp = makeTempDir();
      const spacedDir = path.join(tmp, "D Drive Path");
      fs.mkdirSync(spacedDir, { recursive: true });
      const mockBin = createMockFirebaseBin(spacedDir);
      const stateFile = path.join(tmp, "setup-done");

      // Simulate a @yao-pkg/pkg packaged executable: if PKG_EXECPATH equals the
      // executable path, pkg treats the first arg (--tool:setup-check) as a JS file
      // and fails on stderr with empty stdout, reproducing issue #3432.
      const fakePkgExe = path.join(spacedDir, "firebase-tools-instant-win.exe");
      fs.writeFileSync(
        fakePkgExe,
        `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2);
if (process.env.PKG_EXECPATH === ${JSON.stringify(fakePkgExe)}) {
  console.error("Error: Cannot find module '" + args[0] + "'");
  process.exit(1);
}
if (args.includes("--tool:setup-check")) {
  const bins = fs.existsSync(${JSON.stringify(stateFile)}) ? [${JSON.stringify(mockBin)}] : [];
  console.log(JSON.stringify({ bins }));
} else if (args.includes("--tool:force-setup")) {
  fs.writeFileSync(${JSON.stringify(stateFile)}, "ok");
  console.log("setup complete");
}
`,
        { mode: 0o755 },
      );

      // Preload script simulating pkg's bootstrap-shared.js withPkgEnv(), which
      // injects PKG_EXECPATH=fakePkgExe whenever env.PKG_EXECPATH === undefined.
      const pkgHook = path.join(tmp, "pkg-hook.js");
      fs.writeFileSync(
        pkgHook,
        `const cp = require("child_process");
const origSpawn = cp.spawn;
cp.spawn = function(file, args, options) {
  const opts = Object.assign({}, options);
  const src = opts.env || process.env;
  if (src.PKG_EXECPATH === undefined) {
    opts.env = Object.assign({}, src, { PKG_EXECPATH: ${JSON.stringify(fakePkgExe)} });
  }
  return origSpawn.call(cp, file, args, opts);
};
`,
      );

      const res = await runNode(["-r", pkgHook, WELCOME_JS_PATH, fakePkgExe]);
      expect(res.stderr).to.not.include("SyntaxError: Unexpected end of JSON input");
      expect(res.stderr).to.not.include("Cannot find module");
      expect(res.code).to.equal(0);
      expect(res.stdout).to.include("You can now use the 'firebase' or 'npm' commands!");
    });

    it("fails cleanly without SyntaxError when --tool:setup-check outputs empty stdout", async () => {
      const tmp = makeTempDir();
      const failingScript = path.join(tmp, "failing-firepit.js");
      fs.writeFileSync(
        failingScript,
        `console.error("simulated startup failure");
process.exit(1);
`,
      );

      const res = await runNode([WELCOME_JS_PATH, process.execPath, failingScript]);
      expect(res.stderr).to.not.include("SyntaxError");
      expect(res.stderr).to.include("simulated startup failure");
      expect(res.code).to.not.equal(0);
    });

    it("does not crash with SyntaxError if projects:list --json outputs empty stdout", async () => {
      const tmp = makeTempDir();
      const mockBin = path.join(tmp, "mock-firebase.js");
      fs.writeFileSync(
        mockBin,
        `const args = process.argv.slice(2);
if (args[0] === "projects:list") {
  process.exit(1);
}
`,
      );
      const mockFirepit = path.join(tmp, "mock-firepit.js");
      fs.writeFileSync(
        mockFirepit,
        `console.log(JSON.stringify({ bins: [${JSON.stringify(mockBin)}] }));\n`,
      );

      const res = await runNode([WELCOME_JS_PATH, process.execPath, mockFirepit]);
      expect(res.stderr).to.not.include("SyntaxError");
      expect(res.code).to.equal(0);
      expect(res.stdout).to.include("Looks like you're not authenticated");
    });
  });

  describe("firepit.js", () => {
    interface SpawnCall {
      command: string;
      args: string[];
      options: {
        shell?: boolean;
        windowsVerbatimArguments?: boolean;
        env?: Record<string, string | undefined>;
      };
    }

    interface ForkCall {
      modulePath: string;
      args: string[];
      options: {
        stdio?: string;
        env?: Record<string, string | undefined>;
      };
    }

    function runFirepitVm(opts: {
      platform: NodeJS.Platform;
      argv0: string;
      extraArgv?: readonly string[];
      env?: Record<string, string | undefined>;
      dosifyOutput?: string;
      runtimeCheckOutput?: string;
      findToolExists?: boolean;
      waitForExit?: boolean;
    }): Promise<{ spawnCalls: SpawnCall[]; forkCalls: ForkCall[]; logs: string[] }> {
      return new Promise((resolve, reject) => {
        const source = fs.readFileSync(FIREPIT_JS_PATH, "utf8");
        const spawnCalls: SpawnCall[] = [];
        const forkCalls: ForkCall[] = [];
        const logs: string[] = [];
        const standaloneDir = path.dirname(FIREPIT_JS_PATH);

        const fakeChildProcess = {
          fork: (
            modulePath: string,
            args: string[] = [],
            options: { stdio?: string; env?: Record<string, string | undefined> } = {},
          ) => {
            forkCalls.push({ modulePath, args: [...args], options });
            return {
              on: (ev: string, cb: (...a: unknown[]) => void) => {
                if (ev === "close") {
                  setImmediate(() => cb(0));
                }
              },
            };
          },
          spawn: (
            command: string,
            argsOrOptions:
              | string[]
              | {
                  shell?: boolean;
                  windowsVerbatimArguments?: boolean;
                  env?: Record<string, string | undefined>;
                } = [],
            maybeOptions: {
              shell?: boolean;
              windowsVerbatimArguments?: boolean;
              env?: Record<string, string | undefined>;
            } = {},
          ) => {
            const args = Array.isArray(argsOrOptions) ? argsOrOptions : [];
            const options = Array.isArray(argsOrOptions) ? maybeOptions : argsOrOptions;
            spawnCalls.push({ command, args: [...args], options });
            const listeners: Record<string, Array<(...a: unknown[]) => void>> = {};
            const mkStream = (): {
              on: (ev: string, cb: (...a: unknown[]) => void) => void;
            } => ({
              on: (ev: string, cb: (...a: unknown[]) => void) => {
                listeners[`stdout:${ev}`] = listeners[`stdout:${ev}`] || [];
                listeners[`stdout:${ev}`].push(cb);
              },
            });
            const stdout = mkStream();
            const stderr = { on: () => undefined };
            const child = {
              stdout,
              stderr,
              on: (ev: string, cb: (...a: unknown[]) => void) => {
                listeners[ev] = listeners[ev] || [];
                listeners[ev].push(cb);
              },
            };

            setImmediate(() => {
              if (command === "cmd" && args[0] === "/c") {
                const out = opts.dosifyOutput ?? opts.argv0;
                for (const cb of listeners["stdout:data"] || []) {
                  cb(Buffer.from(`${out}\r\n`));
                }
                for (const cb of listeners["close"] || []) {
                  cb(0);
                }
              } else if (args.includes("--tool:runtime-check")) {
                if (opts.runtimeCheckOutput) {
                  for (const cb of listeners["stdout:data"] || []) {
                    cb(Buffer.from(opts.runtimeCheckOutput));
                  }
                }
                for (const cb of listeners["close"] || []) {
                  cb(0);
                }
              } else if ((command === "cmd" && args[0] === "/k") || command === "bash") {
                resolve({ spawnCalls, forkCalls, logs });
              }
            });
            return child;
          },
        };

        const fakeShell = {
          config: { silent: false },
          ls: (p: string) => {
            if (opts.findToolExists && p.includes("firebase-tools/lib/bin/firebase")) {
              return { code: 0 };
            }
            return { code: 1 };
          },
          cat: () => JSON.stringify({ version: "16.0.1" }),
          mkdir: () => "",
          rm: () => "",
          chmod: () => "",
        };

        const fakeFs = {
          ...fs,
          writeFileSync: () => undefined,
        };

        const customRequire = (id: string): unknown => {
          if (id === "child_process") return fakeChildProcess;
          if (id === "fs") return fakeFs;
          if (id === "shelljs") return fakeShell;
          if (id === "user-home") return os.tmpdir();
          if (id === "./config") {
            return { headless: false, firebase_tools_package: "firebase-tools@latest" };
          }
          if (id === "./runtime") {
            return { Script_ShellJS: () => undefined, Script_NodeJS: () => undefined };
          }
          if (id === "./package.json") {
            return JSON.parse(fs.readFileSync(path.join(standaloneDir, "package.json"), "utf8"));
          }
          if (id === "chalk") {
            const identity = (s: string): string => s;
            return new Proxy(identity, {
              get: () => identity,
            });
          }
          return require(id);
        };

        const fakeProcess = {
          ...process,
          platform: opts.platform,
          argv: [opts.argv0, FIREPIT_JS_PATH, ...(opts.extraArgv || [])],
          env: { PATH: process.env.PATH || "", ...(opts.env || {}) },
          exit: (code?: number) => {
            if (code && code !== 0) {
              reject(new Error(`firepit exited with code ${code}`));
            }
          },
          on: () => undefined,
        };

        const sandbox = {
          Buffer,
          Promise,
          process: fakeProcess,
          console: {
            log: (msg: unknown) => {
              const str = String(msg);
              logs.push(str);
              if (opts.extraArgv?.includes("--tool:setup-check") && str.startsWith("{")) {
                resolve({ spawnCalls, forkCalls, logs });
              }
            },
            warn: (msg: unknown) => logs.push(String(msg)),
          },
          setImmediate,
          setTimeout,
          clearTimeout,
        };

        const wrapped = `(function(exports, require, module, __filename, __dirname) {\n${source}\n})`;
        const fn = vm.runInNewContext(wrapped, sandbox, { filename: FIREPIT_JS_PATH }) as (
          exports: Record<string, unknown>,
          require: (id: string) => unknown,
          module: { exports: Record<string, unknown> },
          filename: string,
          dirname: string,
        ) => void;
        const mod = { exports: {} as Record<string, unknown> };
        fn(mod.exports, customRequire, mod, FIREPIT_JS_PATH, standaloneDir);
      });
    }

    it("clears PKG_EXECPATH and avoids shell:true in VerifyNodePath, and quotes Windows cmd /k paths with spaces", async () => {
      const exePath = "D:\\My Folder\\firebase-tools-instant-win.exe";
      const { spawnCalls } = await runFirepitVm({
        platform: "win32",
        argv0: exePath,
        dosifyOutput: exePath,
      });

      const verifyCall = spawnCalls.find((c) => c.args.includes("--tool:runtime-check"));
      expect(verifyCall).to.exist;
      if (!verifyCall) return;
      expect(verifyCall.command).to.equal(exePath);
      expect(verifyCall.options.shell).to.not.be.true;
      expect(verifyCall.options.env?.PKG_EXECPATH).to.equal("");

      const cmdLaunch = spawnCalls.find((c) => c.command === "cmd" && c.args[0] === "/k");
      expect(cmdLaunch).to.exist;
      if (!cmdLaunch) return;
      expect(cmdLaunch.options.windowsVerbatimArguments).to.be.true;
      expect(cmdLaunch.options.env?.PKG_EXECPATH).to.equal("");
      expect(cmdLaunch.args[1]).to.include(`doskey firebase="${exePath}" $*`);
      expect(cmdLaunch.args[1]).to.include(`"${exePath}" is:node `);
      expect(cmdLaunch.args[1]).to.include(` "${exePath}"`);
    });

    it("passes firebaseToolsArgs separately to welcome.js on non-Windows headful launch", async () => {
      const exePath = "/Users/John Doe/firebase-tools-instant-macos";
      const { forkCalls, spawnCalls } = await runFirepitVm({
        platform: "darwin",
        argv0: exePath,
        runtimeCheckOutput: "✓",
      });

      expect(forkCalls).to.have.lengthOf(1);
      expect(forkCalls[0].modulePath).to.equal(
        path.join(path.dirname(FIREPIT_JS_PATH), "welcome.js"),
      );
      expect(forkCalls[0].args).to.deep.equal([exePath, FIREPIT_JS_PATH]);

      const bashCall = spawnCalls.find((c) => c.command === "bash");
      expect(bashCall).to.exist;
      if (!bashCall) return;
      expect(bashCall.options.env?.PKG_EXECPATH).to.equal("");
    });

    it("outputs valid JSON from --tool:setup-check without extra cmd calls", async () => {
      const { logs, spawnCalls } = await runFirepitVm({
        platform: "win32",
        argv0: "D:\\firebase-tools-instant-win.exe",
        extraArgv: ["--tool:setup-check"],
        findToolExists: true,
      });

      const jsonLine = logs.find((l) => l.startsWith("{"));
      expect(jsonLine).to.exist;
      if (!jsonLine) return;
      const parsed = JSON.parse(jsonLine) as { bins: string[] };
      expect(parsed.bins).to.be.an("array").with.lengthOf(3);
      // Only the initial safeNodePath dosify call should run cmd /c.
      expect(spawnCalls.filter((c) => c.command === "cmd" && c.args[0] === "/c")).to.have.lengthOf(
        1,
      );
    });
  });
});
