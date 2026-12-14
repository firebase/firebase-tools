import { expect } from "chai";
import * as sinon from "sinon";

import * as args from "../deploy/functions/args";
import * as backend from "../deploy/functions/backend";
import * as ensureApiEnabled from "../ensureApiEnabled";
import * as gcf from "../gcp/cloudfunctions";
import * as gcfV2 from "../gcp/cloudfunctionsv2";
import * as secrets from "../functions/secrets";
import * as secretManager from "../gcp/secretManager";
import * as utils from "../utils";
import { command } from "./functions-secrets-set";

const PROJECT = "project";
const PROJECT_NUMBER = "12345";
const KEY = "MY_SECRET";

const SECRET: secretManager.Secret = {
  projectId: PROJECT,
  name: KEY,
  labels: { [secretManager.FIREBASE_MANAGED]: "functions" },
  replication: {},
};

function endpointUsing(version: string): backend.Endpoint {
  return {
    id: "fn",
    region: "us-central1",
    project: PROJECT,
    entryPoint: "fn",
    runtime: "nodejs20",
    platform: "gcfv2",
    httpsTrigger: {},
    secretEnvironmentVariables: [{ key: KEY, projectId: PROJECT, secret: KEY, version }],
  };
}

function unused(version: string): secrets.SecretForPruning {
  return { projectId: PROJECT, key: KEY, secret: KEY, version };
}

describe("functions:secrets:set", () => {
  let sandbox: sinon.SinonSandbox;
  let existingBackendStub: sinon.SinonStub;
  let getSecretVersionStub: sinon.SinonStub;
  let pruneSecretsStub: sinon.SinonStub;
  let destroySecretVersionStub: sinon.SinonStub;

  // The befores (auth, API and permission checks) are bound at definition time,
  // so the action is called directly.
  const run = (options: Record<string, unknown> = {}): Promise<unknown> =>
    (command as unknown as { actionFn: (...a: unknown[]) => Promise<unknown> }).actionFn(KEY, {
      project: PROJECT,
      projectNumber: PROJECT_NUMBER,
      force: true,
      ...options,
    });

  function backendLoads(
    ...loads: { endpoints: backend.Endpoint[]; unreachable?: string[] }[]
  ): void {
    loads.forEach(({ endpoints, unreachable }, i) => {
      existingBackendStub.onCall(i).callsFake((context: args.Context) => {
        context.unreachableRegions = { gcfV1: [], gcfV2: unreachable || [], run: [] };
        return Promise.resolve(backend.of(...endpoints));
      });
    });
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(secrets, "ensureValidKey").resolves(KEY);
    sandbox.stub(secrets, "ensureSecret").resolves(SECRET);
    sandbox.stub(utils, "readSecretValue").resolves("value");
    sandbox.stub(utils, "logBullet");
    sandbox.stub(utils, "logSuccess");
    sandbox.stub(utils, "logWarning");
    sandbox.stub(ensureApiEnabled, "check").resolves(true);
    sandbox
      .stub(secretManager, "addVersion")
      .resolves({ secret: SECRET, versionId: "5", state: "ENABLED", createTime: "" });
    getSecretVersionStub = sandbox.stub(secretManager, "getSecretVersion");
    getSecretVersionStub
      .withArgs(PROJECT, KEY, "latest")
      .resolves({ secret: SECRET, versionId: "4", state: "ENABLED", createTime: "" });
    sandbox.stub(secrets, "updateEndpointSecret").callsFake((_, __, e) => Promise.resolve(e));
    existingBackendStub = sandbox.stub(backend, "existingBackend");
    pruneSecretsStub = sandbox.stub(secrets, "pruneSecrets");
    destroySecretVersionStub = sandbox.stub(secretManager, "destroySecretVersion").resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("destroys the version that latest resolved to for functions pinned to latest", async () => {
    backendLoads({ endpoints: [endpointUsing("latest")] }, { endpoints: [endpointUsing("5")] });
    pruneSecretsStub.resolves([unused("3"), unused("4")]);

    await run();

    expect(destroySecretVersionStub.args).to.deep.equal([[PROJECT, KEY, "4"]]);
  });

  it("destroys only the pinned versions the updated functions moved off", async () => {
    backendLoads({ endpoints: [endpointUsing("2")] }, { endpoints: [endpointUsing("5")] });
    pruneSecretsStub.resolves([unused("2"), unused("4")]);

    await run();

    expect(destroySecretVersionStub.args).to.deep.equal([[PROJECT, KEY, "2"]]);
  });

  it("destroys nothing when latest had no version to resolve to", async () => {
    getSecretVersionStub
      .withArgs(PROJECT, KEY, "latest")
      .rejects(Object.assign(new Error("not found"), { status: 404 }));
    backendLoads({ endpoints: [endpointUsing("latest")] }, { endpoints: [endpointUsing("5")] });
    pruneSecretsStub.resolves([unused("4")]);

    await run();

    expect(destroySecretVersionStub).to.not.have.been.called;
  });

  it("still adds the version and destroys nothing when latest cannot be read", async () => {
    getSecretVersionStub
      .withArgs(PROJECT, KEY, "latest")
      .rejects(Object.assign(new Error("permission denied"), { status: 403 }));
    backendLoads({ endpoints: [endpointUsing("latest")] }, { endpoints: [endpointUsing("5")] });
    pruneSecretsStub.resolves([unused("4")]);

    await expect(run()).to.be.fulfilled;

    expect(secretManager.addVersion).to.have.been.calledOnce;
    expect(secrets.updateEndpointSecret).to.have.been.calledOnce;
    expect(destroySecretVersionStub).to.not.have.been.called;
  });

  it("skips destroying, without failing, when a region is unreachable after the update", async () => {
    backendLoads(
      { endpoints: [endpointUsing("2")] },
      { endpoints: [endpointUsing("5")], unreachable: ["europe-west1"] },
    );
    pruneSecretsStub.resolves([unused("2")]);

    await expect(run()).to.be.fulfilled;

    expect(secrets.updateEndpointSecret).to.have.been.calledOnce;
    expect(pruneSecretsStub).to.not.have.been.called;
    expect(destroySecretVersionStub).to.not.have.been.called;
    expect(utils.logWarning).to.have.been.calledWithMatch(/europe-west1/);
  });

  it("still updates reachable functions when a region is unreachable before the update", async () => {
    backendLoads(
      { endpoints: [endpointUsing("2")], unreachable: ["europe-west1"] },
      { endpoints: [endpointUsing("5")] },
    );
    pruneSecretsStub.resolves([unused("2")]);

    await run();

    expect(secrets.updateEndpointSecret).to.have.been.calledOnce;
    expect(utils.logWarning).to.have.been.calledWithMatch(/europe-west1/);
    expect(destroySecretVersionStub.args).to.deep.equal([[PROJECT, KEY, "2"]]);
  });

  it("destroys only versions of the secret in this project", async () => {
    const endpoint = endpointUsing("2");
    endpoint.secretEnvironmentVariables = [
      ...(endpoint.secretEnvironmentVariables || []),
      { key: "OTHER_KEY", projectId: "other-project", secret: KEY, version: "4" },
    ];
    backendLoads({ endpoints: [endpoint] }, { endpoints: [endpointUsing("5")] });
    pruneSecretsStub.resolves([unused("2"), unused("4")]);

    await run();

    expect(destroySecretVersionStub.args).to.deep.equal([[PROJECT, KEY, "2"]]);
  });
});

describe("functions:secrets:set with real pruning", () => {
  let sandbox: sinon.SinonSandbox;
  let listV1Stub: sinon.SinonStub;
  let destroySecretVersionStub: sinon.SinonStub;

  const run = (): Promise<unknown> =>
    (command as unknown as { actionFn: (...a: unknown[]) => Promise<unknown> }).actionFn(KEY, {
      project: PROJECT,
      projectNumber: PROJECT_NUMBER,
      force: true,
    });

  // GCF reports secret projects by number, which pruning must treat as this project.
  function gcfFunction(id: string, version: string): gcf.CloudFunction {
    return {
      name: `projects/${PROJECT}/locations/us-central1/functions/${id}`,
      entryPoint: id,
      runtime: "nodejs20",
      httpsTrigger: {},
      secretEnvironmentVariables: [{ key: KEY, projectId: PROJECT_NUMBER, secret: KEY, version }],
    } as unknown as gcf.CloudFunction;
  }

  function listings(...loads: gcf.CloudFunction[][]): void {
    loads.forEach((functions, i) => listV1Stub.onCall(i).resolves({ functions, unreachable: [] }));
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(secrets, "ensureValidKey").resolves(KEY);
    sandbox.stub(secrets, "ensureSecret").resolves(SECRET);
    sandbox.stub(utils, "readSecretValue").resolves("value");
    sandbox.stub(utils, "logBullet");
    sandbox.stub(utils, "logSuccess");
    sandbox.stub(utils, "logWarning");
    sandbox.stub(ensureApiEnabled, "check").resolves(true);
    sandbox
      .stub(secretManager, "addVersion")
      .resolves({ secret: SECRET, versionId: "5", state: "ENABLED", createTime: "" });
    sandbox
      .stub(secretManager, "getSecretVersion")
      .withArgs(PROJECT, KEY, "latest")
      .resolves({ secret: SECRET, versionId: "4", state: "ENABLED", createTime: "" });
    sandbox.stub(secretManager, "listSecrets").resolves([SECRET]);
    sandbox.stub(secretManager, "listSecretVersions").resolves(
      ["2", "3", "4", "5"].map((versionId) => ({
        secret: SECRET,
        versionId,
        state: "ENABLED" as const,
        createTime: "",
      })),
    );
    sandbox.stub(secrets, "updateEndpointSecret").callsFake((_, __, e) => Promise.resolve(e));
    listV1Stub = sandbox.stub(gcf, "listAllFunctions");
    sandbox.stub(gcfV2, "listAllFunctions").resolves({ functions: [], unreachable: [] });
    destroySecretVersionStub = sandbox.stub(secretManager, "destroySecretVersion").resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("destroys the version the updated functions moved off", async () => {
    listings([gcfFunction("fn", "2")], [gcfFunction("fn", "5")]);

    await run();

    expect(destroySecretVersionStub.args).to.deep.equal([[PROJECT, KEY, "2"]]);
  });

  it("keeps a version a function still uses after the update", async () => {
    listings([gcfFunction("fn", "2")], [gcfFunction("fn", "2")]);

    await run();

    expect(destroySecretVersionStub).to.not.have.been.called;
  });

  it("checks for stale functions against a fresh listing after the update", async () => {
    listings([gcfFunction("fn", "2")], [gcfFunction("fn", "5")]);

    await run();

    expect(listV1Stub).to.have.been.calledTwice;
    expect(utils.logWarning).to.not.have.been.called;
  });
});
