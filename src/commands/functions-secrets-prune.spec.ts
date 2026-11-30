import { expect } from "chai";
import * as sinon from "sinon";

import * as args from "../deploy/functions/args";
import * as backend from "../deploy/functions/backend";
import * as secrets from "../functions/secrets";
import * as secretManager from "../gcp/secretManager";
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

  it("destroys unused versions in non-interactive mode without --force", async () => {
    await run({ nonInteractive: true });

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
