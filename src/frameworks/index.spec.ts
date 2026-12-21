import { expect } from "chai";
import * as sinon from "sinon";
import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { Config } from "../config";
import { RC } from "../rc";
import { FirebaseError } from "../error";
import * as experiments from "../experiments";
import * as utils from "../utils";
import * as auth from "../auth";
import * as hostingConfigModule from "../hosting/config";
import { HostingResolved } from "../hosting/config";
import { prepareFrameworks, WebFrameworks } from "./index";
import * as frameworksUtils from "./utils";
import { Framework, FrameworksOptions, FrameworkType, SupportLevel } from "./interfaces";
import { convertConfig } from "../deploy/hosting/convertConfig";
import * as backend from "../deploy/functions/backend";

describe("prepareFrameworks", () => {
  let sandbox: sinon.SinonSandbox;
  let tmpDir: string;
  let wasPinTagsEnabled: boolean;
  let wasWebFrameworksEnabled: boolean;
  let warnSpy: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "firebase-frameworks-test-"));
    fs.mkdirSync(path.join(tmpDir, "app"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "firebase.json"), "{}");

    wasPinTagsEnabled = experiments.isEnabled("pintags");
    wasWebFrameworksEnabled = experiments.isEnabled("webframeworks");
    experiments.setEnabled("pintags", true);
    experiments.setEnabled("webframeworks", true);

    sandbox.stub(auth, "getProjectDefaultAccount").returns(undefined);
    sandbox.stub(childProcess, "execSync").returns(Buffer.from(""));
    sandbox.stub(frameworksUtils, "findDependency").returns(undefined);
    warnSpy = sandbox.stub(utils, "logLabeledWarning");

    const stubFramework: Framework = {
      name: "Next.js",
      type: FrameworkType.MetaFramework,
      support: SupportLevel.Preview,
      discover: () => Promise.resolve({ mayWantBackend: true }),
      build: () => Promise.resolve({ wantsBackend: true }),
      ɵcodegenPublicDirectory: () => Promise.resolve(),
      ɵcodegenFunctionsDirectory: () =>
        Promise.resolve({
          packageJson: {},
          frameworksEntry: "next",
        }),
    };
    for (const key of Object.keys(WebFrameworks)) {
      if (key === "next") {
        sandbox.stub(WebFrameworks, key).value(stubFramework);
      } else {
        sandbox.stub(WebFrameworks, key).value({
          ...WebFrameworks[key],
          discover: () => Promise.resolve(undefined),
        });
      }
    }
  });

  afterEach(() => {
    sandbox.restore();
    experiments.setEnabled("pintags", wasPinTagsEnabled);
    experiments.setEnabled("webframeworks", wasWebFrameworksEnabled);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function createOptions(
    frameworksBackend?: HostingResolved["frameworksBackend"],
    only = "",
  ): { options: FrameworksOptions; resolvedConfig: HostingResolved } {
    const resolvedConfig: HostingResolved = {
      site: "my-site",
      source: "app",
      frameworksBackend,
    };
    const config = new Config({ hosting: resolvedConfig }, { projectDir: tmpDir, cwd: tmpDir });
    const options: FrameworksOptions = {
      project: "my-project",
      projectId: "my-project",
      projectRoot: tmpDir,
      site: "my-site",
      cwd: tmpDir,
      configPath: path.join(tmpDir, "firebase.json"),
      only,
      except: "",
      config,
      filteredTargets: ["hosting"],
      force: false,
      nonInteractive: true,
      debug: false,
      rc: new RC(path.join(tmpDir, ".firebaserc"), {}),
    };
    sandbox.stub(hostingConfigModule, "hostingConfig").returns([resolvedConfig]);
    return { options, resolvedConfig };
  }

  it("sets pinTag: true on the SSR rewrite when pintags is enabled and minInstances is unset", async () => {
    const { options, resolvedConfig } = createOptions();
    const targetNames = ["hosting"];

    await prepareFrameworks("deploy", targetNames, { projectId: "my-project" }, options);

    expect(resolvedConfig.rewrites).to.deep.equal([
      {
        source: "**",
        function: {
          functionId: "ssrmysite",
          region: "us-central1",
          pinTag: true,
        },
      },
    ]);
    expect(targetNames).to.deep.equal(["hosting"]);
    expect(warnSpy).to.not.have.been.called;
  });

  it("disables pinTag, adds functions target, and warns when frameworksBackend.minInstances is set", async () => {
    const { options, resolvedConfig } = createOptions({ minInstances: 1 }, "hosting");
    const targetNames = ["hosting"];

    await prepareFrameworks("deploy", targetNames, { projectId: "my-project" }, options);

    expect(resolvedConfig.rewrites).to.deep.equal([
      {
        source: "**",
        function: {
          functionId: "ssrmysite",
          region: "us-central1",
          pinTag: false,
        },
      },
    ]);
    expect(targetNames).to.deep.equal(["functions", "hosting"]);
    expect(options.only).to.equal("hosting,functions:firebase-frameworks-my-site");
    expect(warnSpy).to.have.been.calledOnce;

    const servingConfig = await convertConfig(
      {
        projectId: "my-project",
        existingBackendPromise: Promise.resolve(backend.empty()),
        existingBackend: backend.empty(),
        unreachableRegions: {
          gcfV1: [],
          gcfV2: [],
          run: [],
        },
      },
      {
        functions: {
          "firebase-frameworks-my-site": {
            haveBackend: backend.empty(),
            wantBackend: backend.of({
              id: "ssrmysite",
              project: "my-project",
              entryPoint: "ssrmysite",
              runtime: "nodejs22",
              region: "us-central1",
              platform: "gcfv2",
              httpsTrigger: {},
              minInstances: 1,
            }),
          },
        },
      },
      { config: resolvedConfig, version: "projects/my-project/sites/my-site/versions/v1" },
    );
    expect(servingConfig.rewrites).to.deep.equal([
      {
        glob: "**",
        run: {
          serviceId: "ssrmysite",
          region: "us-central1",
        },
      },
    ]);
  });

  it("keeps pinTag: true when frameworksBackend.minInstances is 0", async () => {
    const { options, resolvedConfig } = createOptions({ minInstances: 0 });
    const targetNames = ["hosting"];

    await prepareFrameworks("deploy", targetNames, { projectId: "my-project" }, options);

    expect(resolvedConfig.rewrites?.[0]).to.deep.include({
      function: {
        functionId: "ssrmysite",
        region: "us-central1",
        pinTag: true,
      },
    });
    expect(warnSpy).to.not.have.been.called;
  });

  it("throws when deploying with frameworksBackend.minInstances to a preview channel", async () => {
    const { options } = createOptions({ minInstances: 1 });
    const targetNames = ["hosting"];

    await expect(
      prepareFrameworks(
        "deploy",
        targetNames,
        { projectId: "my-project", hostingChannel: "preview-1" },
        options,
      ),
    ).to.be.rejectedWith(FirebaseError, /preview channels require tag pinning/i);
  });

  it("does not warn about disabling pinTag when pintags experiment is already disabled", async () => {
    experiments.setEnabled("pintags", false);
    const { options, resolvedConfig } = createOptions({ minInstances: 1 });
    const targetNames = ["hosting"];

    await prepareFrameworks("deploy", targetNames, { projectId: "my-project" }, options);

    expect(resolvedConfig.rewrites?.[0]).to.deep.include({
      function: {
        functionId: "ssrmysite",
        region: "us-central1",
        pinTag: false,
      },
    });
    expect(targetNames).to.deep.equal(["functions", "hosting"]);
    expect(warnSpy).to.not.have.been.called;
  });

  it("does not warn about disabling pinTag during emulation", async () => {
    const { options, resolvedConfig } = createOptions({ minInstances: 1 });
    const targetNames = ["hosting"];

    await prepareFrameworks("emulate", targetNames, { projectId: "my-project" }, options);

    expect(resolvedConfig.rewrites?.[0]).to.deep.include({
      function: {
        functionId: "ssrmysite",
        region: "us-central1",
        pinTag: false,
      },
    });
    expect(targetNames).to.deep.equal(["functions", "hosting"]);
    expect(warnSpy).to.not.have.been.called;
  });
});
