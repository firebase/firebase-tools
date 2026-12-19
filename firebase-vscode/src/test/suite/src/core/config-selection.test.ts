import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { firebaseConfig, registerConfig } from "../../../../core/config";
import { currentOptions } from "../../../../options";
import { resetGlobals } from "../../../../utils/globals";
import { workspace } from "../../../../utils/test_hooks";
import { createTestBroker } from "../../../utils/broker";
import { createFake } from "../../../utils/mock";

suite("registerConfig", () => {
  test("prefers the root firebase.json when a nested config is found first", async () => {
    const originalWorkspace = workspace.value;
    const context = createFake<vscode.ExtensionContext>({ subscriptions: [] });
    const root = vscode.Uri.file(
      fs.mkdtempSync(path.join(os.tmpdir(), "firebase-config-")),
    ).fsPath;
    try {
      const nested = path.join(root, "nested");
      fs.mkdirSync(nested);
      const configs = [nested, root].map((dir) => {
        const file = path.join(dir, "firebase.json");
        fs.writeFileSync(file, "{}");
        return vscode.Uri.file(file);
      });
      workspace.value = createFake<typeof vscode.workspace>({
        workspaceFolders: [
          { uri: vscode.Uri.file(root), name: "root", index: 0 },
        ],
        findFiles: async () => configs,
        createFileSystemWatcher: vscode.workspace.createFileSystemWatcher,
      });
      currentOptions.value = { ...currentOptions.value, cwd: root };

      await registerConfig(context, createTestBroker());

      assert.strictEqual(firebaseConfig.value?.requireValue?.projectDir, root);
    } finally {
      for (const subscription of context.subscriptions) {
        subscription.dispose();
      }
      workspace.value = originalWorkspace;
      resetGlobals();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
