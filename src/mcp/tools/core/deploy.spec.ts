import { expect } from "chai";
import * as sinon from "sinon";
import { deploy } from "./deploy";
import * as deployModule from "../../../deploy";
import * as experiments from "../../../experiments";
import * as getDefaultHostingSiteModule from "../../../getDefaultHostingSite";
import { FirebaseError } from "../../../error";
import { jobTracker } from "../../util/jobs";
import { FirebaseMcpServer } from "../../../mcp";
import { McpContext } from "../../types";
import { RC } from "../../../rc";
import { Config } from "../../../config";

describe("deploy tool", () => {
  let sandbox: sinon.SinonSandbox;
  let coreDeployStub: sinon.SinonStub;
  let server: FirebaseMcpServer;

  const BACKGROUND_POLL_INTERVAL_MS = 5;
  const BACKGROUND_POLL_ATTEMPTS = 100;
  const BACKGROUND_FALLBACK_DELAY_MS = 50;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    coreDeployStub = sandbox.stub(deployModule, "deploy").resolves();
    server = new FirebaseMcpServer({ projectRoot: "/test-dir" });
    server.cachedProjectDir = "/test-dir";
  });

  afterEach(() => {
    sandbox.restore();
  });

  const mockContext = (
    baseOptions: Record<string, unknown> = {},
    firebaseJson: Record<string, unknown> = {},
  ): McpContext => {
    const rc = new RC(undefined, { projects: { default: "test-project" } });
    const config = new Config(firebaseJson, { cwd: "/test-dir" });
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

  const waitForBackgroundTask = async (jobId?: string): Promise<void> => {
    if (jobId) {
      for (let i = 0; i < BACKGROUND_POLL_ATTEMPTS; i++) {
        const job = jobTracker.getJob(jobId);
        if (job && job.status !== "running") {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, BACKGROUND_POLL_INTERVAL_MS));
      }
    }
    await new Promise((resolve) => setTimeout(resolve, BACKGROUND_FALLBACK_DELAY_MS));
  };

  const backgroundJobId = (result: { structuredContent?: Record<string, unknown> }): string =>
    (result.structuredContent as { jobId: string }).jobId;

  const expectRejection = async (promise: Promise<unknown>): Promise<Error> => {
    try {
      await promise;
    } catch (e: unknown) {
      return e instanceof Error ? e : new Error(String(e));
    }
    throw new Error("Expected promise to reject");
  };

  it("should resolve base options and pass them to coreDeploy", async () => {
    const fakeUser = { email: "test@example.com" };
    const fakeTokens = { refresh_token: "fake_refresh_token" };
    const ctx = mockContext(
      {
        user: fakeUser,
        tokens: fakeTokens,
        projectRoot: "/test-dir",
        cwd: "/test-dir",
      },
      { dataconnect: {} },
    );

    const result = await deploy.fn({ only: "dataconnect" }, ctx);

    expect(result.structuredContent).to.have.property("jobId");
    expect((result.structuredContent as { message: string }).message).to.equal(
      "Deployment started",
    );

    // Wait for the background task to execute
    await waitForBackgroundTask(backgroundJobId(result));

    expect(coreDeployStub.calledOnce).to.be.true;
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

  it("should deploy only the targets configured in firebase.json when only is omitted", async () => {
    const ctx = mockContext(
      {},
      { firestore: { rules: "firestore.rules" }, storage: { rules: "storage.rules" } },
    );

    const result = await deploy.fn({}, ctx);

    await waitForBackgroundTask(backgroundJobId(result));

    expect(coreDeployStub.calledOnce).to.be.true;
    const [targets, options] = coreDeployStub.firstCall.args as [string[], Record<string, unknown>];
    expect(targets).to.deep.equal(["storage", "firestore"]);
    expect(options["only"]).to.equal("");
  });

  it("should support ailogic and run now that the target list comes from VALID_DEPLOY_TARGETS", async () => {
    const assertEnabledStub = sandbox.stub(experiments, "assertEnabled");
    const ctx = mockContext({}, { ailogic: {}, run: {} });

    const result = await deploy.fn({}, ctx);

    await waitForBackgroundTask(backgroundJobId(result));

    expect(assertEnabledStub.calledOnceWith("directcloudrun", "deploy Cloud Run services")).to.be
      .true;
    const [targets] = coreDeployStub.firstCall.args as [string[]];
    expect(targets).to.deep.equal(["ailogic", "run"]);
  });

  it("should reject run deploys when the directcloudrun experiment is not enabled", async () => {
    sandbox
      .stub(experiments, "assertEnabled")
      .throws(new FirebaseError("Cannot deploy Cloud Run services (directcloudrun)"));
    const createJobSpy = sandbox.spy(jobTracker, "createJob");
    const ctx = mockContext({}, { run: {} });

    const err = await expectRejection(deploy.fn({}, ctx));

    expect(err.message).to.contain("directcloudrun");
    expect(createJobSpy.called).to.be.false;
    expect(coreDeployStub.called).to.be.false;
  });

  it("should pass colon filters in only through to coreDeploy", async () => {
    const ctx = mockContext({}, { functions: {} });

    const result = await deploy.fn({ only: "functions:group1.func1,functions:group2.func2" }, ctx);

    await waitForBackgroundTask(backgroundJobId(result));

    const [targets, options] = coreDeployStub.firstCall.args as [string[], Record<string, unknown>];
    expect(targets).to.deep.equal(["functions"]);
    expect(options["only"]).to.equal("functions:group1.func1,functions:group2.func2");
  });

  it("should reject an unknown target in only", async () => {
    const createJobSpy = sandbox.spy(jobTracker, "createJob");
    const ctx = mockContext({}, { hosting: {}, firestore: {} });

    const err = await expectRejection(deploy.fn({ only: "hosting,invalid_target,firestore" }, ctx));

    expect(err.message).to.contain('"invalid_target" is not a valid deploy target');
    expect(createJobSpy.called).to.be.false;
    expect(coreDeployStub.called).to.be.false;
  });

  it("should reject instead of starting a job when only matches nothing in firebase.json", async () => {
    const createJobSpy = sandbox.spy(jobTracker, "createJob");
    const ctx = mockContext({}, { hosting: {} });

    const err = await expectRejection(deploy.fn({ only: "firestore" }, ctx));

    expect(err.message).to.contain("No targets in firebase.json match '--only firestore'");
    expect(createJobSpy.called).to.be.false;
    expect(coreDeployStub.called).to.be.false;
  });

  it("should fill in the default hosting site for a hosting config without a site", async () => {
    const getDefaultSiteStub = sandbox
      .stub(getDefaultHostingSiteModule, "getDefaultHostingSite")
      .resolves("test-project-site");
    const ctx = mockContext({}, { hosting: { public: "public" } });

    const result = await deploy.fn({}, ctx);

    await waitForBackgroundTask(backgroundJobId(result));

    expect(getDefaultSiteStub.calledOnce).to.be.true;
    expect(getDefaultSiteStub.firstCall.args[0]).to.include({
      project: "test-project",
      projectId: "test-project",
    });
    const [targets, options] = coreDeployStub.firstCall.args as [string[], Record<string, unknown>];
    expect(targets).to.deep.equal(["hosting"]);
    expect(options["site"]).to.equal("test-project-site");
  });

  it("should reject when hosting is configured but the project has no default site", async () => {
    sandbox
      .stub(getDefaultHostingSiteModule, "getDefaultHostingSite")
      .rejects(getDefaultHostingSiteModule.errNoDefaultSite);
    const createJobSpy = sandbox.spy(jobTracker, "createJob");
    const ctx = mockContext({}, { hosting: { public: "public" } });

    const err = await expectRejection(deploy.fn({}, ctx));

    expect(err.message).to.contain("Unable to deploy to Hosting as there is no Hosting site");
    expect(createJobSpy.called).to.be.false;
    expect(coreDeployStub.called).to.be.false;
  });

  it("should track job failure when coreDeploy fails", async () => {
    coreDeployStub.rejects(new Error("Deploy error"));
    const updateJobSpy = sandbox.spy(jobTracker, "updateJob");
    const ctx = mockContext({ site: "test-site" }, { hosting: {} });

    const result = await deploy.fn({ only: "hosting" }, ctx);
    const jobId = backgroundJobId(result);

    await waitForBackgroundTask(jobId);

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

    let err: Error | undefined;
    try {
      await deploy.fn({ only: "hosting" }, ctx);
    } catch (e: unknown) {
      err = e instanceof Error ? e : new Error(String(e));
    }

    expect(err).to.exist;
    expect(err?.message).to.equal("Config resolution error");
    expect(createJobSpy.called).to.be.false;
  });
});
