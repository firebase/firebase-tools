import * as assert from "assert";
import * as path from "path";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { DataConnectToolkitController } from "../../../../../../src/emulator/dataconnectToolkitController";
import { DataConnectToolkit } from "../../../../data-connect/toolkit";
import {
  refreshFirebaseConfigs,
  registerConfig,
  selectedFirebaseConfigUri,
} from "../../../../core/config";
import {
  dataConnectConfigs,
  registerDataConnectConfigs,
} from "../../../../data-connect/config";
import { resetGlobals } from "../../../../utils/globals";
import { createTestBroker } from "../../../utils/broker";
import { createFakeContext } from "../../../utils/mock";
import { firebaseSuite, firebaseTest } from "../../../utils/test_hooks";
import { setupMockTestWorkspaces } from "../../../utils/workspace";

const VALID_DATACONNECT_YAML = (serviceId: string) =>
  [
    `specVersion: "v1"`,
    `serviceId: "${serviceId}"`,
    `location: "us-central1"`,
    `schema:`,
    `  source: "./schema"`,
    `  datasource:`,
    `    postgresql:`,
    `      database: "fdcdb"`,
    `      cloudSql:`,
    `        instanceId: "fdc-instance"`,
    `connectorDirs:`,
    `  - "./connectors/a"`,
  ].join("\n");

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

firebaseSuite("DataConnectToolkit unexpected exit recovery", () => {
  firebaseTest(
    "restarts after unexpected exit, bounds crash loops, and recovers via refreshFirebaseConfigs",
    async () => {
      let running = false;
      const runningDescriptor = Object.getOwnPropertyDescriptor(
        DataConnectToolkitController,
        "isRunning",
      );
      Object.defineProperty(DataConnectToolkitController, "isRunning", {
        configurable: true,
        get: () => running,
        set: (v: boolean) => {
          running = v;
        },
      });
      let toolkit: DataConnectToolkit | undefined;
      let context: vscode.ExtensionContext | undefined;
      try {
        sinon.restore();
        dataConnectConfigs.value = undefined;
        resetGlobals();
        const exitListeners = new Set<() => void>();
        sinon
          .stub(DataConnectToolkitController, "onUnexpectedExit")
          .callsFake((listener: () => void) => {
            exitListeners.add(listener);
            return () => exitListeners.delete(listener);
          });
        const simulateUnexpectedExit = () => {
          running = false;
          for (const listener of Array.from(exitListeners)) {
            listener();
          }
        };

        const startStub = sinon
          .stub(DataConnectToolkitController, "start")
          .callsFake(async () => {
            assert.equal(
              running,
              false,
              "Controller must be stopped before starting",
            );
            running = true;
          });
        const stopStub = sinon
          .stub(DataConnectToolkitController, "stop")
          .callsFake(async () => {
            running = false;
          });
        sinon
          .stub(DataConnectToolkitController, "getUrl")
          .returns("http://127.0.0.1:1");
        sinon
          .stub(DataConnectToolkitController, "getVersion")
          .returns("3.4.16");
        const execCmdStub = sinon
          .stub(vscode.commands, "executeCommand")
          .resolves(undefined);

        const broker = createTestBroker();
        setupMockTestWorkspaces({
          firebaseConfig: { dataconnect: { source: "./dataconnect" } },
          files: {
            "dataconnect/dataconnect.yaml": VALID_DATACONNECT_YAML("root-svc"),
            "dataconnect/connectors/a/connector.yaml": `connectorId: "c1"\n`,
            "hosting-only/firebase.json": JSON.stringify({
              hosting: { public: "public" },
            }),
          },
        });
        context = createFakeContext();

        await registerConfig(context, broker);
        await registerDataConnectConfigs(context, broker);
        toolkit = new DataConnectToolkit(broker, [10, 10]);

        await waitForCondition(
          () =>
            startStub.callCount === 1 &&
            execCmdStub.calledWith("firebase.dataConnect.executeIntrospection"),
        );

        // 1st unexpected exit -> auto-restarts and re-runs introspection.
        execCmdStub.resetHistory();
        simulateUnexpectedExit();
        await waitForCondition(
          () =>
            startStub.callCount === 2 &&
            running &&
            execCmdStub.calledWith("firebase.dataConnect.executeIntrospection"),
        );

        // 2nd unexpected exit -> hits second auto-restart attempt.
        simulateUnexpectedExit();
        await waitForCondition(() => startStub.callCount === 3 && running);

        // 3rd unexpected exit -> exceeds 2-retry cap, stays stopped.
        simulateUnexpectedExit();
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(startStub.callCount, 3);
        assert.equal(running, false);

        // Manual refresh (firebase.refresh) resets crash cap and restarts toolkit.
        await refreshFirebaseConfigs();
        await waitForCondition(() => startStub.callCount === 4 && running);

        // Another refresh while healthy is a no-op (does not stop/restart).
        const stopsBeforeHealthyRefresh = stopStub.callCount;
        await refreshFirebaseConfigs();
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(startStub.callCount, 4);
        assert.equal(stopStub.callCount, stopsBeforeHealthyRefresh);
      } finally {
        toolkit?.dispose();
        context?.subscriptions.forEach((s) => s.dispose());
        if (context) {
          context.subscriptions.length = 0;
        }
        if (runningDescriptor) {
          Object.defineProperty(
            DataConnectToolkitController,
            "isRunning",
            runningDescriptor,
          );
        }
        sinon.restore();
        dataConnectConfigs.value = undefined;
        resetGlobals();
      }
    },
  );
});

firebaseSuite("DataConnectToolkit lifecycle", () => {
  firebaseTest(
    "starts with dataconnect.source, restarts when selected config switches, and stops on non-FDC config",
    async () => {
      let running = false;
      const runningDescriptor = Object.getOwnPropertyDescriptor(
        DataConnectToolkitController,
        "isRunning",
      );
      Object.defineProperty(DataConnectToolkitController, "isRunning", {
        configurable: true,
        get: () => running,
        set: (v: boolean) => {
          running = v;
        },
      });
      let toolkit: DataConnectToolkit | undefined;
      let context: vscode.ExtensionContext | undefined;

      try {
        sinon.restore();
        dataConnectConfigs.value = undefined;
        resetGlobals();

        const startedArgs: Array<{
          projectDir: string;
          configDir: string;
          projectId: string;
        }> = [];
        const startStub = sinon
          .stub(DataConnectToolkitController, "start")
          .callsFake(async (args) => {
            assert.equal(
              running,
              false,
              "Controller must be stopped before starting",
            );
            running = true;
            startedArgs.push({
              projectDir: args.config.projectDir,
              configDir: args.configDir,
              projectId: args.projectId,
            });
          });
        const stopStub = sinon
          .stub(DataConnectToolkitController, "stop")
          .callsFake(async () => {
            running = false;
          });
        sinon
          .stub(DataConnectToolkitController, "getUrl")
          .returns("http://127.0.0.1:1");
        sinon
          .stub(DataConnectToolkitController, "getVersion")
          .returns("3.4.16");
        const execCmdStub = sinon
          .stub(vscode.commands, "executeCommand")
          .resolves(undefined);

        const broker = createTestBroker();
        const ws = setupMockTestWorkspaces({
          firebaseConfig: { dataconnect: { source: "./custom-dc" } },
          files: {
            "custom-dc/dataconnect.yaml": VALID_DATACONNECT_YAML("root-svc"),
            "custom-dc/connectors/a/connector.yaml": `connectorId: "c1"\n`,
            "worktrees/feat/firebase.json": JSON.stringify({
              dataconnect: { source: "./dataconnect" },
            }),
            "worktrees/feat/dataconnect/dataconnect.yaml":
              VALID_DATACONNECT_YAML("wt-svc"),
            "worktrees/feat/dataconnect/connectors/a/connector.yaml": `connectorId: "c2"\n`,
            "hosting-only/firebase.json": JSON.stringify({
              hosting: { public: "public" },
            }),
          },
        });
        const root = ws.byIndex(0)!.path;
        context = createFakeContext();

        await registerConfig(context, broker);
        await registerDataConnectConfigs(context, broker);
        toolkit = new DataConnectToolkit(broker);

        await waitForCondition(
          () =>
            startStub.callCount === 1 &&
            execCmdStub.calledWith("firebase.dataConnect.executeIntrospection"),
        );
        assert.deepEqual(startedArgs[0], {
          projectDir: root,
          configDir: "./custom-dc",
          projectId: "toolkit",
        });

        // Switch to worktree config -> must stop old toolkit and start on worktree.
        execCmdStub.resetHistory();
        broker.simulateOn(
          "selectFirebaseConfig",
          "worktrees/feat/firebase.json",
        );
        await waitForCondition(
          () =>
            startStub.callCount === 2 &&
            execCmdStub.calledWith("firebase.dataConnect.executeIntrospection"),
        );
        assert.equal(stopStub.callCount, 1);
        assert.equal(
          selectedFirebaseConfigUri.value?.fsPath,
          path.join(root, "worktrees/feat/firebase.json"),
        );
        assert.deepEqual(startedArgs[1], {
          projectDir: path.join(root, "worktrees", "feat"),
          configDir: "./dataconnect",
          projectId: "toolkit",
        });

        // Switch to hosting-only config -> must stop toolkit without restarting.
        broker.simulateOn("selectFirebaseConfig", "hosting-only/firebase.json");
        await waitForCondition(() => stopStub.callCount === 2 && !running);
        assert.equal(startStub.callCount, 2);
      } finally {
        toolkit?.dispose();
        context?.subscriptions.forEach((s) => s.dispose());
        if (context) {
          context.subscriptions.length = 0;
        }
        if (runningDescriptor) {
          Object.defineProperty(
            DataConnectToolkitController,
            "isRunning",
            runningDescriptor,
          );
        }
        sinon.restore();
        dataConnectConfigs.value = undefined;
        resetGlobals();
      }
    },
  );
});
