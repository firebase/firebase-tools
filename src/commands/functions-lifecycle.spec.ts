import { expect } from "chai";
import * as sinon from "sinon";
import { logger } from "../logger";
import { loadCodebaseBuild } from "./functions-lifecycle-list";
import * as prepare from "../deploy/functions/prepare";
import * as projectUtils from "../projectUtils";
import * as adminSdkConfig from "../emulator/adminSdkConfig";
import * as backend from "../deploy/functions/backend";
import * as lifecycle from "../deploy/functions/release/lifecycle";
import { FirebaseError } from "../error";
import { Options } from "../options";
import * as requirePermissions from "../requirePermissions";
import * as experiments from "../experiments";
import * as ensureApiEnabled from "../ensureApiEnabled";

describe("functions:lifecycle commands", () => {
  let sandbox: sinon.SinonSandbox;
  let options: any;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    options = {
      projectId: "test-project",
      config: {
        src: {
          functions: [{ codebase: "my-codebase", source: "functions" }],
        },
        path: (p: string) => p,
        projectDir: "/path/to/project",
      },
    } as any as Options;

    sandbox.stub(projectUtils, "needProjectId").returns("test-project");
    sandbox.stub(adminSdkConfig, "getProjectAdminSdkConfigOrCached").resolves({
      projectId: "test-project",
      storageBucket: "test-bucket",
    });
  });

  afterEach(() => {
    experiments.setEnabled("kits", null);
    sandbox.restore();
  });

  describe("loadCodebaseBuild", () => {
    it("should throw FirebaseError if codebase is not defined in firebase.json", async () => {
      await expect(loadCodebaseBuild("non-existent", options)).to.be.rejectedWith(
        FirebaseError,
        "No functions config found for codebase or kit instance non-existent",
      );
    });

    it("should load codebase build successfully", async () => {
      const mockBuild = {
        requiredAPIs: [],
        endpoints: {},
        params: [],
        lifecycleHooks: {
          afterFirstDeploy: {
            task: {
              function: "myTask",
            },
          },
        },
      };
      const loadCodebasesStub = sandbox.stub(prepare, "loadCodebases").resolves({
        "my-codebase": mockBuild,
      });

      const build = await loadCodebaseBuild("my-codebase", options);
      expect(build).to.deep.equal(mockBuild);
      expect(loadCodebasesStub).to.have.been.calledOnceWithExactly(
        sinon.match.array,
        options,
        sinon.match.object,
        sinon.match.object,
        [{ codebase: "my-codebase" }],
      );
    });

    it("should load function kit instance build without checking runtime config", async () => {
      experiments.setEnabled("kits", true);
      options.config.src.functions = [
        { codebase: "my-codebase", source: "functions" },
        {
          kit: "my-kit",
          source: "kits/my-kit",
          instances: {
            inst1: "configs/inst1",
          },
        },
      ];
      const mockBuild = {
        requiredAPIs: [],
        endpoints: {},
        params: [],
        lifecycleHooks: {
          afterFirstDeploy: {
            task: {
              function: "kit-inst1-myTask",
            },
          },
        },
      };
      const ensureCheckStub = sandbox.stub(ensureApiEnabled, "check");
      const loadCodebasesStub = sandbox.stub(prepare, "loadCodebases").resolves({
        inst1: mockBuild,
      });

      const build = await loadCodebaseBuild("inst1", options);
      expect(build).to.deep.equal(mockBuild);
      expect(ensureCheckStub).to.not.have.been.called;
      expect(loadCodebasesStub).to.have.been.calledOnceWithExactly(
        sinon.match.array,
        options,
        sinon.match.object,
        sinon.match.object,
        [{ codebase: "inst1" }],
      );
    });
  });

  describe("executeHook", () => {
    it("should throw FirebaseError for non-task hook", async () => {
      const hook: backend.LifecycleHook = {
        call: {
          function: "myCall",
        },
      };
      const mockBackend = backend.empty();

      await expect(
        lifecycle.executeHook({
          event: "afterFirstDeploy",
          hook,
          backendSpec: mockBackend,
          codebase: "my-codebase",
        }),
      ).to.be.rejectedWith(FirebaseError, 'Lifecycle hook action type "call" is not supported.');
    });
  });

  describe("CLI Commands", () => {
    let loadCodebaseBuildStub: sinon.SinonStub;

    beforeEach(() => {
      // Stub Command.prototype.prepare to avoid framework-level setup (like project root detection)
      const { Command } = require("../command");
      sandbox.stub(Command.prototype, "prepare").resolves();

      // Stub requirePermissions to avoid network calls
      sandbox.stub(requirePermissions, "requirePermissions").resolves();

      // Stub loadCodebaseBuild to avoid loading actual codebases in command tests
      const listModule = require("./functions-lifecycle-list");
      loadCodebaseBuildStub = sandbox.stub(listModule, "loadCodebaseBuild");
    });

    describe("functions:lifecycle:list", () => {
      it("should list hooks if configured", async () => {
        const loggerStub = sandbox.stub(logger, "info");
        const mockBuild = {
          lifecycleHooks: {
            afterFirstDeploy: {
              task: {
                function: "myTask",
                body: { foo: "bar" },
              },
            },
          },
        };
        loadCodebaseBuildStub.resolves(mockBuild);

        const { command: listCommand } = require("./functions-lifecycle-list");
        await listCommand.runner()("my-codebase", options);

        expect(loggerStub).to.have.been.calledWith(sinon.match("Event: afterFirstDeploy"));
        expect(loggerStub).to.have.been.calledWith(sinon.match("Action: Task"));
        expect(loggerStub).to.have.been.calledWith(sinon.match("Target Function: myTask"));
      });

      it("should log message if no hooks configured", async () => {
        const loggerStub = sandbox.stub(logger, "info");
        loadCodebaseBuildStub.resolves({ lifecycleHooks: {} });

        const { command: listCommand } = require("./functions-lifecycle-list");
        await listCommand.runner()("my-codebase", options);

        expect(loggerStub).to.have.been.calledWith(
          'No lifecycle hooks configured for codebase "my-codebase".',
        );
      });
    });

    describe("functions:lifecycle:run", () => {
      it("should throw error for invalid hook name", async () => {
        const { command: runCommand } = require("./functions-lifecycle-run");
        await expect(runCommand.runner()("invalidHook", "my-codebase", options)).to.be.rejectedWith(
          FirebaseError,
          'Invalid hook name "invalidHook". Supported hooks are "afterFirstDeploy" and "afterRedeploy".',
        );
      });

      it("should throw error if hook is not configured", async () => {
        loadCodebaseBuildStub.resolves({ lifecycleHooks: {} });

        const { command: runCommand } = require("./functions-lifecycle-run");
        await expect(
          runCommand.runner()("afterFirstDeploy", "my-codebase", options),
        ).to.be.rejectedWith(
          FirebaseError,
          'No lifecycle hook "afterFirstDeploy" configured for codebase "my-codebase".',
        );
      });

      it("should execute hook successfully with endpoints scoped to the codebase", async () => {
        const mockHook = { task: { function: "myTask" } };
        const sameCodebaseEp: backend.Endpoint = {
          id: "myTask",
          project: "test-project",
          region: "us-central1",
          entryPoint: "myTask",
          platform: "gcfv2",
          runtime: "nodejs20",
          codebase: "my-codebase",
          taskQueueTrigger: {},
        };
        const otherCodebaseEp: backend.Endpoint = {
          ...sameCodebaseEp,
          id: "otherTask",
          entryPoint: "otherTask",
          codebase: "other-codebase",
        };
        const undeclaredSameCodebaseEp: backend.Endpoint = {
          ...sameCodebaseEp,
          id: "staleTask",
          entryPoint: "staleTask",
          codebase: "my-codebase",
        };
        loadCodebaseBuildStub.resolves({
          endpoints: { myTask: {} },
          lifecycleHooks: {
            afterFirstDeploy: mockHook,
          },
        });

        const mockExistingBackend = backend.of(
          sameCodebaseEp,
          otherCodebaseEp,
          undeclaredSameCodebaseEp,
        );
        sandbox.stub(backend, "existingBackend").resolves(mockExistingBackend);
        const executeHookStub = sandbox.stub(lifecycle, "executeHook").resolves();

        const { command: runCommand } = require("./functions-lifecycle-run");
        await runCommand.runner()("afterFirstDeploy", "my-codebase", options);

        expect(executeHookStub).to.have.been.calledOnceWithExactly({
          event: "afterFirstDeploy",
          hook: mockHook,
          backendSpec: backend.of(sameCodebaseEp),
          codebase: "my-codebase",
        });
      });

      it("should reject hook targeting an endpoint from another codebase", async () => {
        const mockHook = { task: { function: "otherTask" } };
        const otherCodebaseEp: backend.Endpoint = {
          id: "otherTask",
          project: "test-project",
          region: "us-central1",
          entryPoint: "otherTask",
          platform: "gcfv2",
          runtime: "nodejs20",
          codebase: "other-codebase",
          taskQueueTrigger: {},
          uri: "https://us-central1-test-project.cloudfunctions.net/otherTask",
        };
        loadCodebaseBuildStub.resolves({
          endpoints: { otherTask: {} },
          lifecycleHooks: {
            afterFirstDeploy: mockHook,
          },
        });

        sandbox.stub(backend, "existingBackend").resolves(backend.of(otherCodebaseEp));

        const { command: runCommand } = require("./functions-lifecycle-run");
        await expect(
          runCommand.runner()("afterFirstDeploy", "my-codebase", options),
        ).to.be.rejectedWith(
          FirebaseError,
          'Target endpoint "otherTask" not found in codebase "my-codebase" for lifecycle hook. ' +
            'Ensure the function is defined and deployed in codebase "my-codebase" (firebase deploy --only functions:my-codebase).',
        );
      });

      it("should exclude unlabeled endpoints when running for a non-default codebase", async () => {
        const mockHook = { task: { function: "unlabeledTask" } };
        const unlabeledEp: backend.Endpoint = {
          id: "unlabeledTask",
          project: "test-project",
          region: "us-central1",
          entryPoint: "unlabeledTask",
          platform: "gcfv2",
          runtime: "nodejs20",
          taskQueueTrigger: {},
          uri: "https://us-central1-test-project.cloudfunctions.net/unlabeledTask",
        };
        loadCodebaseBuildStub.resolves({
          endpoints: { unlabeledTask: {} },
          lifecycleHooks: {
            afterFirstDeploy: mockHook,
          },
        });

        sandbox.stub(backend, "existingBackend").resolves(backend.of(unlabeledEp));

        const { command: runCommand } = require("./functions-lifecycle-run");
        await expect(
          runCommand.runner()("afterFirstDeploy", "my-codebase", options),
        ).to.be.rejectedWith(
          FirebaseError,
          'Target endpoint "unlabeledTask" not found in codebase "my-codebase" for lifecycle hook. ' +
            'Ensure the function is defined and deployed in codebase "my-codebase" (firebase deploy --only functions:my-codebase).',
        );
      });

      it("should reject hook when codebase build declares no endpoints", async () => {
        const mockHook = { task: { function: "myTask" } };
        const sameCodebaseEp: backend.Endpoint = {
          id: "myTask",
          project: "test-project",
          region: "us-central1",
          entryPoint: "myTask",
          platform: "gcfv2",
          runtime: "nodejs20",
          codebase: "my-codebase",
          taskQueueTrigger: {},
          uri: "https://us-central1-test-project.cloudfunctions.net/myTask",
        };
        loadCodebaseBuildStub.resolves({
          endpoints: {},
          lifecycleHooks: {
            afterFirstDeploy: mockHook,
          },
        });

        sandbox.stub(backend, "existingBackend").resolves(backend.of(sameCodebaseEp));

        const { command: runCommand } = require("./functions-lifecycle-run");
        await expect(
          runCommand.runner()("afterFirstDeploy", "my-codebase", options),
        ).to.be.rejectedWith(
          FirebaseError,
          'Target endpoint "myTask" not found in codebase "my-codebase" for lifecycle hook. ' +
            'Ensure the function is defined and deployed in codebase "my-codebase" (firebase deploy --only functions:my-codebase).',
        );
      });

      it("should include endpoints without codebase label when running for default codebase", async () => {
        const mockHook = { task: { function: "defaultTask" } };
        const unlabeledEp: backend.Endpoint = {
          id: "defaultTask",
          project: "test-project",
          region: "us-central1",
          entryPoint: "defaultTask",
          platform: "gcfv2",
          runtime: "nodejs20",
          taskQueueTrigger: {},
        };
        const undeclaredUnlabeledEp: backend.Endpoint = {
          ...unlabeledEp,
          id: "externalTask",
          entryPoint: "externalTask",
        };
        loadCodebaseBuildStub.resolves({
          endpoints: { defaultTask: {} },
          lifecycleHooks: {
            afterFirstDeploy: mockHook,
          },
        });

        sandbox
          .stub(backend, "existingBackend")
          .resolves(backend.of(unlabeledEp, undeclaredUnlabeledEp));
        const executeHookStub = sandbox.stub(lifecycle, "executeHook").resolves();

        const { command: runCommand } = require("./functions-lifecycle-run");
        await runCommand.runner()("afterFirstDeploy", "default", options);

        expect(executeHookStub).to.have.been.calledOnceWithExactly({
          event: "afterFirstDeploy",
          hook: mockHook,
          backendSpec: backend.of(unlabeledEp),
          codebase: "default",
        });
      });
    });
  });
});
