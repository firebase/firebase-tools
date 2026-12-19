import { expect } from "chai";
import * as sinon from "sinon";

import * as experiments from "../experiments";
import * as frameworks from "../frameworks";
import * as hostingPrepare from "./hosting/prepare";
import * as functionsPrepare from "./functions/prepare";
import * as requirePermissionsModule from "../requirePermissions";
import { Config } from "../config";
import { RC } from "../rc";
import { deploy, DeployOptions, isDeployingWebFramework, TARGET_PERMISSIONS } from "./index";

describe("Deploy", () => {
  describe("isDeployingWebFramework", () => {
    let options: any;

    beforeEach(() => {
      options = {
        config: {
          get: sinon.stub(),
        },
        only: undefined,
      };
    });

    for (const key of ["site", "target"]) {
      describe(`with ${key} in config`, () => {
        describe("with a single web framework", () => {
          beforeEach(() => {
            options.config.get
              .withArgs("hosting")
              .returns([{ source: "src", [key]: "webframework" }]);
          });

          describe("without 'only' option", () => {
            it("should return true if a web framework is in config", () => {
              expect(isDeployingWebFramework(options)).to.be.true;
            });
          });

          describe("with 'only' option", () => {
            it(`should return false if 'only' option does not match the ${key}`, () => {
              options.only = "hosting:othersite";
              expect(isDeployingWebFramework(options)).to.be.false;
            });

            it(`should return true if 'only' option matches the ${key}`, () => {
              options.only = `hosting:webframework`;
              expect(isDeployingWebFramework(options)).to.be.true;
            });

            it("should return false if 'only' option matches a function, not a web framework", () => {
              options.only = "functions:webframework";
              expect(isDeployingWebFramework(options)).to.be.false;
            });
          });
        });

        describe("with both a web framework and a non-web framework", () => {
          beforeEach(() => {
            options.config.get.withArgs("hosting").returns([
              { source: "src", [key]: "webframework" },
              { public: "public", [key]: "public" },
            ]);
          });

          describe("without 'only' option", () => {
            it("should return true if a web framework is in config", () => {
              expect(isDeployingWebFramework(options)).to.be.true;
            });
          });

          describe("with 'only' option", () => {
            it(`should return false if 'only' option does not match the web framework ${key}`, () => {
              options.only = "hosting:othersite";
              expect(isDeployingWebFramework(options)).to.be.false;
            });

            it(`should return true if 'only' option matches the web framework ${key}`, () => {
              options.only = `hosting:webframework`;
              expect(isDeployingWebFramework(options)).to.be.true;
            });

            it(`should return false if 'only' option matches a non-web framework ${key}`, () => {
              options.only = "hosting:public";
              expect(isDeployingWebFramework(options)).to.be.false;
            });

            it("should return false if 'only' option matches a function, not a web framework", () => {
              options.only = "functions:webframework";
              expect(isDeployingWebFramework(options)).to.be.false;
            });
          });
        });

        describe("with more than one web framework in config", () => {
          beforeEach(() => {
            options.config.get.withArgs("hosting").returns([
              { source: "src", [key]: "prod" },
              { source: "src", [key]: "staging" },
              { public: "public", [key]: "static" },
            ]);
          });

          it("should return true when only 'hosting' is specified", () => {
            options.only = "hosting";
            expect(isDeployingWebFramework(options)).to.be.true;
          });

          it("should return true when targeting a web framework site", () => {
            options.only = "hosting:prod";
            expect(isDeployingWebFramework(options)).to.be.true;

            // verify if it also works for the other site
            options.only = "hosting:staging";
            expect(isDeployingWebFramework(options)).to.be.true;
          });

          it("should return false when targeting a non-web framework site", () => {
            options.only = "hosting:static";
            expect(isDeployingWebFramework(options)).to.be.false;
          });
        });
      });

      describe("with no web framework in config", () => {
        beforeEach(() => {
          options.config.get.withArgs("hosting").returns([{ [key]: "public", public: "public" }]);
        });

        describe("without 'only' option", () => {
          it("should return false if no web framework is in config", () => {
            expect(isDeployingWebFramework(options)).to.be.false;
          });
        });

        describe("with 'only' option", () => {
          it("should return false regardless of 'only' option", () => {
            options.only = "hosting:webframework";
            expect(isDeployingWebFramework(options)).to.be.false;
          });
        });

        it("should return false when config is null", () => {
          options.config.get.withArgs("hosting").returns(null);
          expect(isDeployingWebFramework(options)).to.be.false;
        });
      });
    }
  });

  describe("deploy", () => {
    let sandbox: sinon.SinonSandbox;
    let wasWebFrameworksEnabled: boolean;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      wasWebFrameworksEnabled = experiments.isEnabled("webframeworks");
      experiments.setEnabled("webframeworks", true);
    });

    afterEach(() => {
      sandbox.restore();
      experiments.setEnabled("webframeworks", wasWebFrameworksEnabled);
    });

    it("requires functions permissions when prepareFrameworks adds the functions target", async () => {
      sandbox.stub(frameworks, "prepareFrameworks").callsFake(async (_purpose, targetNames) => {
        targetNames.unshift("functions");
        return Promise.resolve();
      });
      sandbox.stub(hostingPrepare, "hasPinnedFunctions").returns(false);
      const requirePermissionsStub = sandbox
        .stub(requirePermissionsModule, "requirePermissions")
        .resolves();
      sandbox.stub(functionsPrepare, "prepare").resolves();
      sandbox.stub(hostingPrepare, "prepare").resolves();

      const options: DeployOptions = {
        project: "my-project",
        projectId: "my-project",
        cwd: ".",
        configPath: "firebase.json",
        only: "hosting",
        except: "",
        config: new Config({ hosting: { source: "app", site: "my-site" } }, { projectDir: "." }),
        filteredTargets: ["hosting"],
        force: false,
        nonInteractive: true,
        debug: false,
        dryRun: true,
        rc: new RC(".firebaserc", {}),
      };

      await deploy(["hosting"], options);

      expect(requirePermissionsStub).to.have.been.calledOnceWithExactly(
        options,
        TARGET_PERMISSIONS["functions"],
      );
    });
  });
});
