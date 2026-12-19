import { expect } from "chai";
import * as sinon from "sinon";

import * as args from "../deploy/functions/args";
import { FirebaseError } from "../error";
import * as backend from "../deploy/functions/backend";
import * as secrets from "../functions/secrets";
import * as gcf from "../gcp/cloudfunctions";
import * as gcfV2 from "../gcp/cloudfunctionsv2";
import * as secretManager from "../gcp/secretManager";
import * as prompt from "../prompt";
import * as utils from "../utils";
import { command } from "./functions-secrets-prune";

const PROJECT = "project";

describe("functions:secrets:prune", () => {
  let sandbox: sinon.SinonSandbox;
  let destroySecretVersionStub: sinon.SinonStub;

  // The befores (auth and permission checks) are bound at definition time,
  // so the action is called directly.
  const run = (options: Record<string, unknown>): Promise<unknown> =>
    (command as unknown as { actionFn: (...a: unknown[]) => Promise<unknown> }).actionFn({
      project: PROJECT,
      projectNumber: "12345",
      ...options,
    });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(utils, "logBullet");
    sandbox.stub(utils, "logSuccess");
    sandbox.stub(backend, "existingBackend").callsFake((context: args.Context) => {
      context.unreachableRegions = { gcfV1: [], gcfV2: [], run: [] };
      return Promise.resolve(backend.empty());
    });
    sandbox
      .stub(secrets, "pruneSecrets")
      .resolves([{ projectId: PROJECT, key: "MY_SECRET", secret: "MY_SECRET", version: "1" }]);
    destroySecretVersionStub = sandbox.stub(secretManager, "destroySecretVersion").resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("throws and destroys nothing in non-interactive mode without --force", async () => {
    await expect(run({ nonInteractive: true })).to.be.rejectedWith(
      FirebaseError,
      /--force[\s\S]*firebase functions:secrets:destroy MY_SECRET@1/,
    );

    expect(destroySecretVersionStub).to.not.have.been.called;
  });

  it("throws and destroys nothing without a terminal and without --force", async () => {
    sandbox.stub(prompt, "isNonInteractive").returns(true);

    await expect(run({})).to.be.rejectedWith(FirebaseError, /--force/);

    expect(destroySecretVersionStub).to.not.have.been.called;
  });

  it("does not throw in non-interactive mode when nothing is unused", async () => {
    (secrets.pruneSecrets as sinon.SinonStub).resolves([]);

    await run({ nonInteractive: true });

    expect(destroySecretVersionStub).to.not.have.been.called;
  });

  it("destroys unused versions in non-interactive mode with --force", async () => {
    await run({ nonInteractive: true, force: true });

    expect(destroySecretVersionStub.args).to.deep.equal([[PROJECT, "MY_SECRET", "1"]]);
  });

  it("destroys nothing when a region is unreachable", async () => {
    (backend.existingBackend as sinon.SinonStub).callsFake((context: args.Context) => {
      context.unreachableRegions = { gcfV1: ["us-central1"], gcfV2: [], run: [] };
      return Promise.resolve(backend.empty());
    });

    await expect(run({ force: true })).to.be.rejectedWith(/us-central1/);

    expect(destroySecretVersionStub).to.not.have.been.called;
  });
});

describe("functions:secrets:prune with real pruning", () => {
  let sandbox: sinon.SinonSandbox;
  let destroySecretVersionStub: sinon.SinonStub;

  const run = (): Promise<unknown> =>
    (command as unknown as { actionFn: (...a: unknown[]) => Promise<unknown> }).actionFn({
      project: PROJECT,
      projectNumber: "12345",
      force: true,
    });

  // GCF reports secret projects by number, which pruning must treat as this project.
  function gcfFunction(
    id: string,
    version: string,
    labels: Record<string, string>,
  ): gcf.CloudFunction {
    return {
      name: `projects/${PROJECT}/locations/us-central1/functions/${id}`,
      entryPoint: id,
      runtime: "nodejs20",
      httpsTrigger: {},
      labels,
      secretEnvironmentVariables: [
        { key: "MY_SECRET", projectId: "12345", secret: "MY_SECRET", version },
      ],
    } as unknown as gcf.CloudFunction;
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(utils, "logBullet");
    sandbox.stub(utils, "logSuccess");
    const secret: secretManager.Secret = {
      projectId: PROJECT,
      name: "MY_SECRET",
      labels: { [secretManager.FIREBASE_MANAGED]: "functions" },
      replication: {},
    };
    sandbox.stub(secretManager, "listSecrets").resolves([secret]);
    sandbox.stub(secretManager, "listSecretVersions").resolves(
      ["1", "2", "3"].map((versionId) => ({
        secret,
        versionId,
        state: "ENABLED" as const,
        createTime: "",
      })),
    );
    sandbox.stub(gcf, "listAllFunctions").resolves({
      functions: [
        gcfFunction("firebaseFn", "3", { "deployment-tool": "cli-firebase" }),
        gcfFunction("gcloudFn", "2", {}),
      ],
      unreachable: [],
    });
    sandbox.stub(gcfV2, "listAllFunctions").resolves({ functions: [], unreachable: [] });
    destroySecretVersionStub = sandbox.stub(secretManager, "destroySecretVersion").resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("keeps versions used by functions deployed outside Firebase", async () => {
    await run();

    expect(destroySecretVersionStub.args).to.deep.equal([[PROJECT, "MY_SECRET", "1"]]);
  });
});
