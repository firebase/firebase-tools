import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import {
  _readDataConnectConfigs,
  dataConnectConfigs,
  registerDataConnectConfigs,
} from "../../../../data-connect/config";
import { generateGraphqlRcFile } from "../../../../data-connect/language-client";
import {
  registerConfig,
  selectedFirebaseConfigUri,
} from "../../../../core/config";
import { currentOptions, registerOptions } from "../../../../options";
import { resetGlobals } from "../../../../utils/globals";
import { createTestBroker } from "../../../utils/broker";
import { createFakeContext } from "../../../utils/mock";
import { firebaseSuite, firebaseTest } from "../../../utils/test_hooks";
import { setupMockTestWorkspaces } from "../../../utils/workspace";

const VALID_DATACONNECT_YAML = (
  serviceId: string,
  schemaSource = "./schema",
  connectorDirs = ["./connectors/a"],
) =>
  [
    `specVersion: "v1"`,
    `serviceId: "${serviceId}"`,
    `location: "us-central1"`,
    `schema:`,
    `  source: "${schemaSource}"`,
    `  datasource:`,
    `    postgresql:`,
    `      database: "fdcdb"`,
    `      cloudSql:`,
    `        instanceId: "fdc-instance"`,
    `connectorDirs:`,
    ...connectorDirs.map((dir) => `  - "${dir}"`),
  ].join("\n");

const VALID_CONNECTOR_YAML = (connectorId: string) =>
  `connectorId: "${connectorId}"\n`;

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1500,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

firebaseSuite("data-connect config resolution", () => {
  let activeDisposables: vscode.Disposable[] = [];

  teardown(() => {
    for (const d of activeDisposables) {
      d.dispose();
    }
    activeDisposables = [];
    dataConnectConfigs.value = undefined;
    resetGlobals();
  });

  firebaseTest(
    "resolves dataconnect.source against selected nested firebase.json and updates options cwd/configPath",
    async () => {
      const broker = createTestBroker();
      setupMockTestWorkspaces({
        firebaseConfig: { dataconnect: { source: "./dataconnect" } },
        files: {
          "dataconnect/dataconnect.yaml":
            VALID_DATACONNECT_YAML("root-service"),
          "dataconnect/connectors/a/connector.yaml":
            VALID_CONNECTOR_YAML("root-conn"),
          "worktrees/feat/firebase.json": JSON.stringify({
            dataconnect: { source: "./dataconnect" },
          }),
          "worktrees/feat/dataconnect/dataconnect.yaml":
            VALID_DATACONNECT_YAML("worktree-service"),
          "worktrees/feat/dataconnect/connectors/a/connector.yaml":
            VALID_CONNECTOR_YAML("worktree-conn"),
        },
      });

      const context = createFakeContext();
      activeDisposables.push({
        dispose: () => {
          context.subscriptions.forEach((s) => s.dispose());
          context.subscriptions.length = 0;
        },
      });
      await registerConfig(context, broker);
      activeDisposables.push(registerOptions(context));
      await registerDataConnectConfigs(context, broker);

      await waitForCondition(
        () => dataConnectConfigs.value?.tryReadValue !== undefined,
      );
      assert.deepEqual(dataConnectConfigs.value?.requireValue?.serviceIds, [
        "root-service",
      ]);

      broker.simulateOn("selectFirebaseConfig", "worktrees/feat/firebase.json");

      await waitForCondition(
        () =>
          dataConnectConfigs.value?.tryReadValue?.serviceIds[0] ===
          "worktree-service",
      );
      const dcs = dataConnectConfigs.value?.requireValue!;
      assert.equal(dcs.values.length, 1);
      assert.ok(
        dcs.values[0].path.endsWith(
          path.join("worktrees", "feat", "dataconnect"),
        ),
      );
      assert.deepEqual(dcs.values[0].connectorIds, ["worktree-conn"]);
      assert.equal(
        currentOptions.value.configPath,
        selectedFirebaseConfigUri.value?.fsPath,
      );
      assert.equal(
        currentOptions.value.cwd,
        path.dirname(selectedFirebaseConfigUri.value!.fsPath),
      );
    },
  );

  firebaseTest(
    "records projectDir and writes .graphqlrc paths relative to nested project folder",
    async () => {
      const ws = setupMockTestWorkspaces({
        files: {
          "proj-b/firebase.json": JSON.stringify({
            dataconnect: { source: "./backend/fdc" },
          }),
          "proj-b/backend/fdc/dataconnect.yaml": VALID_DATACONNECT_YAML(
            "proj-b-svc",
            "schema",
            ["../shared-connectors"],
          ),
          "proj-b/backend/shared-connectors/connector.yaml":
            VALID_CONNECTOR_YAML("shared-conn"),
        },
      });
      const projBDir = path.join(ws.byIndex(0)!.path, "proj-b");
      const result = await _readDataConnectConfigs(
        [{ source: "./backend/fdc" }],
        projBDir,
      );
      const dcs = result.requireValue!;

      assert.equal(dcs.projectDir, projBDir);
      assert.equal(dcs.values[0].projectDir, projBDir);
      assert.equal(dcs.values[0].path, path.join(projBDir, "backend", "fdc"));
      assert.deepEqual(dcs.values[0].connectorIds, ["shared-conn"]);

      await generateGraphqlRcFile(dcs, projBDir);
      const graphqlRcPath = path.join(projBDir, ".firebase", ".graphqlrc");
      assert.ok(fs.existsSync(graphqlRcPath));
      const parsed = JSON.parse(fs.readFileSync(graphqlRcPath, "utf8"));
      assert.deepEqual(parsed, {
        schema: [
          "../backend/fdc/.dataconnect/**/*.{gql,graphql}",
          "../backend/fdc/schema/**/*.{gql,graphql}",
        ],
        document: ["../backend/shared-connectors/**/*.{gql,graphql}"],
      });
    },
  );
});
