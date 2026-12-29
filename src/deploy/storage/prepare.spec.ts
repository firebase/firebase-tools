import { expect } from "chai";
import * as sinon from "sinon";

import { Config } from "../../config";
import { DeployOptions } from "..";
import { FirebaseError } from "../../error";
import * as gcp from "../../gcp";
import { RC } from "../../rc";
import { RulesDeploy } from "../../rulesDeploy";
import prepare, { StorageRuleConfig } from "./prepare";

interface StoragePrepareContext {
  projectId: string;
  storage?: {
    rules: StorageRuleConfig[];
    rulesConfigsToDeploy: StorageRuleConfig[];
    rulesDeploy: RulesDeploy;
  };
}

describe("storage.prepare", () => {
  let sandbox: sinon.SinonSandbox;
  let getDefaultBucketStub: sinon.SinonStub;
  let addFileStub: sinon.SinonStub;
  let compileStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    getDefaultBucketStub = sandbox.stub(gcp.storage, "getDefaultBucket").resolves("default-bucket");
    addFileStub = sandbox.stub(RulesDeploy.prototype, "addFile").returns();
    compileStub = sandbox.stub(RulesDeploy.prototype, "compile").resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  function makeOptions(
    storageConfig: StorageRuleConfig | StorageRuleConfig[] | undefined,
    only = "",
    targets: Record<string, string[]> = {},
  ): DeployOptions {
    return {
      configPath: "",
      only,
      except: "",
      filteredTargets: [],
      force: false,
      nonInteractive: false,
      debug: false,
      project: "my-project",
      config: new Config(storageConfig ? { storage: storageConfig } : {}, { projectDir: "/" }),
      rc: new RC(undefined, { targets: { "my-project": { storage: targets } } }),
    };
  }

  it("should return early when no storage config is present", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };

    await prepare(context, makeOptions(undefined, "storage:rules"));

    expect(context.storage).to.be.undefined;
    expect(addFileStub).to.not.be.called;
    expect(compileStub).to.not.be.called;
  });

  it("should prepare single-bucket rules with --only storage:rules", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const storageConfig: StorageRuleConfig = { rules: "storage.rules" };
    const options = makeOptions(storageConfig, "storage:rules");

    await prepare(context, options);

    expect(getDefaultBucketStub).to.have.been.calledOnceWith("my-project");
    expect(addFileStub).to.have.been.calledOnceWith("storage.rules");
    expect(compileStub).to.have.been.calledOnce;
    expect(storageConfig).to.deep.equal({ rules: "storage.rules" });
    expect(context.storage?.rulesConfigsToDeploy).to.deep.equal([
      { rules: "storage.rules", bucket: "default-bucket" },
    ]);
  });

  it("should prepare all multi-bucket rules with plain --only storage", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const storageConfig: StorageRuleConfig[] = [
      { bucket: "bucket-1", rules: "storage-1.rules" },
      { target: "assets", rules: "storage-2.rules" },
    ];
    const options = makeOptions(storageConfig, "storage", { assets: ["bucket-2"] });

    await prepare(context, options);

    expect(getDefaultBucketStub).to.not.be.called;
    expect(addFileStub.args).to.deep.equal([["storage-1.rules"], ["storage-2.rules"]]);
    expect(compileStub).to.have.been.calledOnce;
    expect(context.storage?.rulesConfigsToDeploy).to.deep.equal(storageConfig);
  });

  it("should prepare all multi-bucket rules with --only storage:rules", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const storageConfig = [
      { bucket: "bucket-1", rules: "storage-1.rules" },
      { target: "assets", rules: "storage-2.rules" },
    ];
    const options = makeOptions(storageConfig, "storage:rules", { assets: ["bucket-2"] });

    await prepare(context, options);

    expect(getDefaultBucketStub).to.not.be.called;
    expect(addFileStub.args).to.deep.equal([["storage-1.rules"], ["storage-2.rules"]]);
    expect(compileStub).to.have.been.calledOnce;
    expect(context.storage?.rulesConfigsToDeploy).to.deep.equal(storageConfig);
  });

  it("should prepare a specific target with legacy --only storage:<target>", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const storageConfig: StorageRuleConfig[] = [
      { bucket: "bucket-direct", rules: "direct.rules" },
      { target: "public", rules: "public.rules" },
      { target: "private", rules: "private.rules" },
    ];
    const options = makeOptions(storageConfig, "storage:private", {
      public: ["bucket-public"],
      private: ["bucket-private"],
    });

    await prepare(context, options);

    expect(addFileStub).to.have.been.calledOnceWith("private.rules");
    expect(compileStub).to.have.been.calledOnce;
    expect(context.storage?.rulesConfigsToDeploy).to.deep.equal([
      { target: "private", rules: "private.rules" },
    ]);
  });

  it("should prepare a specific target with --only storage:<target>:rules", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const storageConfig: StorageRuleConfig[] = [
      { bucket: "bucket-direct", rules: "direct.rules" },
      { target: "public", rules: "public.rules" },
      { target: "private", rules: "private.rules" },
    ];
    const options = makeOptions(storageConfig, "storage:private:rules", {
      public: ["bucket-public"],
      private: ["bucket-private"],
    });

    await prepare(context, options);

    expect(addFileStub).to.have.been.calledOnceWith("private.rules");
    expect(compileStub).to.have.been.calledOnce;
    expect(context.storage?.rulesConfigsToDeploy).to.deep.equal([
      { target: "private", rules: "private.rules" },
    ]);
  });

  it("should preserve matching a target literally named 'rules'", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const storageConfig = [
      { target: "rules", rules: "rules-bucket.rules" },
      { target: "other", rules: "other-bucket.rules" },
    ];
    const options = makeOptions(storageConfig, "storage:rules", {
      rules: ["bucket-rules"],
      other: ["bucket-other"],
    });

    await prepare(context, options);

    expect(addFileStub).to.have.been.calledOnceWith("rules-bucket.rules");
    expect(context.storage?.rulesConfigsToDeploy).to.deep.equal([
      { target: "rules", rules: "rules-bucket.rules" },
    ]);
  });

  it("should match --only storage:rules:rules when a target is literally named 'rules'", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const storageConfig = [
      { target: "rules", rules: "rules-bucket.rules" },
      { target: "other", rules: "other-bucket.rules" },
    ];
    const options = makeOptions(storageConfig, "storage:rules:rules", {
      rules: ["bucket-rules"],
      other: ["bucket-other"],
    });

    await prepare(context, options);

    expect(addFileStub).to.have.been.calledOnceWith("rules-bucket.rules");
    expect(context.storage?.rulesConfigsToDeploy).to.deep.equal([
      { target: "rules", rules: "rules-bucket.rules" },
    ]);
  });

  it("should ignore non-storage targets when --only storage:rules is combined with others", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const options = makeOptions({ rules: "storage.rules" }, "hosting,storage:rules");

    await prepare(context, options);

    expect(addFileStub).to.have.been.calledOnceWith("storage.rules");
    expect(compileStub).to.have.been.calledOnce;
  });

  it("should throw when --only storage:rules is combined with a missing storage target", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const storageConfig = [{ target: "assets", rules: "assets.rules" }];
    const options = makeOptions(storageConfig, "storage:rules,storage:missing", {
      assets: ["bucket-assets"],
    });

    await expect(prepare(context, options)).to.be.rejectedWith(
      FirebaseError,
      "Could not find rules for the following storage targets: missing",
    );
  });

  it("should throw when a requested storage target does not exist", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const options = makeOptions({ rules: "storage.rules" }, "storage:missing:rules");

    await expect(prepare(context, options)).to.be.rejectedWith(
      FirebaseError,
      "Could not find rules for the following storage targets: missing",
    );
  });

  it("should throw on invalid storage deploy target syntax", async () => {
    const context: StoragePrepareContext = { projectId: "my-project" };
    const invalidTargets = [
      "storage:",
      "storage:my-target:",
      "storage:my-target:indexes",
      "storage:rules:rules",
      "storage:a:b:c",
    ];

    for (const invalidTarget of invalidTargets) {
      const options = makeOptions({ rules: "storage.rules" }, invalidTarget);
      await expect(prepare(context, options)).to.be.rejectedWith(
        FirebaseError,
        `Invalid Storage deploy target: "${invalidTarget}".`,
      );
    }
    expect(getDefaultBucketStub).to.not.be.called;
  });
});
