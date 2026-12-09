import { expect } from "chai";
import * as sinon from "sinon";

import { command } from "./deploy";
import * as experiments from "../experiments";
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
