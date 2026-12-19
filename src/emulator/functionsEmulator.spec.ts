import { expect } from "chai";
import * as http from "http";
import * as sinon from "sinon";
import * as supertest from "supertest";

import {
  BackendInfo,
  EmulatableBackend,
  FunctionsEmulator,
  getAllowedEmulatorUIOrigins,
} from "./functionsEmulator";
import { EmulatedTriggerDefinition } from "./functionsEmulatorShared";
import { RuntimeWorkerPool } from "./functionsRuntimeWorker";
import { EmulatorRegistry } from "./registry";
import { Emulators } from "./types";
import { FakeEmulator } from "./testing/fakeEmulator";
import * as track from "../track";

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

describe("FunctionsEmulator multi-codebase debug mode work queues", () => {
  const projectId = "demo-multi-codebase";
  let emu: FunctionsEmulator | undefined;
  let pendingCleanups: Array<() => void> = [];

  function createCodebaseBackend(codebase: string): EmulatableBackend {
    return {
      functionsDir: `/workspace/demo-project/${codebase}`,
      env: {},
      secretEnv: [],
      codebase,
      runtime: "nodejs20",
    };
  }

  function createHttpTrigger(name: string, codebase: string): EmulatedTriggerDefinition {
    return {
      entryPoint: name,
      name,
      id: `us-central1-${name}`,
      region: "us-central1",
      platform: "gcfv2",
      codebase,
      httpsTrigger: {},
    };
  }

  function registerTrigger(
    emulator: FunctionsEmulator,
    name: string,
    backend: EmulatableBackend,
  ): void {
    emulator.addTriggerRecord(createHttpTrigger(name, backend.codebase), {
      backend,
      ignored: false,
    });
  }

  function createDeferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  afterEach(async () => {
    for (const cleanup of pendingCleanups) {
      cleanup();
    }
    pendingCleanups = [];
    sinon.restore();
    if (emu) {
      await emu.stop();
      emu = undefined;
    }
  });

  it("allows an HTTP trigger in one codebase to invoke an HTTP trigger in another codebase in debug mode", async () => {
    sinon.stub(track, "trackEmulator").resolves();
    const apiBackend = createCodebaseBackend("api");
    const workerBackend = createCodebaseBackend("worker");

    emu = new FunctionsEmulator({
      projectId,
      projectDir: "/workspace/demo-project",
      emulatableBackends: [apiBackend, workerBackend],
      debugPort: true,
      verbosity: "QUIET",
      host: "127.0.0.1",
      port: 5001,
    });
    registerTrigger(emu, "api", apiBackend);
    registerTrigger(emu, "worker", workerBackend);

    const app = emu.createHubServer();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    pendingCleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });

    const abortPending = createDeferred();
    pendingCleanups.push(abortPending.resolve);

    sinon.stub(RuntimeWorkerPool.prototype, "readyForWork").returns(true);
    sinon
      .stub(RuntimeWorkerPool.prototype, "submitRequest")
      .callsFake(async (triggerId, _req, resp: http.ServerResponse) => {
        if (triggerId === "us-central1-api") {
          const workerRes = await Promise.race([
            supertest(server).get(`/${projectId}/us-central1/worker`).expect(200),
            abortPending.promise.then(() => undefined),
          ]);
          if (!workerRes) {
            resp.statusCode = 504;
            resp.end("aborted");
            return;
          }
          resp.statusCode = 200;
          resp.end(`api->${workerRes.text}`);
          return;
        }
        if (triggerId === "us-central1-worker") {
          resp.statusCode = 200;
          resp.end("worker-ok");
          return;
        }
        resp.statusCode = 404;
        resp.end("unknown");
      });

    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Cross-codebase request deadlocked in debug mode"));
      }, 500);
      pendingCleanups.push(() => clearTimeout(timer));
    });

    const res = await Promise.race([
      supertest(server).get(`/${projectId}/us-central1/api`).expect(200),
      timeout,
    ]);
    expect(res.text).to.equal("api->worker-ok");
  });

  it("still executes requests within the same codebase sequentially in debug mode", async () => {
    sinon.stub(track, "trackEmulator").resolves();
    const apiBackend = createCodebaseBackend("api");

    emu = new FunctionsEmulator({
      projectId,
      projectDir: "/workspace/demo-project",
      emulatableBackends: [apiBackend],
      debugPort: true,
      verbosity: "QUIET",
      host: "127.0.0.1",
      port: 5001,
    });
    registerTrigger(emu, "apiOne", apiBackend);
    registerTrigger(emu, "apiTwo", apiBackend);

    const app = emu.createHubServer();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    pendingCleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });

    const events: string[] = [];
    const apiOneStarted = createDeferred();
    const releaseApiOne = createDeferred();
    pendingCleanups.push(releaseApiOne.resolve);

    sinon.stub(RuntimeWorkerPool.prototype, "readyForWork").returns(true);
    sinon
      .stub(RuntimeWorkerPool.prototype, "submitRequest")
      .callsFake(async (triggerId, _req, resp: http.ServerResponse) => {
        if (triggerId === "us-central1-apiOne") {
          events.push("apiOne:start");
          apiOneStarted.resolve();
          await releaseApiOne.promise;
          events.push("apiOne:end");
          resp.statusCode = 200;
          resp.end("one");
          return;
        }
        events.push("apiTwo:start");
        resp.statusCode = 200;
        resp.end("two");
      });

    const firstReq = supertest(server)
      .get(`/${projectId}/us-central1/apiOne`)
      .expect(200)
      .then((res) => res);
    await apiOneStarted.promise;

    const secondReq = supertest(server)
      .get(`/${projectId}/us-central1/apiTwo`)
      .expect(200)
      .then((res) => res);
    await new Promise((res) => setTimeout(res, 30));

    expect(events).to.deep.equal(["apiOne:start"]);

    releaseApiOne.resolve();
    const [resOne, resTwo] = await Promise.all([firstReq, secondReq]);
    expect(resOne.text).to.equal("one");
    expect(resTwo.text).to.equal("two");
    expect(events).to.deep.equal(["apiOne:start", "apiOne:end", "apiTwo:start"]);
  });

  it("returns 404 immediately for unknown triggers", async () => {
    const apiBackend = createCodebaseBackend("api");
    emu = new FunctionsEmulator({
      projectId,
      projectDir: "/workspace/demo-project",
      emulatableBackends: [apiBackend],
      debugPort: true,
      verbosity: "QUIET",
      host: "127.0.0.1",
      port: 5001,
    });
    registerTrigger(emu, "api", apiBackend);

    const app = emu.createHubServer();
    await supertest(app).get(`/${projectId}/us-central1/missing`).expect(404);
  });
});
