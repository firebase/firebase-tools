import { expect } from "chai";
import * as sinon from "sinon";

import * as warnings from "./warnings";
import {
  Extension,
  ExtensionVersion,
  ListingState,
  RegistryLaunchStage,
  Visibility,
} from "./types";
import { DeploymentInstanceSpec } from "../deploy/extensions/planner";
import * as utils from "../utils";
import { logger } from "../logger";
import { FirebaseError } from "../error";
import { Config } from "../config";
import * as replacementRegistry from "./replacementRegistry";
import * as manifest from "./manifest";

const testExtensionVersion = (listingState: ListingState): ExtensionVersion => {
  return {
    name: "test",
    ref: "test/test@0.1.0",
    state: "PUBLISHED",
    hash: "abc123",
    sourceDownloadUri: "https://download.com/source",
    spec: {
      name: "test",
      version: "0.1.0",
      resources: [],
      params: [],
      systemParams: [],
      sourceUrl: "github.com/test/meout",
    },
    listing: {
      state: listingState,
    },
  };
};

const testExtension = (publisherId: string): Extension => {
  return {
    name: "test",
    state: "PUBLISHED",
    ref: `${publisherId}/test`,
    registryLaunchStage: RegistryLaunchStage.BETA,
    createTime: "101",
    visibility: Visibility.PUBLIC,
  };
};

const testInstanceSpec = (
  publisherId: string,
  instanceId: string,
  listingState: ListingState,
): DeploymentInstanceSpec => {
  return {
    instanceId,
    ref: {
      publisherId,
      extensionId: "test",
      version: "0.1.0",
    },
    params: {},
    systemParams: {},
    extensionVersion: testExtensionVersion(listingState),
    extension: testExtension(publisherId),
  };
};

describe("displayWarningsForDeploy", () => {
  let loggerStub: sinon.SinonStub;

  beforeEach(() => {
    loggerStub = sinon.stub(utils, "logLabeledBullet");
  });

  afterEach(() => {
    loggerStub.restore();
  });

  it("should not warn if published", async () => {
    const toCreate = [
      testInstanceSpec("firebase", "ext-id-1", "APPROVED"),
      testInstanceSpec("firebase", "ext-id-2", "APPROVED"),
    ];

    const warned = await warnings.displayWarningsForDeploy(toCreate);

    expect(warned).to.be.false;
    expect(loggerStub).to.not.have.been.called;
  });

  it("should not warn if not published", async () => {
    const toCreate = [
      testInstanceSpec("pubby-mcpublisher", "ext-id-1", "PENDING"),
      testInstanceSpec("pubby-mcpublisher", "ext-id-2", "REJECTED"),
    ];

    const warned = await warnings.displayWarningsForDeploy(toCreate);

    expect(warned).to.be.true;
    expect(loggerStub).to.have.been.calledWithMatch(
      "extensions",
      "have not been published to the Firebase Extensions Hub",
    );
  });
});

describe("showDeprecationWarningBefore & showDeprecationWarningAfter", () => {
  let warnStub: sinon.SinonStub;
  let registryStub: sinon.SinonStub;
  let originalIsTTY: boolean;

  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    warnStub = sinon.stub(logger, "warn");
    registryStub = sinon.stub(replacementRegistry, "getReplacementsRegistry").resolves({
      replacements: {
        "firebase/firestore-bigquery-export": {
          status: "REPLACEMENT_AVAILABLE",
          npmPackage: "@firebase-function-kits/firestore-bigquery-export",
          extensionRepositoryUrl: "https://github.com/firebase/extensions",
        },
        "moralis/moralis-streams": {
          status: "CONFIRMED_NO_REPLACEMENT",
          extensionRepositoryUrl: "https://github.com/moralisweb3/moralis-firebase-extensions",
        },
      },
    });
    originalIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    originalEnv = {
      CI: process.env.CI,
      GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
      BUILD_ID: process.env.BUILD_ID,
      TF_BUILD: process.env.TF_BUILD,
    };
    delete process.env.CI;
    delete process.env.GITHUB_ACTIONS;
    delete process.env.BUILD_ID;
    delete process.env.TF_BUILD;
  });

  afterEach(() => {
    warnStub.restore();
    registryStub.restore();
    sinon.restore();
    Object.defineProperty(process.stdout, "isTTY", { value: originalIsTTY, configurable: true });
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v !== undefined) {
        process.env[k] = v;
      } else {
        delete process.env[k];
      }
    }
  });

  it("should hard-error and exit 1 on ext:dev:register", async () => {
    await expect(warnings.showDeprecationWarningBefore("ext:dev:register", {})).to.be.rejectedWith(
      FirebaseError,
      /ext:dev:register is disabled/,
    );
  });

  it("should show prominent banner with fallback for ext:install without ref", async () => {
    await warnings.showDeprecationWarningBefore("ext:install", {}, []);
    expect(warnStub).to.have.been.calledWithMatch(
      /We recommend migrating active instances to function kits\./,
    );
    expect(warnStub).to.have.been.calledWithMatch(/Learn more & view migration steps:/);
  });

  it("should show prominent banner with replacement package for ext:install when kit is available", async () => {
    await warnings.showDeprecationWarningBefore("ext:install", {}, [
      "firebase/firestore-bigquery-export",
    ]);
    expect(warnStub).to.have.been.calledWithMatch(
      /Recommended replacement: @firebase-function-kits\/firestore-bigquery-export/,
    );
    expect(warnStub).to.have.been.calledWithMatch(/Learn more & view migration steps:/);
  });

  it("should resolve extension ref from manifest for ext:configure and ext:update", async () => {
    sinon.stub(manifest, "loadConfig").returns(new Config({}, {}));
    sinon.stub(manifest, "getInstanceRef").returns({
      publisherId: "firebase",
      extensionId: "firestore-bigquery-export",
      version: "0.1.0",
    });

    await warnings.showDeprecationWarningBefore("ext:configure", {}, ["my-instance"]);
    expect(warnStub).to.have.been.calledWithMatch(
      /Recommended replacement: @firebase-function-kits\/firestore-bigquery-export/,
    );
  });

  it("should show general fallback banner for extension without replacement or unmapped extension", async () => {
    await warnings.showDeprecationWarningBefore("ext:install", {}, ["moralis/moralis-streams"]);
    expect(warnStub).to.have.been.calledWithMatch(
      /We recommend migrating active instances to function kits\./,
    );
    expect(warnStub).to.have.been.calledWithMatch(/Learn more & view migration steps:/);

    warnStub.resetHistory();
    await warnings.showDeprecationWarningBefore("ext:install", {}, [
      "firebase/firestore-bundle-builder",
    ]);
    expect(warnStub).to.have.been.calledWithMatch(
      /We recommend migrating active instances to function kits\./,
    );

    warnStub.resetHistory();
    await warnings.showDeprecationWarningBefore("ext:install", {}, ["custom/unmapped-extension"]);
    expect(warnStub).to.have.been.calledWithMatch(
      /We recommend migrating active instances to function kits\./,
    );
  });

  it("should show general fallback banner for local extension paths without misleading replacement text", async () => {
    await warnings.showDeprecationWarningBefore("ext:install", {}, ["./my-local-extension"]);
    expect(warnStub).to.have.been.calledWithMatch(
      /We recommend migrating active instances to function kits\./,
    );
    expect(warnStub).to.not.have.been.calledWithMatch(/Recommended replacement:/);

    warnStub.resetHistory();
    await warnings.showDeprecationWarningBefore("ext:install", {}, ["../relative/extension"]);
    expect(warnStub).to.have.been.calledWithMatch(
      /We recommend migrating active instances to function kits\./,
    );
    expect(warnStub).to.not.have.been.calledWithMatch(/Recommended replacement:/);
  });

  it("should show prominent banner for ext:dev:upload", async () => {
    await warnings.showDeprecationWarningBefore("ext:dev:upload", {});
    expect(warnStub).to.have.been.calledWithMatch(
      /Notice for Publishers: Firebase Extensions will shut down/,
    );
    expect(warnStub).to.have.been.calledWithMatch(/Learn more & view migration steps:/);
  });

  it("should silence warnings when isSilenced returns true", async () => {
    await warnings.showDeprecationWarningBefore("ext:install", { json: true });
    expect(warnStub).to.not.have.been.called;

    await warnings.showDeprecationWarningBefore("ext:install", { nonInteractive: true });
    expect(warnStub).to.not.have.been.called;

    warnings.showDeprecationWarningAfter("ext:list", { quiet: true });
    expect(warnStub).to.not.have.been.called;
  });

  it("should show footer warning in showDeprecationWarningAfter for ext, ext:list, and ext:export", () => {
    warnings.showDeprecationWarningAfter("ext", {});
    expect(warnStub).to.have.been.calledWithMatch(/Notice: Firebase Extensions will shut down/);
    expect(warnStub).to.have.been.calledWithMatch(/Learn more & view migration steps:/);

    warnings.showDeprecationWarningAfter("ext:list", {});
    expect(warnStub).to.have.been.calledTwice;

    warnings.showDeprecationWarningAfter("ext:export", {});
    expect(warnStub).to.have.been.calledThrice;

    warnStub.resetHistory();
    warnings.showDeprecationWarningAfter("ext", { json: true });
    expect(warnStub).to.not.have.been.called;

    warnings.showDeprecationWarningAfter("ext:export", { mode: "functions" });
    expect(warnStub).to.not.have.been.called;
  });

  it("should hard-error on ext:dev:register even if json flag is true", async () => {
    await expect(
      warnings.showDeprecationWarningBefore("ext:dev:register", { json: true }),
    ).to.be.rejectedWith(FirebaseError, /ext:dev:register is disabled/);
  });

  it("should silence warnings when CI or GITHUB_ACTIONS environment variables are set", () => {
    const origCI = process.env.CI;
    process.env.CI = "true";
    try {
      expect(warnings.isSilenced({})).to.be.true;
    } finally {
      if (origCI !== undefined) {
        process.env.CI = origCI;
      } else {
        delete process.env.CI;
      }
    }
  });

  it("should not silence warnings when CI is explicitly set to false", () => {
    const origCI = process.env.CI;
    process.env.CI = "false";
    try {
      expect(warnings.isSilenced({})).to.be.false;
    } finally {
      if (origCI !== undefined) {
        process.env.CI = origCI;
      } else {
        delete process.env.CI;
      }
    }
  });

  it("should not warn on ext:uninstall and ext:dev:deprecate", async () => {
    await warnings.showDeprecationWarningBefore("ext:uninstall", {});
    await warnings.showDeprecationWarningBefore("ext:dev:deprecate", {});
    expect(warnStub).to.not.have.been.called;
  });
});
