import { expect } from "chai";
import * as sinon from "sinon";
import { deploy } from "./deploy";
import * as deployModule from "../../../deploy";
import { FirebaseError } from "../../../error";
import * as experiments from "../../../experiments";
import { errNoDefaultSite } from "../../../getDefaultHostingSite";
import * as hostingApi from "../../../hosting/api";
import * as requireHostingSiteModule from "../../../requireHostingSite";
import { jobTracker } from "../../util/jobs";
import { FirebaseMcpServer } from "../../../mcp";
import { McpContext } from "../../types";
import { RC } from "../../../rc";
import { Config } from "../../../config";
import { FirebaseConfig } from "../../../firebaseConfig";

describe("deploy tool", () => {
  let sandbox: sinon.SinonSandbox;
  let coreDeployStub: sinon.SinonStub;
  let ensureApiEnabledStub: sinon.SinonStub;
  let requireHostingSiteStub: sinon.SinonStub;
  let server: FirebaseMcpServer;
  let clock: sinon.SinonFakeTimers;
  let prevDirectCloudRun: boolean;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    prevDirectCloudRun = experiments.isEnabled("directcloudrun");
    experiments.setEnabled("directcloudrun", false);
    clock = sandbox.useFakeTimers({ now: 1_700_000_000_000, shouldAdvanceTime: false });
    coreDeployStub = sandbox.stub(deployModule, "deploy").resolves();
    ensureApiEnabledStub = sandbox.stub(hostingApi, "ensureApiEnabled").resolves();
    requireHostingSiteStub = sandbox
      .stub(requireHostingSiteModule, "requireHostingSite")
      .callsFake((options: { site?: string }) => {
        if (!options.site) {
          options.site = "default-site";
        }
        return Promise.resolve();
      });
    server = new FirebaseMcpServer({ projectRoot: "/test-dir" });
    server.cachedProjectDir = "/test-dir";
  });

  afterEach(() => {
    experiments.setEnabled("directcloudrun", prevDirectCloudRun);
    sandbox.restore();
  });

  const flushBackground = async (): Promise<void> => {
    await clock.tickAsync(0);
  };

  const mockContext = (
    baseOptions: Record<string, unknown> = {},
    configData: FirebaseConfig = {
      hosting: { public: "public" },
      firestore: { rules: "firestore.rules" },
      dataconnect: { source: "dataconnect" },
    },
  ): McpContext => {
    const rc = new RC(undefined, { projects: { default: "test-project" } });
    const config = new Config(configData, { cwd: "/test-dir" });
    sandbox.stub(server, "resolveOptions").resolves(baseOptions);

    return {
      projectId: "test-project",
      host: server,
      accountEmail: "test@example.com",
      rc,
      config,
      firebaseCliCommand: "firebase",
      isBillingEnabled: true,
    };
  };

  it("should resolve base options and pass them to coreDeploy", async () => {
    const fakeUser = { email: "test@example.com" };
    const fakeTokens = { refresh_token: "fake_refresh_token" };
    const ctx = mockContext({
      user: fakeUser,
      tokens: fakeTokens,
      projectRoot: "/test-dir",
      cwd: "/test-dir",
    });

    const result = await deploy.fn({ only: "dataconnect" }, ctx);

    expect(result.structuredContent).to.have.property("jobId");
    expect((result.structuredContent as { message: string }).message).to.equal(
      "Deployment started",
    );

    await flushBackground();

    expect(coreDeployStub.calledOnce).to.be.true;
    expect(requireHostingSiteStub.called).to.be.false;
    const [targets, options] = coreDeployStub.firstCall.args as [string[], Record<string, unknown>];
    expect(targets).to.deep.equal(["dataconnect"]);
    expect(options).to.include({
      project: "test-project",
      projectId: "test-project",
      only: "dataconnect",
      nonInteractive: true,
      projectRoot: "/test-dir",
      cwd: "/test-dir",
    });
    expect(options["user"]).to.deep.equal(fakeUser);
    expect(options["tokens"]).to.deep.equal(fakeTokens);
  });

  it("should deploy only targets configured in firebase.json when only is omitted", async () => {
    const ctx = mockContext(
      {},
      { firestore: { rules: "firestore.rules" }, dataconnect: { source: "dataconnect" } },
    );

    await deploy.fn({}, ctx);
    await flushBackground();

    expect(coreDeployStub.calledOnce).to.be.true;
    const [targets] = coreDeployStub.firstCall.args as [string[]];
    expect(targets).to.have.members(["firestore", "dataconnect"]);
  });

  it("should support whitespace-trimmed and colon-scoped only filters", async () => {
    const ctx = mockContext();

    await deploy.fn({ only: " firestore:rules , hosting " }, ctx);
    await flushBackground();

    expect(coreDeployStub.calledOnce).to.be.true;
    const [targets, options] = coreDeployStub.firstCall.args as [string[], Record<string, unknown>];
    expect(targets).to.have.members(["firestore", "hosting"]);
    expect(options["only"]).to.equal("firestore:rules,hosting");
  });

  it("should reject unknown deploy targets without creating a job", async () => {
    const createJobSpy = sandbox.spy(jobTracker, "createJob");
    const ctx = mockContext();

    await expect(deploy.fn({ only: "hosting,invalid_target,firestore" }, ctx)).to.be.rejectedWith(
      '"invalid_target" is not a valid deploy target',
    );
    await expect(deploy.fn({ only: "hostng" }, ctx)).to.be.rejectedWith(
      '"hostng" is not a valid deploy target',
    );
    expect(createJobSpy.called).to.be.false;
    expect(coreDeployStub.called).to.be.false;
  });

  it("should reject whitespace-only or comma-only only values without creating a job", async () => {
    const createJobSpy = sandbox.spy(jobTracker, "createJob");
    const ctx = mockContext();

    for (const malformed of [",", " ", " , , "]) {
      await expect(deploy.fn({ only: malformed }, ctx)).to.be.rejectedWith(
        FirebaseError,
        /`only` does not contain any deploy targets/,
      );
    }
    expect(createJobSpy.called).to.be.false;
    expect(coreDeployStub.called).to.be.false;
  });

  it("should reject when only matches no target configured in firebase.json", async () => {
    const createJobSpy = sandbox.spy(jobTracker, "createJob");
    const ctx = mockContext({}, { hosting: { public: "public" } });

    await expect(deploy.fn({ only: "firestore" }, ctx)).to.be.rejectedWith(
      /No targets in firebase\.json match '--only firestore'/,
    );
    expect(createJobSpy.called).to.be.false;
    expect(coreDeployStub.called).to.be.false;
  });

  it("should require the directcloudrun experiment when deploying run", async () => {
    const createJobSpy = sandbox.spy(jobTracker, "createJob");
    const ctx = mockContext({}, { run: { services: [] } } as unknown as FirebaseConfig);

    await expect(deploy.fn({ only: "run" }, ctx)).to.be.rejectedWith(/directcloudrun/);
    expect(createJobSpy.called).to.be.false;

    experiments.setEnabled("directcloudrun", true);
    await deploy.fn({ only: "run" }, ctx);
    await flushBackground();
    expect(coreDeployStub.calledOnce).to.be.true;
    expect(coreDeployStub.firstCall.args[0]).to.deep.equal(["run"]);
  });

  it("should resolve the default hosting site before deploying hosting", async () => {
    const ctx = mockContext({}, { hosting: { public: "public" } });

    await deploy.fn({ only: "hosting" }, ctx);
    await flushBackground();

    expect(ensureApiEnabledStub.calledOnceWithExactly("test-project")).to.be.true;
    expect(requireHostingSiteStub.calledOnce).to.be.true;
    expect(coreDeployStub.calledOnce).to.be.true;
    sinon.assert.callOrder(ensureApiEnabledStub, requireHostingSiteStub, coreDeployStub);
    const [, options] = coreDeployStub.firstCall.args as [string[], Record<string, unknown>];
    expect(options["site"]).to.equal("default-site");
  });

  it("should track job failure on a 403 error from requireHostingSite", async () => {
    const permErr = new FirebaseError("Missing hosting permissions", {
      original: new FirebaseError("Forbidden", { status: 403 }),
    });
    requireHostingSiteStub.rejects(permErr);
    const updateJobSpy = sandbox.spy(jobTracker, "updateJob");
    const ctx = mockContext({}, { hosting: { public: "public" } });

    const result = await deploy.fn({ only: "hosting" }, ctx);
    const jobId = (result.structuredContent as { jobId: string }).jobId;
    await flushBackground();

    expect(coreDeployStub.called).to.be.false;
    expect(
      updateJobSpy.calledWith(jobId, {
        status: "failed",
        error: "Missing hosting permissions",
      }),
    ).to.be.true;
  });

  it("should log non-403 requireHostingSite failures and continue deploying explicit sites", async () => {
    requireHostingSiteStub.rejects(
      new FirebaseError("Service unavailable", {
        original: new FirebaseError("Backend 503", { status: 503 }),
      }),
    );
    const addLogSpy = sandbox.spy(jobTracker, "addLog");
    const ctx = mockContext({}, { hosting: { public: "public", site: "explicit-site" } });

    const result = await deploy.fn({ only: "hosting" }, ctx);
    const jobId = (result.structuredContent as { jobId: string }).jobId;
    await flushBackground();

    expect(coreDeployStub.calledOnce).to.be.true;
    expect(
      addLogSpy.calledWith(
        jobId,
        "Could not look up the default Hosting site: Service unavailable",
      ),
    ).to.be.true;
  });

  it("should track job failure when no default hosting site exists", async () => {
    requireHostingSiteStub.rejects(errNoDefaultSite);
    const updateJobSpy = sandbox.spy(jobTracker, "updateJob");
    const ctx = mockContext({}, { hosting: { public: "public" } });

    const result = await deploy.fn({ only: "hosting" }, ctx);
    const jobId = (result.structuredContent as { jobId: string }).jobId;
    await flushBackground();

    expect(coreDeployStub.called).to.be.false;
    expect(
      updateJobSpy.calledWith(jobId, {
        status: "failed",
        error:
          "Unable to deploy to Hosting as there is no Hosting site. Use `firebase hosting:sites:create` to create a site.",
      }),
    ).to.be.true;
  });

  it("should track job failure when coreDeploy fails", async () => {
    coreDeployStub.rejects(new Error("Deploy error"));
    const updateJobSpy = sandbox.spy(jobTracker, "updateJob");
    const ctx = mockContext();

    const result = await deploy.fn({ only: "hosting" }, ctx);
    const jobId = (result.structuredContent as { jobId: string }).jobId;

    await flushBackground();

    expect(updateJobSpy.calledWith(jobId, { status: "failed", error: "Deploy error" })).to.be.true;
  });

  it("should not create a job if resolveOptions fails", async () => {
    const createJobSpy = sandbox.spy(jobTracker, "createJob");
    const rc = new RC(undefined, { projects: { default: "test-project" } });
    const config = new Config({}, { cwd: "/test-dir" });
    sandbox.stub(server, "resolveOptions").rejects(new Error("Config resolution error"));

    const ctx: McpContext = {
      projectId: "test-project",
      host: server,
      accountEmail: "test@example.com",
      rc,
      config,
      firebaseCliCommand: "firebase",
      isBillingEnabled: true,
    };

    await expect(deploy.fn({ only: "hosting" }, ctx)).to.be.rejectedWith("Config resolution error");
    expect(createJobSpy.called).to.be.false;
  });
});
