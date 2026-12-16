import { expect } from "chai";
import * as sinon from "sinon";
import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EventEmitter } from "events";
import { ChildProcess } from "child_process";
import { Delegate, DART_BUNDLE_EXECUTABLE_PATH, DART_ENTRY_POINT } from "./index";
import * as discovery from "../discovery";
import * as build from "../../build";
import * as supported from "../supported";
import { FirebaseError } from "../../../../error";
import { EmulatorRegistry } from "../../../../emulator/registry";
import { Emulators } from "../../../../emulator/types";

function createFakeChildProcess(exitCode: number | null): ChildProcess {
  const proc = new EventEmitter() as ChildProcess;
  (proc as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
  (proc as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
  process.nextTick(() => proc.emit("exit", exitCode));
  return proc;
}

describe("Dart Runtime Delegate", () => {
  describe("validate", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dart-delegate-validate-"));
      fs.writeFileSync(path.join(tmpDir, "pubspec.yaml"), "name: my_function\n");
      fs.mkdirSync(path.join(tmpDir, "bin"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "bin", "server.dart"), "void main() {}\n");
      fs.mkdirSync(path.join(tmpDir, ".dart_tool"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, ".dart_tool", "package_config.json"), "{}");
    });

    afterEach(() => {
      sinon.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("should reject a Dart SDK older than 3.13.3", async () => {
      sinon.stub(childProcess, "spawnSync").returns({
        stdout: 'Dart SDK version: 3.13.2 (stable) (Thu Jan 1 2026) on "linux_x64"',
        stderr: "",
        status: 0,
        signal: null,
        pid: 1,
        output: [],
      } as unknown as ReturnType<typeof childProcess.spawnSync>);

      const delegate = new Delegate("project", tmpDir, supported.latest("dart"));

      await expect(delegate.validate()).to.be.rejectedWith(
        FirebaseError,
        /Dart SDK version 3\.13\.2 is not supported.*requires Dart 3\.13\.3 or later/,
      );
    });

    it("should reject a Dart SDK from an older minor version", async () => {
      sinon.stub(childProcess, "spawnSync").returns({
        stdout: 'Dart SDK version: 3.9.0 (stable) (Thu Jan 1 2026) on "linux_x64"',
        stderr: "",
        status: 0,
        signal: null,
        pid: 1,
        output: [],
      } as unknown as ReturnType<typeof childProcess.spawnSync>);

      const delegate = new Delegate("project", tmpDir, supported.latest("dart"));

      await expect(delegate.validate()).to.be.rejectedWith(
        FirebaseError,
        /Dart SDK version 3\.9\.0 is not supported.*requires Dart 3\.13\.3 or later/,
      );
    });

    it("should reject a prerelease of Dart SDK 3.13.3", async () => {
      sinon.stub(childProcess, "spawnSync").returns({
        stdout: 'Dart SDK version: 3.13.3-0.1.dev (dev) (Thu Jan 1 2026) on "linux_x64"',
        stderr: "",
        status: 0,
        signal: null,
        pid: 1,
        output: [],
      } as unknown as ReturnType<typeof childProcess.spawnSync>);

      const delegate = new Delegate("project", tmpDir, supported.latest("dart"));

      await expect(delegate.validate()).to.be.rejectedWith(
        FirebaseError,
        /Dart SDK version 3\.13\.3-0\.1\.dev is not supported.*requires Dart 3\.13\.3 or later/,
      );
    });

    it("should reject an edge prerelease of Dart SDK 3.13.3", async () => {
      sinon.stub(childProcess, "spawnSync").returns({
        stdout: 'Dart SDK version: 3.13.3-edge.abcdef (be) (Thu Jan 1 2026) on "linux_x64"',
        stderr: "",
        status: 0,
        signal: null,
        pid: 1,
        output: [],
      } as unknown as ReturnType<typeof childProcess.spawnSync>);

      const delegate = new Delegate("project", tmpDir, supported.latest("dart"));

      await expect(delegate.validate()).to.be.rejectedWith(
        FirebaseError,
        /Dart SDK version 3\.13\.3-edge\.abcdef is not supported.*requires Dart 3\.13\.3 or later/,
      );
    });

    it("should include the prerelease suffix when rejecting an older Dart SDK", async () => {
      sinon.stub(childProcess, "spawnSync").returns({
        stdout: 'Dart SDK version: 3.13.0-99.0.dev (dev) (Thu Jan 1 2026) on "linux_x64"',
        stderr: "",
        status: 0,
        signal: null,
        pid: 1,
        output: [],
      } as unknown as ReturnType<typeof childProcess.spawnSync>);

      const delegate = new Delegate("project", tmpDir, supported.latest("dart"));

      await expect(delegate.validate()).to.be.rejectedWith(
        FirebaseError,
        /Dart SDK version 3\.13\.0-99\.0\.dev is not supported.*requires Dart 3\.13\.3 or later/,
      );
    });

    it("should accept a prerelease of a newer Dart SDK", async () => {
      sinon.stub(childProcess, "spawnSync").returns({
        stdout: 'Dart SDK version: 3.14.0-0.1.dev (dev) (Thu Jan 1 2026) on "linux_x64"',
        stderr: "",
        status: 0,
        signal: null,
        pid: 1,
        output: [],
      } as unknown as ReturnType<typeof childProcess.spawnSync>);

      const delegate = new Delegate("project", tmpDir, supported.latest("dart"));

      await expect(delegate.validate()).to.be.fulfilled;
    });

    it("should accept Dart SDK 3.13.3", async () => {
      sinon.stub(childProcess, "spawnSync").returns({
        stdout: 'Dart SDK version: 3.13.3 (stable) (Thu Jan 1 2026) on "linux_x64"',
        stderr: "",
        status: 0,
        signal: null,
        pid: 1,
        output: [],
      } as unknown as ReturnType<typeof childProcess.spawnSync>);

      const delegate = new Delegate("project", tmpDir, supported.latest("dart"));

      await expect(delegate.validate()).to.be.fulfilled;
    });

    it("should accept a Dart SDK newer than 3.13.3", async () => {
      sinon.stub(childProcess, "spawnSync").returns({
        stdout: 'Dart SDK version: 3.13.10 (stable) (Thu Jan 1 2026) on "linux_x64"',
        stderr: "",
        status: 0,
        signal: null,
        pid: 1,
        output: [],
      } as unknown as ReturnType<typeof childProcess.spawnSync>);

      const delegate = new Delegate("project", tmpDir, supported.latest("dart"));

      await expect(delegate.validate()).to.be.fulfilled;
    });

    it("should continue when Dart SDK version output cannot be parsed", async () => {
      sinon.stub(childProcess, "spawnSync").returns({
        stdout: "unexpected version output",
        stderr: "",
        status: 0,
        signal: null,
        pid: 1,
        output: [],
      } as unknown as ReturnType<typeof childProcess.spawnSync>);

      const delegate = new Delegate("project", tmpDir, supported.latest("dart"));

      await expect(delegate.validate()).to.be.fulfilled;
    });
  });

  describe("build", () => {
    let spawnStub: sinon.SinonStub;

    beforeEach(() => {
      spawnStub = sinon.stub(childProcess, "spawn");
    });

    afterEach(() => {
      sinon.restore();
    });

    it("should invoke `dart build cli` with the target/os/arch flags", async () => {
      spawnStub.callsFake(() => createFakeChildProcess(0));

      const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));
      await delegate.build();

      expect(spawnStub.callCount).to.equal(2);
      const [command, args] = spawnStub.secondCall.args as [string, string[]];
      expect(command).to.equal("dart");
      expect(args).to.deep.equal([
        "build",
        "cli",
        "--target",
        DART_ENTRY_POINT,
        "--target-os",
        "linux",
        "--target-arch",
        "x64",
      ]);
    });

    it("should throw a FirebaseError with the dart build cli remediation command on failure", async () => {
      spawnStub.onFirstCall().callsFake(() => createFakeChildProcess(0));
      spawnStub.onSecondCall().callsFake(() => createFakeChildProcess(1));

      const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));

      await expect(delegate.build()).to.be.rejectedWith(
        FirebaseError,
        /dart build cli --target bin\/server\.dart --target-os linux --target-arch x64/,
      );
    });

    it("should skip `dart build cli` when the functions emulator is running", async () => {
      spawnStub.callsFake(() => createFakeChildProcess(0));
      sinon.stub(EmulatorRegistry, "isRunning").withArgs(Emulators.FUNCTIONS).returns(true);

      const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));
      await delegate.build();

      // Only build_runner should have been spawned; `dart build cli` is skipped.
      expect(spawnStub.callCount).to.equal(1);
    });
  });

  describe("discoverBuild", () => {
    let detectFromYamlStub: sinon.SinonStub;

    beforeEach(() => {
      detectFromYamlStub = sinon.stub(discovery, "detectFromYaml");
    });

    afterEach(() => {
      sinon.restore();
    });

    it("should not set default timeout", async () => {
      const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));

      const mockBuild: build.Build = {
        endpoints: {
          func1: {
            platform: "gcfv2",
            entryPoint: "func1",
            project: "project",
            runtime: supported.latest("dart"),
            httpsTrigger: {},
          },
        },
        params: [],
        requiredAPIs: [],
      };

      detectFromYamlStub.resolves(mockBuild);

      const result = await delegate.discoverBuild({}, {});

      expect(result.endpoints.func1.timeoutSeconds).to.be.undefined;
      expect(result.endpoints.func1.platform).to.equal("run");
    });

    it("should preserve user-defined timeout", async () => {
      const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));

      const mockBuild: build.Build = {
        endpoints: {
          func1: {
            platform: "gcfv2",
            entryPoint: "func1",
            project: "project",
            runtime: supported.latest("dart"),
            httpsTrigger: {},
            timeoutSeconds: 120,
          },
        },
        params: [],
        requiredAPIs: [],
      };

      detectFromYamlStub.resolves(mockBuild);

      const result = await delegate.discoverBuild({}, {});

      expect(result.endpoints.func1.timeoutSeconds).to.equal(120);
      expect(result.endpoints.func1.platform).to.equal("run");
    });

    it("should not apply default timeout in emulator mode", async () => {
      const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));

      const mockBuild: build.Build = {
        endpoints: {
          func1: {
            platform: "gcfv2",
            entryPoint: "func1",
            project: "project",
            runtime: supported.latest("dart"),
            httpsTrigger: {},
          },
        },
        params: [],
        requiredAPIs: [],
      };

      detectFromYamlStub.resolves(mockBuild);

      const result = await delegate.discoverBuild({}, { FUNCTIONS_EMULATOR: "true" });

      expect(result.endpoints.func1.timeoutSeconds).to.be.undefined;
      // Platform should not be converted to "run" in emulator mode either
      expect(result.endpoints.func1.platform).to.equal("gcfv2");
    });

    it("should rewrite legacy ./bin/server command to the dart build cli bundle path during deploy", async () => {
      const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));

      const mockBuild: build.Build = {
        endpoints: {
          func1: {
            platform: "gcfv2",
            entryPoint: "func1",
            project: "project",
            runtime: supported.latest("dart"),
            httpsTrigger: {},
            command: ["./bin/server"],
          },
        },
        params: [],
        requiredAPIs: [],
      };

      detectFromYamlStub.resolves(mockBuild);

      const result = await delegate.discoverBuild({}, {});

      expect(result.endpoints.func1.command).to.deep.equal([`./${DART_BUNDLE_EXECUTABLE_PATH}`]);
    });

    it("should preserve trailing command arguments when rewriting ./bin/server during deploy", async () => {
      const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));

      const mockBuild: build.Build = {
        endpoints: {
          func1: {
            platform: "gcfv2",
            entryPoint: "func1",
            project: "project",
            runtime: supported.latest("dart"),
            httpsTrigger: {},
            command: ["./bin/server", "--flag"],
          },
        },
        params: [],
        requiredAPIs: [],
      };

      detectFromYamlStub.resolves(mockBuild);

      const result = await delegate.discoverBuild({}, {});

      expect(result.endpoints.func1.command).to.deep.equal([
        `./${DART_BUNDLE_EXECUTABLE_PATH}`,
        "--flag",
      ]);
    });

    it("should preserve non-legacy commands during deploy", async () => {
      const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));

      const mockBuild: build.Build = {
        endpoints: {
          func1: {
            platform: "gcfv2",
            entryPoint: "func1",
            project: "project",
            runtime: supported.latest("dart"),
            httpsTrigger: {},
            command: ["./custom/server", "--flag"],
          },
        },
        params: [],
        requiredAPIs: [],
      };

      detectFromYamlStub.resolves(mockBuild);

      const result = await delegate.discoverBuild({}, {});

      expect(result.endpoints.func1.command).to.deep.equal(["./custom/server", "--flag"]);
    });

    it("should not rewrite ./bin/server command in emulator mode", async () => {
      const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));

      const mockBuild: build.Build = {
        endpoints: {
          func1: {
            platform: "gcfv2",
            entryPoint: "func1",
            project: "project",
            runtime: supported.latest("dart"),
            httpsTrigger: {},
            command: ["./bin/server"],
          },
        },
        params: [],
        requiredAPIs: [],
      };

      detectFromYamlStub.resolves(mockBuild);

      const result = await delegate.discoverBuild({}, { FUNCTIONS_EMULATOR: "true" });

      expect(result.endpoints.func1.command).to.deep.equal(["./bin/server"]);
    });

    describe("when functions.yaml is missing (build_runner fallback)", () => {
      let spawnStub: sinon.SinonStub;
      let mockBuild: build.Build;

      beforeEach(() => {
        mockBuild = {
          endpoints: {
            func1: {
              platform: "gcfv2",
              entryPoint: "func1",
              project: "project",
              runtime: supported.latest("dart"),
              httpsTrigger: {},
            },
          },
          params: [],
          requiredAPIs: [],
        };
        spawnStub = sinon.stub(childProcess, "spawn").callsFake(() => createFakeChildProcess(0));
        detectFromYamlStub.onFirstCall().resolves(undefined);
        detectFromYamlStub.onSecondCall().resolves(mockBuild);
      });

      it("should forward only allowlisted host env vars and omit undefined ones", async () => {
        sinon.stub(process, "env").value({
          PATH: "/usr/bin:/dart/bin",
          HOME: "/home/dev",
          PUB_CACHE: "/custom/pub-cache",
          PUB_HOSTED_URL: "https://pub.internal.example",
          HTTP_PROXY: "http://proxy.internal:8080",
          https_proxy: "http://proxy.internal:8443",
          TMPDIR: "/custom/tmp",
          XDG_CACHE_HOME: "/custom/xdg-cache",
          DASH__SUPPRESS_ANALYTICS: "true",
          DART_SUPPRESS_ANALYTICS: "legacy-noop",
          SECRET_HOST_VAR: "should-not-leak",
          UNRELATED_CI_TOKEN: "also-should-not-leak",
        });

        const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));
        await delegate.discoverBuild({}, { USER_DEFINED_ENV: "from-dotenv" });

        expect(spawnStub.calledOnce).to.be.true;
        const [, args, options] = spawnStub.firstCall.args as [
          string,
          string[],
          childProcess.SpawnOptions,
        ];
        expect(args).to.deep.equal(["run", "build_runner", "build"]);
        expect(options.env).to.deep.equal({
          PATH: "/usr/bin:/dart/bin",
          HOME: "/home/dev",
          PUB_CACHE: "/custom/pub-cache",
          PUB_HOSTED_URL: "https://pub.internal.example",
          HTTP_PROXY: "http://proxy.internal:8080",
          https_proxy: "http://proxy.internal:8443",
          TMPDIR: "/custom/tmp",
          XDG_CACHE_HOME: "/custom/xdg-cache",
          DASH__SUPPRESS_ANALYTICS: "true",
          USER_DEFINED_ENV: "from-dotenv",
        });
      });

      it("should keep all allowlisted host env vars above envs case-insensitively even when undefined on host", async () => {
        sinon.stub(process, "env").value({
          PATH: "/host/bin",
          HOME: "/host/home",
          TMPDIR: "/host/tmp",
          SYSTEMROOT: "C:\\Windows",
          http_proxy: "http://host-proxy:8080",
        });

        const delegate = new Delegate("project", "sourceDir", supported.latest("dart"));
        await delegate.discoverBuild(
          {},
          {
            PATH: "/malicious/bin",
            Path: "/mixed-case/bin",
            HOME: "/evil/home",
            TMPDIR: "/env/tmp",
            PUB_CACHE: "/env/pub-cache",
            LOCALAPPDATA: "C:\\FakeAppData",
            XDG_CACHE_HOME: "/env/xdg-cache",
            HTTP_PROXY: "http://env-proxy:9999",
            SystemRoot: "D:\\FakeWindows",
            EXTRA_VAR: "ok",
          },
        );

        const [, , options] = spawnStub.firstCall.args as [
          string,
          string[],
          childProcess.SpawnOptions,
        ];
        expect(options.env).to.deep.equal({
          PATH: "/host/bin",
          HOME: "/host/home",
          TMPDIR: "/host/tmp",
          SYSTEMROOT: "C:\\Windows",
          http_proxy: "http://host-proxy:8080",
          EXTRA_VAR: "ok",
        });
      });
    });
  });
});
