import * as childProcess from "child_process";
import { expect } from "chai";
import { EventEmitter } from "events";
import * as http from "http";
import * as portfinder from "portfinder";
import * as sinon from "sinon";
import { PassThrough } from "stream";
import * as supertest from "supertest";

import {
  BackendInfo,
  EmulatableBackend,
  FunctionsEmulator,
  getAllowedEmulatorUIOrigins,
} from "./functionsEmulator";
import { RuntimeWorkerPool } from "./functionsRuntimeWorker";
import { EmulatorRegistry } from "./registry";
import { Emulators } from "./types";
import { FakeEmulator } from "./testing/fakeEmulator";

describe("FunctionsEmulator /backends CORS and origin enforcement", () => {
  const originalWebHost = process.env.WEB_HOST;
  const originalCodespaceName = process.env.CODESPACE_NAME;
  const originalCodespaceDomain = process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN;

  let emu: FunctionsEmulator | undefined;

  function restoreEnvVar(key: string, value: string | undefined): void {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  function createTestFunctionsEmulator(): FunctionsEmulator {
    const backendFixture: EmulatableBackend = {
      functionsDir: "/workspace/demo-project/functions-src",
      env: { SAMPLE_CONFIG_KEY: "sample-config-value" },
      secretEnv: [],
      codebase: "primary-codebase",
      predefinedTriggers: [
        {
          entryPoint: "helloHttpEntry",
          name: "helloHttpTrigger",
          platform: "gcfv2",
          httpsTrigger: {},
        },
      ],
    };
    return new FunctionsEmulator({
      projectId: "demo-backends-project",
      projectDir: "/workspace/demo-project",
      emulatableBackends: [backendFixture],
      debugPort: false,
      host: "127.0.0.1",
      port: 5001,
    });
  }

  beforeEach(() => {
    delete process.env.WEB_HOST;
    delete process.env.CODESPACE_NAME;
    delete process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN;
  });

  afterEach(async () => {
    restoreEnvVar("WEB_HOST", originalWebHost);
    restoreEnvVar("CODESPACE_NAME", originalCodespaceName);
    restoreEnvVar("GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN", originalCodespaceDomain);
    if (emu) {
      await emu.stop();
      emu = undefined;
    }
    await EmulatorRegistry.stopAll();
  });

  describe("getAllowedEmulatorUIOrigins", () => {
    it("returns an empty array when the Emulator UI is not running", () => {
      expect(getAllowedEmulatorUIOrigins()).to.deep.equal([]);
    });

    it("returns loopback origins matching the running Emulator UI port", async () => {
      const fakeUi = await FakeEmulator.create(Emulators.UI, "127.0.0.1");
      await EmulatorRegistry.start(fakeUi);
      const uiPort = fakeUi.getInfo().port;

      const origins = getAllowedEmulatorUIOrigins();
      expect(origins).to.include(`http://localhost:${uiPort}`);
      expect(origins).to.include(`http://127.0.0.1:${uiPort}`);
      expect(origins).to.include(`http://[::1]:${uiPort}`);
    });

    it("includes forwarded cloud IDE origins when WEB_HOST or Codespaces env vars are set", async () => {
      process.env.WEB_HOST = "workstation.cluster.example.dev";
      process.env.CODESPACE_NAME = "demo-space";
      process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN = "app.github.dev";

      const fakeUi = await FakeEmulator.create(Emulators.UI, "127.0.0.1");
      await EmulatorRegistry.start(fakeUi);
      const uiPort = fakeUi.getInfo().port;

      const origins = getAllowedEmulatorUIOrigins();
      expect(origins).to.include(`https://${uiPort}-workstation.cluster.example.dev`);
      expect(origins).to.include(`https://demo-space-${uiPort}.app.github.dev`);
    });
  });

  describe("GET /backends", () => {
    interface BackendsResponseBody {
      backends?: BackendInfo[];
      message?: string;
    }

    it("allows non-browser requests without an Origin header", async () => {
      emu = createTestFunctionsEmulator();
      const app = emu.createHubServer();

      const res = await supertest(app).get("/backends").expect(200);
      const body = res.body as BackendsResponseBody;
      expect(res.get("access-control-allow-origin")).to.be.undefined;
      expect(body.backends).to.have.lengthOf(1);
      expect(body.backends?.[0].directory).to.equal("/workspace/demo-project/functions-src");
    });

    it("rejects untrusted cross-origin GET and OPTIONS requests when UI is not running", async () => {
      emu = createTestFunctionsEmulator();
      const app = emu.createHubServer();

      const preflightRes = await supertest(app)
        .options("/backends")
        .set("Origin", "https://evil.example.com")
        .set("Access-Control-Request-Method", "GET")
        .expect(403);
      expect(preflightRes.get("access-control-allow-origin")).to.be.undefined;

      const getRes = await supertest(app)
        .get("/backends")
        .set("Origin", "https://evil.example.com")
        .expect(403);
      expect(getRes.get("access-control-allow-origin")).to.be.undefined;
      expect(getRes.body).to.deep.equal({
        message: "/backends cannot be accessed by external callers.",
      });
    });

    it("allows requests from the running Emulator UI origin while rejecting external origins", async () => {
      const fakeUi = await FakeEmulator.create(Emulators.UI, "127.0.0.1");
      await EmulatorRegistry.start(fakeUi);
      const uiOrigin = `http://localhost:${fakeUi.getInfo().port}`;

      emu = createTestFunctionsEmulator();
      const app = emu.createHubServer();

      const preflightRes = await supertest(app)
        .options("/backends")
        .set("Origin", uiOrigin)
        .set("Access-Control-Request-Method", "GET")
        .expect(204);
      expect(preflightRes.get("access-control-allow-origin")).to.equal(uiOrigin);

      const allowedRes = await supertest(app).get("/backends").set("Origin", uiOrigin).expect(200);
      const allowedBody = allowedRes.body as BackendsResponseBody;
      expect(allowedRes.get("access-control-allow-origin")).to.equal(uiOrigin);
      expect(allowedBody.backends).to.have.lengthOf(1);

      const blockedRes = await supertest(app)
        .get("/backends")
        .set("Origin", "https://evil.example.com")
        .expect(403);
      const blockedBody = blockedRes.body as BackendsResponseBody;
      expect(blockedRes.get("access-control-allow-origin")).to.be.undefined;
      expect(blockedBody.backends).to.be.undefined;
    });
  });
});

describe("FunctionsEmulator --inspect-functions with extensions", () => {
  let sandbox: sinon.SinonSandbox;
  let emu: FunctionsEmulator | undefined;

  function createExtensionBackend(instanceId = "storage-resize-images"): EmulatableBackend {
    return {
      functionsDir: `/tmp/${instanceId}/functions`,
      env: {},
      secretEnv: [],
      codebase: instanceId,
      runtime: "nodejs22",
      bin: process.execPath,
      extensionInstanceId: instanceId,
      predefinedTriggers: [
        {
          entryPoint: "generateResizedImage",
          name: `ext-${instanceId}-generateResizedImage`,
          platform: "gcfv2",
          httpsTrigger: {},
        },
      ],
    };
  }

  function createFunctionsBackend(codebase = "default"): EmulatableBackend {
    return {
      functionsDir: `/tmp/${codebase}/functions`,
      env: {},
      secretEnv: [],
      codebase,
      runtime: "nodejs22",
      bin: process.execPath,
      predefinedTriggers: [
        {
          entryPoint: "helloWorld",
          name: "helloWorld",
          platform: "gcfv2",
          httpsTrigger: {},
        },
      ],
    };
  }

  function createEmulator(
    backends: EmulatableBackend[],
    debugPort: number | boolean,
  ): FunctionsEmulator {
    return new FunctionsEmulator({
      projectId: "demo-project",
      projectDir: "/tmp/demo-project",
      emulatableBackends: backends,
      debugPort,
      host: "127.0.0.1",
      port: 5001,
    });
  }

  let origFirepitVersion: string | undefined;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    origFirepitVersion = process.env.FIREPIT_VERSION;
    delete process.env.FIREPIT_VERSION;
  });

  afterEach(async () => {
    if (origFirepitVersion === undefined) {
      delete process.env.FIREPIT_VERSION;
    } else {
      process.env.FIREPIT_VERSION = origFirepitVersion;
    }
    sandbox.restore();
    if (emu) {
      await emu.stop();
      emu = undefined;
    }
    await EmulatorRegistry.stopAll();
  });

  it("allows an explicit debugPort when emulating extensions alongside a single functions codebase", () => {
    const extBackend = createExtensionBackend();
    const fnBackend = createFunctionsBackend();

    expect(() => {
      emu = createEmulator([extBackend, fnBackend], 9229);
    }).to.not.throw();
  });

  it("still rejects an explicit debugPort when multiple non-extension codebases exist alongside extensions", () => {
    const extBackend = createExtensionBackend();
    const fnBackend1 = createFunctionsBackend("default");
    const fnBackend2 = createFunctionsBackend("secondary");

    expect(() => createEmulator([extBackend, fnBackend1, fnBackend2], 9229)).to.throw(
      /Cannot debug on a single port with multiple codebases/,
    );
  });

  it("only enables FUNCTION_DEBUG_MODE env var for non-extension backends", () => {
    const extBackend = createExtensionBackend();
    const fnBackend = createFunctionsBackend();
    emu = createEmulator([extBackend, fnBackend], true);

    expect(emu.getRuntimeEnvs(extBackend).FUNCTION_DEBUG_MODE).to.be.undefined;
    expect(emu.getRuntimeEnvs(fnBackend).FUNCTION_DEBUG_MODE).to.equal("true");
  });

  it("attaches the default debug port 9229 to the functions codebase and not to extensions", async () => {
    const extBackend = createExtensionBackend();
    const fnBackend = createFunctionsBackend();
    emu = createEmulator([extBackend, fnBackend], true);

    const portStub = sandbox.stub(portfinder, "getPortPromise");
    portStub.onFirstCall().resolves(9229);
    portStub.onSecondCall().resolves(9230);

    const fakeChild = new EventEmitter() as childProcess.ChildProcess;
    fakeChild.stdout = new PassThrough();
    fakeChild.stderr = new PassThrough();
    const spawnStub = sandbox.stub(childProcess, "spawn").returns(fakeChild);

    await emu.startNode(extBackend, {});
    await emu.startNode(fnBackend, {});

    expect(portStub.calledOnceWithExactly({ port: 9229 })).to.be.true;
    const extSpawnArgs = spawnStub.firstCall.args[1] as string[];
    const fnSpawnArgs = spawnStub.secondCall.args[1] as string[];
    expect(extSpawnArgs.some((arg) => arg.startsWith("--inspect="))).to.be.false;
    expect(fnSpawnArgs).to.include("--inspect=127.0.0.1:9229");
  });

  it("attaches an explicit debug port only to the functions codebase", async () => {
    const extBackend = createExtensionBackend();
    const fnBackend = createFunctionsBackend();
    emu = createEmulator([extBackend, fnBackend], 9235);

    const portStub = sandbox.stub(portfinder, "getPortPromise");
    const fakeChild = new EventEmitter() as childProcess.ChildProcess;
    fakeChild.stdout = new PassThrough();
    fakeChild.stderr = new PassThrough();
    const spawnStub = sandbox.stub(childProcess, "spawn").returns(fakeChild);

    await emu.startNode(extBackend, {});
    await emu.startNode(fnBackend, {});

    expect(portStub.called).to.be.false;
    const extSpawnArgs = spawnStub.firstCall.args[1] as string[];
    const fnSpawnArgs = spawnStub.secondCall.args[1] as string[];
    expect(extSpawnArgs.some((arg) => arg.startsWith("--inspect="))).to.be.false;
    expect(fnSpawnArgs).to.include("--inspect=127.0.0.1:9235");
  });

  it("eagerly starts debug runtimes only for non-extension backends in loadTriggers", async () => {
    const extBackend = createExtensionBackend();
    const fnBackend = createFunctionsBackend();
    emu = createEmulator([extBackend, fnBackend], true);

    sandbox
      .stub(EmulatorRegistry, "getInfo")
      .withArgs(Emulators.FUNCTIONS)
      .returns({ name: Emulators.FUNCTIONS, host: "127.0.0.1", port: 5001 });
    const startRuntimeStub = sandbox.stub(emu, "startRuntime").resolves();

    await emu.loadTriggers(extBackend, true);
    expect(startRuntimeStub.called).to.be.false;

    await emu.loadTriggers(fnBackend, true);
    expect(startRuntimeStub.calledOnceWithExactly(fnBackend)).to.be.true;
  });

  it("passes debugBundle on HTTPS requests only for non-extension backends", async () => {
    const extBackend = createExtensionBackend();
    const fnBackend = createFunctionsBackend();
    emu = createEmulator([extBackend, fnBackend], true);

    sandbox
      .stub(EmulatorRegistry, "getInfo")
      .withArgs(Emulators.FUNCTIONS)
      .returns({ name: Emulators.FUNCTIONS, host: "127.0.0.1", port: 5001 });
    sandbox.stub(emu, "startRuntime").resolves();
    await emu.loadTriggers(extBackend, true);
    await emu.loadTriggers(fnBackend, true);

    sandbox.stub(RuntimeWorkerPool.prototype, "readyForWork").returns(true);
    const submitStub = sandbox
      .stub(RuntimeWorkerPool.prototype, "submitRequest")
      .callsFake((_triggerId, _req, resp: http.ServerResponse) => {
        resp.statusCode = 200;
        resp.end("ok");
        return Promise.resolve();
      });

    const app = emu.createHubServer();
    await supertest(app)
      .post("/demo-project/us-central1/ext-storage-resize-images-generateResizedImage")
      .send({})
      .expect(200);
    await supertest(app).post("/demo-project/us-central1/helloWorld").send({}).expect(200);

    expect(submitStub.callCount).to.equal(2);
    const extDebugBundle = submitStub.firstCall.args[4];
    const fnDebugBundle = submitStub.secondCall.args[4];
    expect(extDebugBundle).to.be.undefined;
    expect(fnDebugBundle).to.deep.equal({
      functionTarget: "helloWorld",
      functionSignature: "http",
    });
  });

  it("isolates worker pools and triggers when an extension instance ID matches a functions codebase name", async () => {
    const extBackend = createExtensionBackend("default");
    const fnBackend = createFunctionsBackend("default");
    emu = createEmulator([extBackend, fnBackend], 9229);

    sandbox
      .stub(EmulatorRegistry, "getInfo")
      .withArgs(Emulators.FUNCTIONS)
      .returns({ name: Emulators.FUNCTIONS, host: "127.0.0.1", port: 5001 });
    sandbox.stub(emu, "startRuntime").resolves();
    await emu.loadTriggers(extBackend, true);
    await emu.loadTriggers(fnBackend, true);

    sandbox.stub(RuntimeWorkerPool.prototype, "readyForWork").returns(true);
    const selectedPools: RuntimeWorkerPool[] = [];
    const submitStub = sandbox
      .stub(RuntimeWorkerPool.prototype, "submitRequest")
      .callsFake(function (this: RuntimeWorkerPool, _triggerId, _req, resp: http.ServerResponse) {
        selectedPools.push(this);
        resp.statusCode = 200;
        resp.end("ok");
        return Promise.resolve();
      });

    const app = emu.createHubServer();
    await supertest(app).post("/demo-project/us-central1/helloWorld").send({}).expect(200);
    await supertest(app)
      .post("/demo-project/us-central1/ext-default-generateResizedImage")
      .send({})
      .expect(200);

    expect(submitStub.callCount).to.equal(2);
    expect(selectedPools[0]).to.not.equal(selectedPools[1]);
    expect(submitStub.firstCall.args[4]).to.deep.equal({
      functionTarget: "helloWorld",
      functionSignature: "http",
    });
    expect(submitStub.secondCall.args[4]).to.be.undefined;
  });
});
