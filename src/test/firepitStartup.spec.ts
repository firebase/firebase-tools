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

function runNode(
  args: readonly string[],
  env?: Record<string, string | undefined>,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    if (env) {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) {
          delete childEnv[key];
        } else {
          childEnv[key] = value;
        }
      }
    }
    const child = spawn(process.execPath, [...args], {
      env: childEnv,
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

    function createKillOnFlagHook(dir: string, flag: string, signal: NodeJS.Signals): string {
      const hookPath = path.join(dir, "kill-hook.js");
      fs.writeFileSync(
        hookPath,
        `const cp = require("child_process");
const origSpawn = cp.spawn;
cp.spawn = function(file, args, options) {
  const child = origSpawn.call(cp, file, args, options);
  if (Array.isArray(args) && args.includes(${JSON.stringify(flag)}) && child.stdout) {
    let output = "";
    let killed = false;
    child.stdout.on("data", chunk => {
      output += chunk.toString();
      if (!killed && output.includes("ready")) {
        killed = true;
        child.kill(${JSON.stringify(signal)});
      }
    });
  }
  return child;
};
`,
      );
      return hookPath;
    }

    it("clears PKG_EXECPATH when spawning a single packaged binary path so pkg does not treat --tool:* flags as scripts", async () => {
      const tmp = makeTempDir();
      const spacedDir = path.join(tmp, "D Drive Path");
      fs.mkdirSync(spacedDir, { recursive: true });
      const mockBin = createMockFirebaseBin(spacedDir);
      const stateFile = path.join(tmp, "setup-done");
      const spawnLog = path.join(tmp, "spawn-log.jsonl");
      const fakePkgExe = path.join(spacedDir, "firebase-tools-instant-win.exe");

      // Simulate a @yao-pkg/pkg packaged executable: if PKG_EXECPATH equals the
      // executable path, pkg treats the first arg (--tool:setup-check) as a JS file
      // and fails on stderr with empty stdout, reproducing issue #3432.
      const fixtureScript = path.join(tmp, "mock-pkg-firepit.js");
      fs.writeFileSync(
        fixtureScript,
        `const fs = require("fs");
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
      );

      // Portable preload shim: records the single-executable spawn call, simulates
      // pkg's withPkgEnv() injecting PKG_EXECPATH when undefined, and delegates to
      // Node with the JS fixture instead of executing a shebang .exe directly.
      const pkgHook = path.join(tmp, "pkg-hook.js");
      fs.writeFileSync(
        pkgHook,
        `const cp = require("child_process");
const fs = require("fs");
const origSpawn = cp.spawn;
const fakePkgExe = ${JSON.stringify(fakePkgExe)};
const fixtureScript = ${JSON.stringify(fixtureScript)};
const spawnLog = ${JSON.stringify(spawnLog)};
cp.spawn = function(file, args, options) {
  if (file !== fakePkgExe) {
    return origSpawn.call(cp, file, args, options);
  }
  const spawnArgs = Array.isArray(args) ? args : [];
  const opts = Object.assign({}, Array.isArray(args) ? options : args);
  const env = Object.assign({}, opts.env || process.env);
  fs.appendFileSync(
    spawnLog,
    JSON.stringify({
      file,
      args: spawnArgs,
      shell: opts.shell,
      pkgExecPath: env.PKG_EXECPATH,
    }) + "\\n"
  );
  if (env.PKG_EXECPATH === undefined) {
    env.PKG_EXECPATH = fakePkgExe;
  }
  opts.env = env;
  return origSpawn.call(cp, process.execPath, [fixtureScript, ...spawnArgs], opts);
};
`,
      );

      const res = await runNode(["-r", pkgHook, WELCOME_JS_PATH, fakePkgExe], {
        PKG_EXECPATH: undefined,
      });
      expect(res.stderr).to.not.include("SyntaxError: Unexpected end of JSON input");
      expect(res.stderr).to.not.include("Cannot find module");
      expect(res.code).to.equal(0);
      expect(res.stdout).to.include("You can now use the 'firebase' or 'npm' commands!");

      interface RecordedSpawn {
        file: string;
        args: string[];
        shell?: boolean;
        pkgExecPath?: string;
      }
      const recorded = fs
        .readFileSync(spawnLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as RecordedSpawn);
      expect(recorded).to.have.lengthOf(3);
      for (const entry of recorded) {
        expect(entry.file).to.equal(fakePkgExe);
        expect(entry.shell).to.not.be.true;
        expect(entry.pkgExecPath).to.equal("");
      }
      expect(recorded.map((entry) => entry.args)).to.deep.equal([
        ["--tool:setup-check"],
        ["--tool:force-setup"],
        ["--tool:setup-check"],
      ]);
    });

    const invalidProbeCases: ReadonlyArray<{
      name: string;
      exitCode: number;
      stdout: (mockBin: string) => string;
      stderr?: string;
      expectedStderr: string;
    }> = [
      {
        name: "nonzero exit with empty stdout",
        exitCode: 1,
        stdout: () => "",
        stderr: "simulated startup failure",
        expectedStderr: "simulated startup failure",
      },
      {
        name: "nonzero exit with parseable bins",
        exitCode: 1,
        stdout: (mockBin) => JSON.stringify({ bins: [mockBin] }),
        expectedStderr: "exited with code 1",
      },
      {
        name: "zero exit with empty stdout",
        exitCode: 0,
        stdout: () => "",
        expectedStderr: "Failed to parse Firebase CLI setup check output",
      },
      {
        name: "zero exit with malformed JSON",
        exitCode: 0,
        stdout: () => "{not-json",
        expectedStderr: "Failed to parse Firebase CLI setup check output",
      },
      {
        name: "zero exit with missing bins array",
        exitCode: 0,
        stdout: () => JSON.stringify({}),
        expectedStderr: "missing bins array",
      },
      {
        name: "zero exit with empty first bin path",
        exitCode: 0,
        stdout: () => JSON.stringify({ bins: [""] }),
        expectedStderr: "invalid binary path",
      },
      {
        name: "zero exit with non-string first bin path",
        exitCode: 0,
        stdout: () => JSON.stringify({ bins: [123] }),
        expectedStderr: "invalid binary path",
      },
    ];

    for (const testCase of invalidProbeCases) {
      it(`fails cleanly without invoking setup on --tool:setup-check ${testCase.name}`, async () => {
        const tmp = makeTempDir();
        const mockBin = createMockFirebaseBin(tmp);
        const setupMarker = path.join(tmp, "setup-invoked");
        const failingScript = path.join(tmp, "failing-firepit.js");
        fs.writeFileSync(
          failingScript,
          `const fs = require("fs");
const args = process.argv.slice(2);
if (args.includes("--tool:force-setup")) {
  fs.writeFileSync(${JSON.stringify(setupMarker)}, "called");
  process.exit(0);
}
if (args.includes("--tool:setup-check")) {
  const out = ${JSON.stringify(testCase.stdout(mockBin))};
  const err = ${JSON.stringify(testCase.stderr || "")};
  if (out) process.stdout.write(out);
  if (err) console.error(err);
  process.exit(${testCase.exitCode});
}
`,
        );

        const res = await runNode([WELCOME_JS_PATH, process.execPath, failingScript]);
        expect(res.stderr).to.not.include("SyntaxError");
        expect(res.stderr).to.include(testCase.expectedStderr);
        expect(res.stdout).to.not.include("Setting up environment");
        expect(res.stdout).to.not.include("your CLI is set up");
        expect(fs.existsSync(setupMarker)).to.be.false;
        expect(res.code).to.equal(1);
      });
    }

    it("fails cleanly without invoking setup when --tool:setup-check cannot be spawned", async () => {
      const tmp = makeTempDir();
      const missingExe = path.join(tmp, "does-not-exist-firepit.exe");

      const res = await runNode([WELCOME_JS_PATH, missingExe]);
      expect(res.stderr).to.not.include("SyntaxError");
      expect(res.stderr).to.include("Failed to check Firebase CLI setup");
      expect(res.stdout).to.not.include("Setting up environment");
      expect(res.code).to.equal(1);
    });

    it("fails cleanly without invoking setup when --tool:setup-check is terminated by a signal", async () => {
      const tmp = makeTempDir();
      const setupMarker = path.join(tmp, "setup-invoked");
      const mockFirepit = path.join(tmp, "mock-firepit.js");
      fs.writeFileSync(
        mockFirepit,
        `const fs = require("fs");
const args = process.argv.slice(2);
if (args.includes("--tool:force-setup")) {
  fs.writeFileSync(${JSON.stringify(setupMarker)}, "called");
  process.exit(0);
}
if (args.includes("--tool:setup-check")) {
  process.stdout.write("ready\\n");
  setInterval(() => {}, 1000);
}
`,
      );
      const hook = createKillOnFlagHook(tmp, "--tool:setup-check", "SIGTERM");

      const res = await runNode(["-r", hook, WELCOME_JS_PATH, process.execPath, mockFirepit]);
      expect(res.stderr).to.include("SIGTERM");
      expect(res.stdout).to.not.include("Setting up environment");
      expect(fs.existsSync(setupMarker)).to.be.false;
      expect(res.code).to.equal(1);
    });

    it("reports failure instead of success when --tool:force-setup is terminated by a signal", async () => {
      const tmp = makeTempDir();
      const mockFirepit = path.join(tmp, "mock-firepit.js");
      fs.writeFileSync(
        mockFirepit,
        `const args = process.argv.slice(2);
if (args.includes("--tool:setup-check")) {
  console.log(JSON.stringify({ bins: [] }));
} else if (args.includes("--tool:force-setup")) {
  process.stdout.write("ready\\n");
  setInterval(() => {}, 1000);
}
`,
      );
      const hook = createKillOnFlagHook(tmp, "--tool:force-setup", "SIGTERM");

      const res = await runNode(["-r", hook, WELCOME_JS_PATH, process.execPath, mockFirepit]);
      expect(res.stderr).to.include("SIGTERM");
      expect(res.stdout).to.not.include("your CLI is set up");
      expect(res.code).to.equal(1);
    });

    it("reports credential check failure instead of signed-out when projects:list --json outputs empty stdout", async () => {
      const tmp = makeTempDir();
      const loginMarker = path.join(tmp, "login-invoked");
      const mockBin = path.join(tmp, "mock-firebase.js");
      fs.writeFileSync(
        mockBin,
        `const fs = require("fs");
const args = process.argv.slice(2);
if (args[0] === "projects:list") {
  console.error("simulated cli crash");
  process.exit(1);
} else if (args[0] === "login") {
  fs.writeFileSync(${JSON.stringify(loginMarker)}, "called");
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
      expect(res.stderr).to.include("Failed to check Firebase credentials");
      expect(res.stderr).to.include("simulated cli crash");
      expect(res.stdout).to.not.include("Looks like you're not authenticated");
      expect(fs.existsSync(loginMarker)).to.be.false;
      expect(res.code).to.equal(1);
    });

    it("drains verbose stderr and prompts to log in when projects:list --json reports status error", async () => {
      const tmp = makeTempDir();
      const loginMarker = path.join(tmp, "login-invoked");
      const mockBin = path.join(tmp, "mock-firebase.js");
      fs.writeFileSync(
        mockBin,
        `const fs = require("fs");
const args = process.argv.slice(2);
if (args[0] === "projects:list") {
  process.stderr.write("x".repeat(128 * 1024));
  console.log(JSON.stringify({ status: "error", error: "Failed to authenticate" }));
  process.exit(1);
} else if (args[0] === "login") {
  fs.writeFileSync(${JSON.stringify(loginMarker)}, "called");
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
      expect(res.stdout).to.include("Looks like you're not authenticated");
      expect(fs.existsSync(loginMarker)).to.be.true;
      expect(res.code).to.equal(0);
    });

    it("exits non-zero when firebase login fails", async () => {
      const tmp = makeTempDir();
      const mockBin = path.join(tmp, "mock-firebase.js");
      fs.writeFileSync(
        mockBin,
        `const args = process.argv.slice(2);
if (args[0] === "projects:list") {
  console.log(JSON.stringify({ status: "error", error: "Failed to authenticate" }));
  process.exit(1);
} else if (args[0] === "login") {
  process.exit(2);
}
`,
      );
      const mockFirepit = path.join(tmp, "mock-firepit.js");
      fs.writeFileSync(
        mockFirepit,
        `console.log(JSON.stringify({ bins: [${JSON.stringify(mockBin)}] }));\n`,
      );

      const res = await runNode([WELCOME_JS_PATH, process.execPath, mockFirepit]);
      expect(res.stderr).to.include("Firebase login exited with code 2");
      expect(res.stdout).to.not.include("You can now use the 'firebase' or 'npm' commands!");
      expect(res.code).to.equal(1);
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
      dosify?: (inputPath: string) => string;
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
                const match = /^for %I in \("([^"]*)"\) do echo %~sI$/.exec(args[1] || "");
                const inputPath = match ? match[1] : "";
                const out = opts.dosify ? opts.dosify(inputPath) : inputPath || opts.argv0;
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
            const normalized = p.replace(/\\/g, "/");
            if (opts.findToolExists && normalized.includes("firebase-tools/lib/bin/firebase")) {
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
      const welcomeDosPath = "C:\\snapshot\\My App\\welcome.js";
      const checkDosPath = "C:\\snapshot\\My App\\check.js";
      const { spawnCalls } = await runFirepitVm({
        platform: "win32",
        argv0: exePath,
        dosify: (inputPath) => {
          const normalized = inputPath.replace(/\\/g, "/");
          if (normalized.endsWith("/welcome.js")) return welcomeDosPath;
          if (normalized.endsWith("/check.js")) return checkDosPath;
          return inputPath;
        },
      });

      const verifyCall = spawnCalls.find((c) => c.args.includes("--tool:runtime-check"));
      expect(verifyCall).to.exist;
      if (!verifyCall) return;
      expect(verifyCall.command).to.equal(exePath);
      expect(verifyCall.args).to.deep.equal([checkDosPath, "--tool:runtime-check"]);
      expect(verifyCall.options.shell).to.not.be.true;
      expect(verifyCall.options.env?.PKG_EXECPATH).to.equal("");

      const cmdLaunch = spawnCalls.find((c) => c.command === "cmd" && c.args[0] === "/k");
      expect(cmdLaunch).to.exist;
      if (!cmdLaunch) return;
      expect(cmdLaunch.options.windowsVerbatimArguments).to.be.true;
      expect(cmdLaunch.options.env?.PKG_EXECPATH).to.equal("");
      const expectedCmdLine = [
        `doskey firebase="${exePath}" $*`,
        `doskey npm="${exePath}" is:npm $*`,
        "set prompt=$G",
        `"${exePath}" is:node "${welcomeDosPath}" "${exePath}"`,
      ].join(" & ");
      expect(cmdLaunch.args).to.deep.equal(["/k", `"${expectedCmdLine}"`]);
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
