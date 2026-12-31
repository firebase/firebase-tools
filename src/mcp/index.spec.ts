import { expect } from "chai";
import * as sinon from "sinon";
import * as crossSpawn from "cross-spawn";
import { FirebaseMcpServer } from "./index";
import * as requireAuthModule from "../requireAuth";
import * as trackModule from "../track";
import * as availabilityModule from "./util/availability";
import { ServerTool } from "./tool";

describe("FirebaseMcpServer.getAuthenticatedUser", () => {
  let server: FirebaseMcpServer;
  let requireAuthStub: sinon.SinonStub;

  beforeEach(() => {
    // Mock the methods that may cause hanging BEFORE creating the instance
    sinon.stub(FirebaseMcpServer.prototype, "detectProjectRoot").resolves("/test/project");
    sinon.stub(FirebaseMcpServer.prototype, "detectActiveFeatures").resolves([]);

    server = new FirebaseMcpServer({});

    // Mock the resolveOptions method to avoid dependency issues
    sinon.stub(server, "resolveOptions").resolves({});

    requireAuthStub = sinon.stub(requireAuthModule, "requireAuth");
  });

  afterEach(() => {
    sinon.restore();
  });

  it("should return email when authenticated user is present", async () => {
    const testEmail = "test@example.com";
    requireAuthStub.resolves(testEmail);

    const result = await server.getAuthenticatedUser();

    expect(result).to.equal(testEmail);
    expect(requireAuthStub.calledOnce).to.be.true;
  });

  it("should return null when no user and skipAutoAuth is true", async () => {
    requireAuthStub.resolves(null);

    const result = await server.getAuthenticatedUser(true);

    expect(result).to.be.null;
    expect(requireAuthStub.calledOnce).to.be.true;
  });

  it("should return 'Application Default Credentials' when no user and skipAutoAuth is false", async () => {
    requireAuthStub.resolves(null);

    const result = await server.getAuthenticatedUser(false);

    expect(result).to.equal("Application Default Credentials");
    expect(requireAuthStub.calledOnce).to.be.true;
  });

  it("should return null when requireAuth throws an error", async () => {
    requireAuthStub.rejects(new Error("Auth failed"));

    const result = await server.getAuthenticatedUser();

    expect(result).to.be.null;
    expect(requireAuthStub.calledOnce).to.be.true;
  });
});

describe("FirebaseMcpServer.mcpCallTool", () => {
  let server: FirebaseMcpServer;
  let toolFn: sinon.SinonStub;

  beforeEach(() => {
    sinon.stub(FirebaseMcpServer.prototype, "detectProjectRoot").resolves("/test/project");
    sinon.stub(FirebaseMcpServer.prototype, "detectActiveFeatures").resolves([]);
    sinon.stub(trackModule, "trackGA4").resolves();

    server = new FirebaseMcpServer({});
    server.clientInfo = { name: "test-client", version: "0.0.0" };

    sinon.stub(server, "getProjectId").resolves(undefined);
    sinon.stub(server, "getAuthenticatedUser").resolves(null);
    sinon.stub(server as any, "safeCheckBillingEnabled").resolves(false);
    sinon.stub(server as any, "_createMcpContext").returns({});

    toolFn = sinon.stub().resolves({ content: [{ type: "text", text: "ok" }] });
    sinon.stub(server, "getTool").resolves({
      mcp: {
        name: "test_tool",
        inputSchema: {},
        _meta: { optionalProjectDir: true },
      },
      fn: toolFn,
      isAvailable: async () => true,
    } as ServerTool);
  });

  afterEach(() => {
    sinon.restore();
  });

  // Locks in the normalization of missing `request.params.arguments` to `{}`.
  // Clients are allowed to omit `arguments` for tools with no required inputs;
  // without this guard, the tool would receive `undefined` and crash on access.
  it("passes `{}` to the tool when the client omits arguments", async () => {
    const result = await server.mcpCallTool({
      method: "tools/call",
      params: { name: "test_tool" },
    } as any);

    expect(toolFn.calledOnce).to.be.true;
    expect(toolFn.firstCall.args[0]).to.deep.equal({});
    expect(result).to.deep.equal({ content: [{ type: "text", text: "ok" }] });
  });

  it("passes provided arguments through unchanged", async () => {
    await server.mcpCallTool({
      method: "tools/call",
      params: { name: "test_tool", arguments: { foo: "bar" } },
    } as any);

    expect(toolFn.firstCall.args[0]).to.deep.equal({ foo: "bar" });
  });
});

describe("FirebaseMcpServer lifecycle", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("does not trigger project setup or feature detection on construction", () => {
    const setupSpy = sinon.spy(FirebaseMcpServer.prototype, "detectProjectSetup");
    const rootSpy = sinon.spy(FirebaseMcpServer.prototype, "detectProjectRoot");
    const featuresSpy = sinon.spy(FirebaseMcpServer.prototype, "detectActiveFeatures");

    new FirebaseMcpServer({});

    expect(setupSpy.called).to.be.false;
    expect(rootSpy.called).to.be.false;
    expect(featuresSpy.called).to.be.false;
  });

  it("triggers project setup when start() is called", async () => {
    const server = new FirebaseMcpServer({});
    const setupStub = sinon.stub(server, "detectProjectSetup").resolves();
    const connectStub = sinon.stub(server.server, "connect").resolves();

    await server.start();

    expect(setupStub.calledOnce).to.be.true;
    expect(connectStub.calledOnce).to.be.true;
  });

  it("catches and logs a rejected detectProjectSetup() on start() without an unhandled rejection", async () => {
    const server = new FirebaseMcpServer({});
    const setupStub = sinon.stub(server, "detectProjectSetup").rejects(new Error("setup failure"));
    sinon.stub(server.server, "connect").resolves();
    const errorSpy = sinon.spy();
    sinon.stub(server, "logger").get(() => ({
      debug: sinon.stub(),
      info: sinon.stub(),
      notice: sinon.stub(),
      warning: sinon.stub(),
      error: errorSpy,
      critical: sinon.stub(),
      alert: sinon.stub(),
      emergency: sinon.stub(),
    }));

    await server.start();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(setupStub.calledOnce).to.be.true;
    expect(errorSpy.calledOnce).to.be.true;
    expect(errorSpy.firstCall.args[0]).to.equal("Failed to detect project setup: setup failure");
  });
});

describe("FirebaseMcpServer.mcpReadResource", () => {
  let server: FirebaseMcpServer;

  beforeEach(() => {
    sinon.stub(FirebaseMcpServer.prototype, "detectProjectRoot").resolves("/test/project");
    sinon.stub(FirebaseMcpServer.prototype, "detectActiveFeatures").resolves([]);
    sinon.stub(trackModule, "trackGA4").resolves();

    server = new FirebaseMcpServer({ activeFeatures: ["core"] });
    server.clientInfo = { name: "test-client", version: "0.0.0" };
    sinon.stub(server, "getProjectId").resolves(undefined);
    sinon.stub(server, "getAuthenticatedUser").resolves(null);
    sinon.stub(server as any, "safeCheckBillingEnabled").resolves(false);
  });

  afterEach(() => {
    sinon.restore();
  });

  it("uses 'firebase' in resource instructions and caches command across calls when CLI is present", async () => {
    const syncStub = sinon.stub(crossSpawn, "sync").returns({
      status: 0,
      stdout: Buffer.from("15.34.0"),
      stderr: Buffer.from(""),
      output: [],
      pid: 1234,
      signal: null,
    });

    const res1 = await server.mcpReadResource({
      method: "resources/read",
      params: { uri: "firebase://guides/init/backend" },
    });
    const content1 = res1.contents[0];
    expect("text" in content1).to.be.true;
    if ("text" in content1) {
      expect(content1.text).to.include("'firebase deploy --non-interactive'");
    }
    expect(syncStub.calledOnce).to.be.true;
    expect(syncStub.firstCall.args).to.deep.equal([
      "firebase",
      ["--version"],
      { timeout: 2000, stdio: "ignore" },
    ]);

    // Subsequent calls on the same server instance should reuse the cached command
    const res2 = await server.mcpReadResource({
      method: "resources/read",
      params: { uri: "firebase://guides/init/backend" },
    });
    const content2 = res2.contents[0];
    expect("text" in content2).to.be.true;
    if ("text" in content2) {
      expect(content2.text).to.include("'firebase deploy --non-interactive'");
    }
    expect(syncStub.calledOnce).to.be.true;
  });

  it("falls back to 'npx firebase-tools@latest' in resource instructions when CLI check fails", async () => {
    const err = new Error("spawn firebase ENOENT");
    (err as any).code = "ENOENT";
    sinon.stub(crossSpawn, "sync").returns({
      error: err,
      status: null,
      stdout: Buffer.from(""),
      stderr: Buffer.from(""),
      output: [],
      pid: 0,
      signal: null,
    });

    const res = await server.mcpReadResource({
      method: "resources/read",
      params: { uri: "firebase://guides/init/backend" },
    });
    const content = res.contents[0];
    expect("text" in content).to.be.true;
    if ("text" in content) {
      expect(content.text).to.include("'npx firebase-tools@latest deploy --non-interactive'");
    }
  });
});

describe("FirebaseMcpServer prompts", () => {
  let server: FirebaseMcpServer;

  beforeEach(() => {
    sinon.stub(FirebaseMcpServer.prototype, "detectProjectRoot").resolves("/test/project");
    sinon.stub(FirebaseMcpServer.prototype, "detectActiveFeatures").resolves([]);
    sinon.stub(trackModule, "trackGA4").resolves();
    sinon.stub(crossSpawn, "sync").returns({
      status: 0,
      stdout: Buffer.from("16.0.0"),
      stderr: Buffer.from(""),
      output: [],
      pid: 1234,
      signal: null,
    });

    server = new FirebaseMcpServer({ activeFeatures: ["crashlytics"] });
    server.clientInfo = { name: "test-client", version: "0.0.0" };
    sinon.stub(server, "getProjectId").resolves(undefined);
    sinon.stub(server as any, "safeCheckBillingEnabled").resolves(false);
  });

  afterEach(() => {
    sinon.restore();
  });

  it("lists crashlytics:connect when crashlytics is active", async () => {
    sinon.stub(server, "getAuthenticatedUser").resolves(null);

    const res = await server.mcpListPrompts();
    expect(res.prompts.map((p) => p.name)).to.deep.equal(["crashlytics:connect"]);
  });

  it("returns crashlytics:connect prompt instructions when logged in", async () => {
    sinon.stub(server, "getAuthenticatedUser").resolves("dev@example.com");

    const res = await server.mcpGetPrompt({
      method: "prompts/get",
      params: { name: "crashlytics:connect" },
    });
    const content = res.messages[0].content;
    expect(content.type).to.equal("text");
    if (content.type === "text") {
      expect(content.text).to.include("dev@example.com");
      expect(content.text).to.include("firebase://guides/crashlytics/reports");
    }
  });

  it("throws when requesting a removed or unknown prompt", async () => {
    sinon.stub(server, "getAuthenticatedUser").resolves(null);

    await expect(
      server.mcpGetPrompt({
        method: "prompts/get",
        params: { name: "firebase:deploy" },
      }),
    ).to.be.rejectedWith("Prompt 'firebase:deploy' could not be found.");
  });
});

describe("FirebaseMcpServer.detectActiveFeatures deduplication", () => {
  beforeEach(() => {
    sinon.stub(crossSpawn, "sync").returns({
      status: 0,
      stdout: Buffer.from("16.0.1"),
      stderr: Buffer.from(""),
      output: [],
      pid: 1234,
      signal: null,
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  it("coalesces concurrent calls and memoizes the result", async () => {
    const server = new FirebaseMcpServer({ projectRoot: "/test/project" });
    server.cachedProjectDir = "/test/project";
    const getProjectIdStub = sinon.stub(server, "getProjectId").resolves(undefined);
    sinon.stub(server, "getAuthenticatedUser").resolves(null);
    let resolveCheck!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveCheck = resolve;
    });
    sinon
      .stub(availabilityModule, "getDefaultFeatureAvailabilityCheck")
      .callsFake((feature) => async () => {
        await gate;
        return feature === "core";
      });

    const p1 = server.detectActiveFeatures();
    const p2 = server.detectActiveFeatures();
    resolveCheck();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).to.deep.equal(["core"]);
    expect(r2).to.deep.equal(["core"]);
    expect(getProjectIdStub.calledOnce).to.be.true;

    // Memoized result is reused on subsequent calls.
    const r3 = await server.detectActiveFeatures();
    expect(r3).to.deep.equal(["core"]);
    expect(getProjectIdStub.calledOnce).to.be.true;
  });

  it("discards a stale in-flight scan when setProjectRoot is called without clearing the newer scan", async () => {
    const server = new FirebaseMcpServer({ projectRoot: "/project-a" });
    server.cachedProjectDir = "/project-a";
    sinon.stub(server, "getProjectId").resolves(undefined);
    sinon.stub(server, "getAuthenticatedUser").resolves(null);
    sinon.stub(server, "updateStoredClientConfig").returns({});
    sinon.stub(server.server, "sendToolListChanged").resolves();
    sinon.stub(server.server, "sendPromptListChanged").resolves();

    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let resolveFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });
    let coreCallCount = 0;
    sinon
      .stub(availabilityModule, "getDefaultFeatureAvailabilityCheck")
      .callsFake((feature) => async () => {
        if (feature === "core") {
          const callIndex = ++coreCallCount;
          if (callIndex === 1) {
            markFirstStarted();
          }
          await (callIndex === 1 ? firstGate : secondGate);
          return callIndex === 2;
        }
        return false;
      });

    const stalePromise = server.detectActiveFeatures();
    await firstStarted;
    server.setProjectRoot("/project-b");
    const freshPromise = server.detectActiveFeatures();

    // Wait for the stale scan to settle while the fresh scan is still in flight.
    resolveFirst();
    expect(await stalePromise).to.deep.equal([]);
    expect(server.detectedFeatures).to.be.undefined;

    // A third caller must join the still-running fresh scan instead of starting a duplicate.
    const joinedPromise = server.detectActiveFeatures();
    resolveSecond();
    expect(await Promise.all([freshPromise, joinedPromise])).to.deep.equal([["core"], ["core"]]);
    expect(coreCallCount).to.equal(2);
    expect(server.detectedFeatures).to.deep.equal(["core"]);
  });

  it("clears the in-flight promise on failure so the next call retries", async () => {
    const server = new FirebaseMcpServer({ projectRoot: "/test/project" });
    server.cachedProjectDir = "/test/project";
    const getProjectIdStub = sinon.stub(server, "getProjectId");
    getProjectIdStub.onFirstCall().rejects(new Error("transient failure"));
    getProjectIdStub.onSecondCall().resolves(undefined);
    sinon.stub(server, "getAuthenticatedUser").resolves(null);
    sinon.stub(availabilityModule, "getDefaultFeatureAvailabilityCheck").returns(async () => false);

    await expect(server.detectActiveFeatures()).to.be.rejectedWith("transient failure");
    expect(await server.detectActiveFeatures()).to.deep.equal([]);
    expect(getProjectIdStub.calledTwice).to.be.true;
  });
});
