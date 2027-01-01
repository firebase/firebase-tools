import { expect } from "chai";
import * as sinon from "sinon";

import { command } from "./deploy";
import * as hostingApi from "../hosting/api";
import * as experiments from "../experiments";
import * as requireHostingSiteModule from "../requireHostingSite";
import * as requirePermissionsModule from "../requirePermissions";
import { TARGET_PERMISSIONS } from "../deploy";
import { Options } from "../options";

describe("deploy command ailogic target", () => {
  // The target-filtering before hook: computes filteredTargets and checks permissions.
  const filterBefore = (
    command as unknown as {
      befores: Array<{ fn: (options: Options) => unknown; args: unknown[] }>;
    }
  ).befores[1];

  function makeOptions(only = "ailogic"): Options {
    return {
      only,
      config: { has: (k: string) => k === "ailogic" },
    } as unknown as Options;
  }

  beforeEach(() => {
    sinon.stub(experiments, "isEnabled").returns(false);
    sinon.stub(requirePermissionsModule, "requirePermissions").resolves();
  });

  afterEach(() => {
    sinon.restore();
  });

  it("proceeds to the permissions check for --only ailogic with no experiments enabled", async () => {
    const options = makeOptions("ailogic");
    await filterBefore.fn(options);
    expect(options.filteredTargets).to.deep.equal(["ailogic"]);
    expect(requirePermissionsModule.requirePermissions).to.have.been.calledOnceWith(
      options,
      TARGET_PERMISSIONS.ailogic,
    );
  });

  it("proceeds to the permissions check for --only ailogic:templates with no experiments enabled", async () => {
    const options = makeOptions("ailogic:templates");
    await filterBefore.fn(options);
    expect(options.filteredTargets).to.deep.equal(["ailogic"]);
    expect(requirePermissionsModule.requirePermissions).to.have.been.calledOnceWith(
      options,
      TARGET_PERMISSIONS.ailogic,
    );
  });
});

describe("deploy command hosting API enablement", () => {
  const hostingBefore = (
    command as unknown as {
      befores: Array<{ fn: (options: Options) => Promise<void>; args: unknown[] }>;
    }
  ).befores.find((b) => b.fn.toString().includes("requireHostingSite"));

  let ensureHostingApiStub: sinon.SinonStub;
  let requireHostingSiteStub: sinon.SinonStub;

  beforeEach(() => {
    ensureHostingApiStub = sinon.stub(hostingApi, "ensureApiEnabled").resolves();
    requireHostingSiteStub = sinon.stub(requireHostingSiteModule, "requireHostingSite").resolves();
  });

  afterEach(() => {
    sinon.restore();
  });

  it("ensures hosting API is enabled when hosting is in filtered targets", async () => {
    if (!hostingBefore) {
      throw new Error("Could not find hosting before hook on deploy command");
    }
    const options = {
      project: "my-project",
      filteredTargets: ["hosting"],
    } as unknown as Options;

    await hostingBefore.fn(options);

    expect(ensureHostingApiStub).to.have.been.calledOnceWith("my-project");
    expect(requireHostingSiteStub).to.have.been.calledOnceWith(options);
  });

  it("does not check hosting API when hosting is not in filtered targets", async () => {
    if (!hostingBefore) {
      throw new Error("Could not find hosting before hook on deploy command");
    }
    const options = {
      project: "my-project",
      filteredTargets: ["firestore"],
    } as unknown as Options;

    await hostingBefore.fn(options);

    expect(ensureHostingApiStub).to.not.have.been.called;
    expect(requireHostingSiteStub).to.not.have.been.called;
  });
});
