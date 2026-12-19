import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { firebaseConfig, registerConfig } from "../../../../core/config";
import { resetGlobals } from "../../../../utils/globals";
import { workspace } from "../../../../utils/test_hooks";
import { createTestBroker } from "../../../utils/broker";
import { createFake } from "../../../utils/mock";

suite("registerConfig", () => {
  const originalWorkspace = workspace.value;
  let dir: string;
  let folders: vscode.WorkspaceFolder[];
  let context: vscode.ExtensionContext;
  let broker: ReturnType<typeof createTestBroker>;
  let created: vscode.EventEmitter<vscode.Uri>;
  let deleted: vscode.EventEmitter<vscode.Uri>;
  let changed: vscode.EventEmitter<vscode.Uri>;

  function config(folder: number, subdir = "") {
    const file = vscode.Uri.file(
      path.join(folders[folder].uri.fsPath, subdir, "firebase.json"),
    );
    fs.mkdirSync(path.dirname(file.fsPath), { recursive: true });
    fs.writeFileSync(file.fsPath, "{}");
    return file;
  }

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "firebase-config-"));
    folders = ["first", "second"].map((name, index) => ({
      uri: vscode.Uri.file(path.join(dir, name)),
      name,
      index,
    }));
    context = createFake<vscode.ExtensionContext>({ subscriptions: [] });
    broker = createTestBroker();
    created = new vscode.EventEmitter<vscode.Uri>();
    deleted = new vscode.EventEmitter<vscode.Uri>();
    changed = new vscode.EventEmitter<vscode.Uri>();
    context.subscriptions.push(created, deleted, changed);
    const getWorkspaceFolder = (uri: vscode.Uri) =>
      folders.find((folder) => uri.path.startsWith(folder.uri.path + "/"));
    workspace.value = createFake<typeof vscode.workspace>({
      workspaceFolders: folders,
      getWorkspaceFolder,
      asRelativePath: (file) => {
        const uri = typeof file === "string" ? vscode.Uri.file(file) : file;
        return path.relative(getWorkspaceFolder(uri)!.uri.fsPath, uri.fsPath);
      },
      createFileSystemWatcher: (pattern) =>
        pattern === "**/firebase.json"
          ? createFake<vscode.FileSystemWatcher>({
              onDidCreate: created.event,
              onDidDelete: deleted.event,
              onDidChange: changed.event,
              dispose() {},
            })
          : vscode.workspace.createFileSystemWatcher(pattern),
    });
  });

  teardown(() => {
    for (const subscription of context.subscriptions) {
      subscription.dispose();
    }
    workspace.value = originalWorkspace;
    resetGlobals();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function expectSelection(files: vscode.Uri[], expected: vscode.Uri) {
    workspace.value.findFiles = async () => files;
    await registerConfig(context, broker);
    assert.strictEqual(
      firebaseConfig.value?.requireValue?.projectDir,
      path.dirname(expected.fsPath),
    );
  }

  test("prefers the root firebase.json when a nested config is found first", async () => {
    const root = config(0);
    await expectSelection([config(0, "nested"), root], root);
  });

  test("prefers another folder's root when the first has only a root .firebaserc", async () => {
    const nested = config(0, "app");
    fs.writeFileSync(path.join(folders[0].uri.fsPath, ".firebaserc"), "{}");
    const root = config(1);
    await expectSelection([nested, root], root);
  });

  test("breaks depth ties by workspace order, then relative path", async () => {
    const app = config(0, "apps/b");
    await expectSelection([config(1, "apps/a"), config(0, "apps/z"), app], app);
  });

  test("keeps VS Code exclusions and ignores only complete node_modules segments", async () => {
    const hidden = config(0, ".worktrees/agent");
    const dependency = config(0, "node_modules/lib");
    const app = config(0, "node_modules_example");
    workspace.value.findFiles = async (_, exclude) =>
      exclude === undefined ? [dependency, app] : [hidden, app];
    await registerConfig(context, broker);
    const label = vscode.workspace.asRelativePath(app);
    broker.simulateOn("getInitialFirebaseConfigList");
    assert.deepStrictEqual(broker.sentLogs.pop()?.args, [
      { values: [label], selected: label },
    ]);
  });

  test("leaves the picker empty when only dependencies are found", async () => {
    const dependency = config(0, "node_modules/lib");
    workspace.value.findFiles = async () => [dependency];
    await registerConfig(context, broker);
    broker.simulateOn("getInitialFirebaseConfigList");
    assert.deepStrictEqual(broker.sentLogs.pop()?.args, [
      { values: [], selected: undefined },
    ]);
  });

  function nextConfigList() {
    return new Promise<void>((resolve) => {
      const send = broker.send;
      broker.send = (message, args) => {
        send(message, args);
        if (message === "notifyFirebaseConfigListChanged") {
          broker.send = send;
          resolve();
        }
      };
    });
  }

  test("rechecks created configs without replacing a panel choice", async () => {
    const root = config(0);
    const app = config(0, "app");
    await expectSelection([root, app], root);
    const label = vscode.workspace.asRelativePath(app);
    broker.simulateOn("selectFirebaseConfig", label);

    const visible = [root, app, config(0, "other")];
    workspace.value.findFiles = async () => visible;
    const updated = nextConfigList();
    created.fire(config(0, ".worktrees/agent"));
    created.fire(visible[2]);
    await updated;
    broker.simulateOn("getInitialFirebaseConfigList");
    assert.deepStrictEqual(broker.sentLogs.pop()?.args, [
      {
        values: visible.map((uri) => vscode.workspace.asRelativePath(uri)),
        selected: label,
      },
    ]);
  });

  test("does not restore a config deleted during discovery", async () => {
    const root = config(0);
    const nested = config(0, "app");
    workspace.value.findFiles = async () => {
      deleted.fire(root);
      return [root, nested];
    };
    await registerConfig(context, broker);
    workspace.value.findFiles = async () => [nested];
    assert.strictEqual(firebaseConfig.value?.tryReadValue, undefined);
    await nextConfigList();
    assert.strictEqual(
      firebaseConfig.value?.requireValue?.projectDir,
      path.dirname(nested.fsPath),
    );
  });

  test("reloads a replaced config but ignores edits to another project", async () => {
    const root = config(0);
    const other = config(0, "other");
    await expectSelection([root, other], root);
    const initial = firebaseConfig.value;
    changed.fire(other);
    assert.strictEqual(firebaseConfig.value, initial);
    deleted.fire(root);
    fs.writeFileSync(
      root.fsPath,
      JSON.stringify({ hosting: { public: "dist" } }),
    );
    created.fire(root);
    assert.deepStrictEqual(firebaseConfig.value?.requireValue?.data.hosting, {
      public: "dist",
    });
  });
});
