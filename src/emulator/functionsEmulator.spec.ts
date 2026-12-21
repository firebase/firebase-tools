import { expect } from "chai";
import { ChildProcess } from "child_process";
import { EventEmitter } from "events";
import * as sinon from "sinon";
import * as supertest from "supertest";

import {
  BackendInfo,
  EmulatableBackend,
  FunctionsEmulator,
  FunctionsRuntimeInstance,
  IPCConn,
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

describe("FunctionsEmulator concurrency and maxInstances", () => {
  let emu: FunctionsEmulator | undefined;
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(async () => {
    sandbox.restore();
    if (emu) {
      await emu.stop();
      emu = undefined;
    }
  });

  function createFakeRuntime(): FunctionsRuntimeInstance {
    const events = new EventEmitter();
    const proc = new EventEmitter() as ChildProcess;
    proc.kill = () => {
      proc.emit("exit");
      return true;
    };
    return {
      process: proc,
      events,
      cwd: "/workspace/demo-project/functions-src",
      conn: new IPCConn("/tmp/fake.sock"),
    };
  }

  it("reuses a single worker up to concurrency and does not starve other triggers when maxInstances is saturated", async () => {
    const testBackend: EmulatableBackend = {
      functionsDir: "/workspace/demo-project/functions-src",
      env: {},
      secretEnv: [],
      codebase: "default",
    };
    emu = new FunctionsEmulator({
      projectId: "demo-project",
      projectDir: "/workspace/demo-project",
      emulatableBackends: [testBackend],
      verbosity: "QUIET",
      debugPort: false,
    });
    emu.setTriggersForTesting(
      [
        {
          id: "us-central1-limited",
          name: "limited",
          entryPoint: "limited",
          region: "us-central1",
          platform: "gcfv2",
          codebase: "default",
          httpsTrigger: {},
          concurrency: 2,
          maxInstances: 1,
        },
        {
          id: "us-central1-other",
          name: "other",
          entryPoint: "other",
          region: "us-central1",
          platform: "gcfv2",
          codebase: "default",
          httpsTrigger: {},
        },
      ],
      testBackend,
    );

    const startCounts: Record<string, number> = {};
    const pendingRequests: Record<string, Array<() => void>> = {
      "us-central1-limited": [],
      "us-central1-other": [],
    };
    const pool = (emu as unknown as { workerPools: Record<string, RuntimeWorkerPool> }).workerPools
      .default;

    sandbox.stub(emu, "startRuntime").callsFake((b, trigger) => {
      const id = trigger?.id || "unknown";
      startCounts[id] = (startCounts[id] || 0) + 1;
      const worker = pool.addWorker(trigger, createFakeRuntime(), {});
      sandbox.stub(worker, "request").callsFake((_req, resp, _body, _debug, slotReserved) => {
        if (!slotReserved) {
          worker.reserveSlot();
        }
        return new Promise<void>((resolve) => {
          pendingRequests[id].push(() => {
            resp.statusCode = 200;
            resp.end(`${id}-ok`);
            worker.releaseSlot();
            resolve();
          });
        });
      });
      worker.readyForWork();
      return Promise.resolve(worker);
    });

    const app = emu.createHubServer();

    try {
      // Fire 3 concurrent requests to "limited" (concurrency=2, maxInstances=1)
      const limitedReq1 = supertest(app)
        .get("/demo-project/us-central1/limited")
        .expect(200, "us-central1-limited-ok")
        .then((r) => r);
      const limitedReq2 = supertest(app)
        .get("/demo-project/us-central1/limited")
        .expect(200, "us-central1-limited-ok")
        .then((r) => r);
      const limitedReq3 = supertest(app)
        .get("/demo-project/us-central1/limited")
        .expect(200, "us-central1-limited-ok")
        .then((r) => r);

      // Wait for the first 2 to start on the single worker
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(startCounts["us-central1-limited"]).to.equal(1);
      expect(pendingRequests["us-central1-limited"]).to.have.lengthOf(2);

      // While the 3rd "limited" request is queued, "other" should still execute immediately
      const otherReq = supertest(app)
        .get("/demo-project/us-central1/other")
        .expect(200, "us-central1-other-ok")
        .then((r) => r);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(startCounts["us-central1-other"]).to.equal(1);
      expect(pendingRequests["us-central1-other"]).to.have.lengthOf(1);
      pendingRequests["us-central1-other"].shift()?.();
      await otherReq;

      // Complete first "limited" request -> 3rd "limited" request runs on the same single worker
      pendingRequests["us-central1-limited"].shift()?.();
      await limitedReq1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(startCounts["us-central1-limited"]).to.equal(1);
      expect(pendingRequests["us-central1-limited"]).to.have.lengthOf(2);

      pendingRequests["us-central1-limited"].shift()?.();
      pendingRequests["us-central1-limited"].shift()?.();
      await Promise.all([limitedReq2, limitedReq3]);
    } finally {
      for (const queue of Object.values(pendingRequests)) {
        while (queue.length > 0) {
          queue.shift()?.();
        }
      }
    }
  });
});
