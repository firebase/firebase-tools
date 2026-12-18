import * as assert from "assert";
import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import {
  _buildExcludeGlob,
  _createWatcher,
  _readFirebaseConfig,
  _readRC,
  _sortConfigUris,
  allFirebaseConfigsUris,
  firebaseConfig,
  firebaseRC,
  getConfigPath,
  getRootFolders,
  registerConfig,
  SELECTED_CONFIG_STATE_KEY,
  selectedFirebaseConfigUri,
} from "../../../../core/config";
import { firebaseSuite, firebaseTest } from "../../../utils/test_hooks";
import { createFake, createFakeContext, mock } from "../../../utils/mock";
import { resetGlobals } from "../../../../utils/globals";
import { workspace } from "../../../../utils/test_hooks";
import { createFile, createTemporaryDirectory } from "../../../utils/fs";
import { VsCodeOptions, currentOptions } from "../../../../options";
import { createTestBroker } from "../../../utils/broker";
import {
  createFakeWatcherFactory,
  setupMockTestWorkspaces,
} from "../../../utils/workspace";
import { RC } from "../../../../../../src/rc";
import { Config } from "../../../../../../src/config";
import { ResultError, ResultValue } from "../../../../result";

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

firebaseSuite("getRootFolders", () => {
  firebaseTest("if workspace is empty, returns an empty array", () => {
    mock(workspace, undefined);

    const result = getRootFolders();

    assert.deepEqual(result, []);
  });

  firebaseTest(
    "if workspace.workspaceFolders is undefined, returns an empty array",
    () => {
      mock(workspace, {
        workspaceFolders: undefined,
      });

      const result = getRootFolders();

      assert.deepEqual(result, []);
    },
  );

  firebaseTest("returns an array of paths", () => {
    mock(workspace, {
      workspaceFolders: [
        createFake<vscode.WorkspaceFolder>({
          uri: vscode.Uri.file("/path/to/folder"),
        }),
        createFake<vscode.WorkspaceFolder>({
          uri: vscode.Uri.file("/path/to/another/folder"),
        }),
      ],
    });

    const result = getRootFolders();

    assert.deepEqual(result, ["/path/to/folder", "/path/to/another/folder"]);
  });

  firebaseTest("includes workspaceFile's directory if set", () => {
    mock(workspace, {
      workspaceFile: vscode.Uri.file("/path/to/folder/file"),
      workspaceFolders: [
        createFake<vscode.WorkspaceFolder>({
          uri: vscode.Uri.file("/path/to/another/folder"),
        }),
      ],
    });

    const result = getRootFolders();

    assert.deepEqual(result, ["/path/to/another/folder", "/path/to/folder"]);
  });

  firebaseTest("filters path duplicates", () => {
    mock(workspace, {
      workspaceFile: vscode.Uri.file("/a/file"),
      workspaceFolders: [
        createFake<vscode.WorkspaceFolder>({
          uri: vscode.Uri.file("/a"),
        }),
        createFake<vscode.WorkspaceFolder>({
          uri: vscode.Uri.file("/b"),
        }),
        createFake<vscode.WorkspaceFolder>({
          uri: vscode.Uri.file("/b"),
        }),
      ],
    });

    const result = getRootFolders();

    assert.deepEqual(result, ["/a", "/b"]);
  });
});

firebaseSuite("getConfigPath", () => {
  // Those tests will impact global variables. We need to reset them after each test.
  teardown(() => resetGlobals());

  firebaseTest(
    'Iterates over getRootFolders, and if a ".firebaserc" ' +
      'or "firebase.json" is found, returns its path',
    () => {
      const a = createTemporaryDirectory({ debugLabel: "a" });
      const b = createTemporaryDirectory({ debugLabel: "b" });
      createFile(b, ".firebaserc", "");
      const c = createTemporaryDirectory({ debugLabel: "c" });
      createFile(c, "firebase.json", "");

      const aFolder = createFake<vscode.WorkspaceFolder>({
        uri: vscode.Uri.file(a),
      });
      const bFolder = createFake<vscode.WorkspaceFolder>({
        uri: vscode.Uri.file(b),
      });
      const cFolder = createFake<vscode.WorkspaceFolder>({
        uri: vscode.Uri.file(c),
      });

      mock(workspace, { workspaceFolders: [aFolder, bFolder, cFolder] });
      assert.deepEqual(getConfigPath(), b, ".firebaserc is found first");

      mock(workspace, { workspaceFolders: [aFolder, cFolder, bFolder] });
      assert.deepEqual(getConfigPath(), c, "firebase.json is found first");
    },
  );

  firebaseTest("if no firebase config found, returns the first folder", () => {
    const a = createTemporaryDirectory({ debugLabel: "a" });
    const b = createTemporaryDirectory({ debugLabel: "b" });
    const c = createTemporaryDirectory({ debugLabel: "c" });

    const aFolder = createFake<vscode.WorkspaceFolder>({
      uri: vscode.Uri.file(a),
    });
    const bFolder = createFake<vscode.WorkspaceFolder>({
      uri: vscode.Uri.file(b),
    });
    const cFolder = createFake<vscode.WorkspaceFolder>({
      uri: vscode.Uri.file(c),
    });

    mock(workspace, { workspaceFolders: [aFolder, bFolder, cFolder] });
    assert.deepEqual(getConfigPath(), a);
  });
});

firebaseSuite("_readFirebaseConfig", () => {
  firebaseTest("parses firebase.json", () => {
    const expectedConfig = {
      emulators: {
        auth: {
          port: 9399,
        },
      },
    };

    const dir = createTemporaryDirectory();
    const filePath = createFile(
      dir,
      "firebase.json",
      JSON.stringify(expectedConfig),
    );

    const config = _readFirebaseConfig(vscode.Uri.file(filePath));
    assert.deepEqual(config?.requireValue!.data, expectedConfig);
  });

  firebaseTest("returns undefined if firebase.json is not found", () => {
    const dir = createTemporaryDirectory();

    const config = _readFirebaseConfig(
      vscode.Uri.file(path.join(dir, "firebase.json")),
    );
    assert.deepEqual(config, undefined);
  });

  firebaseTest("returns ResultError if firebase.json is invalid", () => {
    const dir = createTemporaryDirectory();
    const filePath = createFile(dir, "firebase.json", "invalid json");

    const config = _readFirebaseConfig(vscode.Uri.file(filePath));
    assert.ok(config instanceof ResultError);
    assert.ok(
      String(config.error).startsWith(
        `FirebaseError: There was an error loading ${filePath}:`,
      ),
    );
  });
});

firebaseSuite("_readRC", () => {
  firebaseTest("parses .firebaserc", () => {
    const expectedConfig = {
      projects: {
        default: "my-project",
      },
    };

    const dir = createTemporaryDirectory();
    const filePath = createFile(
      dir,
      ".firebaserc",
      JSON.stringify(expectedConfig),
    );

    const config = _readRC(vscode.Uri.file(filePath));
    assert.deepEqual(
      config?.requireValue!.data.projects,
      expectedConfig.projects,
    );
  });

  firebaseTest("returns empty ResultValue if .firebaserc is not found", () => {
    const dir = createTemporaryDirectory();

    const config = _readRC(vscode.Uri.file(path.join(dir, ".firebaserc")));
    assert.deepEqual(config, new ResultValue(undefined));
  });

  firebaseTest("returns ResultError if .firebaserc is invalid", () => {
    const dir = createTemporaryDirectory();
    const filePath = createFile(dir, ".firebaserc", "invalid json");

    const config = _readRC(vscode.Uri.file(filePath));
    assert.ok(config instanceof ResultError);
    assert.ok(config.error instanceof SyntaxError);
  });
});

firebaseSuite("_buildExcludeGlob", () => {
  firebaseTest("excludes only node_modules when files.exclude is unset", () => {
    assert.equal(_buildExcludeGlob(undefined), "**/node_modules");
    assert.equal(_buildExcludeGlob(null), "**/node_modules");
    assert.equal(_buildExcludeGlob({}), "**/node_modules");
  });

  firebaseTest("merges enabled files.exclude patterns", () => {
    assert.equal(
      _buildExcludeGlob({ "**/.worktrees": true, "**/.git": true }),
      "{**/node_modules,**/.worktrees,**/.git}",
    );
  });

  firebaseTest(
    "skips disabled, conditional, and brace-containing patterns",
    () => {
      assert.equal(
        _buildExcludeGlob({
          "**/.worktrees": true,
          "**/disabled": false,
          "**/*.js": { when: "$(basename).ts" },
          "**/*.{log,tmp}": true,
        }),
        "{**/node_modules,**/.worktrees}",
      );
    },
  );
});

firebaseSuite("_sortConfigUris", () => {
  teardown(() => resetGlobals());

  firebaseTest(
    "sorts root before .a/ and aaa/, dedupes, and preserves multi-root folder order",
    () => {
      const ws = setupMockTestWorkspaces(
        { debugLabel: "z-first" },
        { debugLabel: "a-second" },
      );
      const dirA = ws.byIndex(0)!.path;
      const dirB = ws.byIndex(1)!.path;

      const dotNestedA = vscode.Uri.file(path.join(dirA, ".a/firebase.json"));
      const alphaNestedA = vscode.Uri.file(
        path.join(dirA, "aaa/firebase.json"),
      );
      const deepA = vscode.Uri.file(path.join(dirA, ".a/nested/firebase.json"));
      const rootB = vscode.Uri.file(path.join(dirB, "firebase.json"));
      const rootA = vscode.Uri.file(path.join(dirA, "firebase.json"));

      const sorted = _sortConfigUris([
        deepA,
        dotNestedA,
        rootB,
        alphaNestedA,
        rootA,
        rootA,
      ]);
      assert.deepEqual(
        sorted.map((u) => u.fsPath),
        [
          rootA.fsPath,
          rootB.fsPath,
          dotNestedA.fsPath,
          alphaNestedA.fsPath,
          deepA.fsPath,
        ],
      );
    },
  );
});

firebaseSuite("_createWatcher", () => {
  // Those tests will impact global variables. We need to reset them after each test.
  teardown(() => resetGlobals());

  firebaseTest("waits until cwd is set before creating a watcher", async () => {
    const dir = createTemporaryDirectory();
    const factory = createFakeWatcherFactory();
    mock(workspace, {
      createFileSystemWatcher: (globPattern) =>
        factory.createFileSystemWatcher(globPattern),
    });
    mock(currentOptions, createFake<VsCodeOptions>({ cwd: undefined }));

    let resolved = false;
    const watcherPromise = _createWatcher("file").then((w) => {
      resolved = true;
      return w;
    });

    await Promise.resolve();
    assert.equal(resolved, false);
    assert.equal(factory.watchers.length, 0);

    currentOptions.value = createFake<VsCodeOptions>({ cwd: dir });
    const watcher = await watcherPromise;

    assert.equal(resolved, true);
    assert.equal(factory.watchers.length, 1);
    assert.equal(watcher, factory.watchers[0]);
    assert.equal(factory.watchers[0].baseUri?.fsPath, dir);
    assert.equal(factory.watchers[0].pattern, "file");
  });

  firebaseTest("creates a watcher for the given file", async () => {
    const dir = createTemporaryDirectory();
    const file = createFile(dir, "file", "content");
    const factory = createFakeWatcherFactory();
    mock(workspace, {
      createFileSystemWatcher: (globPattern) =>
        factory.createFileSystemWatcher(globPattern),
    });
    mock(currentOptions, createFake<VsCodeOptions>({ cwd: dir }));

    const watcher = await _createWatcher("file");
    assert.equal(factory.watchers.length, 1);
    assert.equal(factory.watchers[0].baseUri?.fsPath, dir);
    assert.equal(factory.watchers[0].pattern, "file");

    let changedUri: vscode.Uri | undefined;
    watcher?.onDidChange((e) => {
      changedUri = e;
    });

    factory.watchers[0].fireChange(vscode.Uri.file(file));
    assert.equal(changedUri?.fsPath, path.join(dir, "file"));
  });
});

firebaseSuite("registerConfig", () => {
  let activeContexts: vscode.ExtensionContext[] = [];
  const createContext = (overrides: Partial<vscode.ExtensionContext> = {}) => {
    const ctx = createFakeContext(overrides);
    activeContexts.push(ctx);
    return ctx;
  };

  // Dispose subscriptions before resetting globals so effects do not leak across tests.
  teardown(() => {
    for (const ctx of activeContexts) {
      ctx.subscriptions.forEach((sub) => sub.dispose());
      ctx.subscriptions.length = 0;
    }
    activeContexts = [];
    resetGlobals();
  });

  firebaseTest(
    "sets firebaseRC and firebaseConfig global variables on initial call",
    async () => {
      const expectedConfig = { emulators: { auth: { port: 9399 } } };
      const expectedRc = { projects: { default: "my-project" } };
      const broker = createTestBroker();
      setupMockTestWorkspaces({
        firebaseRc: expectedRc,
        firebaseConfig: expectedConfig,
      });

      const context = createContext();
      await registerConfig(context, broker);

      assert.deepEqual(
        broker.sentLogs.filter(
          (log) => log.message === "notifyFirebaseConfigListChanged",
        ),
        [
          {
            message: "notifyFirebaseConfigListChanged",
            args: [
              {
                values: ["firebase.json"],
                selected: "firebase.json",
              },
            ],
          },
        ],
      );

      assert.deepEqual(
        firebaseConfig.value!.requireValue!.data,
        expectedConfig,
      );
      assert.deepEqual(
        firebaseRC.value!.requireValue!.data.projects,
        expectedRc.projects,
      );
    },
  );

  firebaseTest(
    "when firebaseRC signal changes, calls notifyFirebaseConfig",
    async () => {
      const initialRC = { projects: { default: "my-project" } };
      const newRC = { projects: { default: "my-new-project" } };
      const broker = createTestBroker();
      setupMockTestWorkspaces({
        firebaseRc: initialRC,
        firebaseConfig: {},
      });

      const context = createContext();
      await registerConfig(context, broker);
      broker.sentLogs.length = 0;

      firebaseRC.value = new ResultValue(
        new RC(firebaseRC.value!.requireValue!.path, newRC),
      );

      assert.deepEqual(broker.sentLogs, [
        {
          message: "notifyFirebaseConfig",
          args: [
            {
              firebaseJson: {
                value: {},
                error: undefined,
              },
              firebaseRC: {
                value: {
                  etags: {},
                  projects: {
                    default: "my-new-project",
                  },
                  targets: {},
                },
                error: undefined,
              },
            },
          ],
        },
      ]);
    },
  );

  firebaseTest(
    "when firebaseConfig signal changes, calls notifyFirebaseConfig",
    async () => {
      const initialConfig = { emulators: { auth: { port: 9399 } } };
      const newConfig = { emulators: { auth: { port: 9499 } } };
      const broker = createTestBroker();
      const workspaces = setupMockTestWorkspaces({
        firebaseConfig: initialConfig,
      });

      const context = createContext();
      await registerConfig(context, broker);
      broker.sentLogs.length = 0;

      const configPath = workspaces.byIndex(0)!.firebaseConfigPath;
      fs.writeFileSync(configPath, JSON.stringify(newConfig));
      const configWatcher = workspaces.watchers.find(
        (w) => w.pattern === "**/firebase.json",
      );
      assert.ok(configWatcher);
      configWatcher.fireChange(vscode.Uri.file(configPath));

      assert.deepEqual(broker.sentLogs, [
        {
          message: "notifyFirebaseConfig",
          args: [
            {
              firebaseJson: {
                value: {
                  emulators: {
                    auth: {
                      port: 9499,
                    },
                  },
                },
                error: undefined,
              },
              firebaseRC: {
                value: undefined,
                error: undefined,
              },
            },
          ],
        },
      ]);
    },
  );

  firebaseTest("supports undefined working directory", async () => {
    const dir = createTemporaryDirectory();
    const factory = createFakeWatcherFactory();
    mock(workspace, {
      workspaceFolders: undefined,
      getConfiguration: (() =>
        createFake<vscode.WorkspaceConfiguration>({
          get: () => undefined,
        })) as any,
      findFiles: async () => [],
      createFileSystemWatcher: (globPattern) =>
        factory.createFileSystemWatcher(globPattern),
    });
    mock(currentOptions, { ...currentOptions.value, cwd: undefined });

    const broker = createTestBroker();
    const context = createContext();
    const pending = registerConfig(context, broker);

    await Promise.resolve();
    currentOptions.value = { ...currentOptions.value, cwd: dir };
    await pending;
  });

  firebaseTest("disposes of the watchers when disposed", async () => {
    const broker = createTestBroker();
    const workspaces = setupMockTestWorkspaces({
      firebaseConfig: {},
    });

    const context = createContext();
    await registerConfig(context, broker);
    broker.sentLogs.length = 0;

    assert.equal(workspaces.watchers.length, 3);
    assert.ok(workspaces.watchers.every((w) => !w.disposed));
    assert.deepEqual(Object.keys(broker.onListeners).sort(), [
      "getInitialData",
      "getInitialFirebaseConfigList",
      "selectFirebaseConfig",
    ]);

    context.subscriptions.forEach((sub) => sub.dispose());

    assert.ok(workspaces.watchers.every((w) => w.disposed));
    assert.deepEqual(Object.keys(broker.onListeners), []);

    firebaseConfig.value = new ResultValue(new Config(""));
    firebaseRC.value = new ResultValue(new RC());

    // Notifying firebaseConfig and firebaseRC should not call notifyFirebaseConfig
    assert.deepEqual(broker.sentLogs, []);
  });

  firebaseTest(
    "listens to create/update/delete events on selected vs unselected firebase.json and .firebaserc",
    async () => {
      const broker = createTestBroker();
      const workspaces = setupMockTestWorkspaces({
        firebaseConfig: { emulators: { auth: { port: 9000 } } },
        files: {
          "sub/firebase.json": JSON.stringify({
            emulators: { auth: { port: 9999 } },
          }),
        },
      });
      const dir = workspaces.byIndex(0)!.path;
      const rootConfigPath = workspaces.byIndex(0)!.firebaseConfigPath;
      const subConfigPath = path.join(dir, "sub/firebase.json");
      const rcFile = workspaces.byIndex(0)!.firebaseRCPath;

      const context = createContext();
      await registerConfig(context, broker);
      broker.sentLogs.length = 0;

      const configWatcher = workspaces.watchers.find(
        (w) => w.pattern === "**/firebase.json",
      );
      const rcWatcher = workspaces.watchers.find((w) => w.pattern === rcFile);
      assert.ok(configWatcher);
      assert.ok(rcWatcher);

      // .firebaserc create and update events reload firebaseRC.
      fs.writeFileSync(
        rcFile,
        JSON.stringify({ projects: { default: "create" } }),
      );
      rcWatcher.fireCreate(vscode.Uri.file(rcFile));
      assert.deepEqual(
        broker.sentLogs[broker.sentLogs.length - 1]?.args[0].firebaseRC.value
          .projects,
        { default: "create" },
      );

      fs.writeFileSync(
        rcFile,
        JSON.stringify({ projects: { default: "update" } }),
      );
      rcWatcher.fireChange(vscode.Uri.file(rcFile));
      assert.deepEqual(
        broker.sentLogs[broker.sentLogs.length - 1]?.args[0].firebaseRC.value
          .projects,
        { default: "update" },
      );

      // Editing a non-selected config must NOT reload firebaseConfig.
      const prevSentCount = broker.sentLogs.length;
      fs.writeFileSync(
        subConfigPath,
        JSON.stringify({ emulators: { auth: { port: 7777 } } }),
      );
      configWatcher.fireChange(vscode.Uri.file(subConfigPath));
      assert.equal(broker.sentLogs.length, prevSentCount);
      assert.equal(
        firebaseConfig.value?.requireValue?.get("emulators.auth.port"),
        9000,
      );

      // Editing the selected config MUST reload firebaseConfig.
      fs.writeFileSync(
        rootConfigPath,
        JSON.stringify({ emulators: { auth: { port: 9123 } } }),
      );
      configWatcher.fireChange(vscode.Uri.file(rootConfigPath));
      assert.equal(
        firebaseConfig.value?.requireValue?.get("emulators.auth.port"),
        9123,
      );

      // Deleting the selected config switches to sub/firebase.json.
      fs.unlinkSync(rootConfigPath);
      configWatcher.fireDelete(vscode.Uri.file(rootConfigPath));
      await waitForCondition(
        () =>
          firebaseConfig.value?.requireValue?.get("emulators.auth.port") ===
          7777,
      );
      assert.equal(
        firebaseConfig.value?.requireValue?.get("emulators.auth.port"),
        7777,
      );
    },
  );

  firebaseTest(
    "prefers the shallowest firebase.json even when nested paths sort first alphabetically",
    async () => {
      const broker = createTestBroker();
      const ws = setupMockTestWorkspaces({
        firebaseConfig: { emulators: { auth: { port: 9001 } } },
        files: {
          ".a/firebase.json": JSON.stringify({
            emulators: { auth: { port: 9002 } },
          }),
          "aaa/firebase.json": JSON.stringify({
            emulators: { auth: { port: 9003 } },
          }),
        },
      });
      const root = ws.byIndex(0)!.path;

      const context = createContext();
      await registerConfig(context, broker);

      assert.equal(
        selectedFirebaseConfigUri.value?.fsPath,
        path.join(root, "firebase.json"),
      );
      assert.equal(
        firebaseConfig.value?.requireValue?.get("emulators.auth.port"),
        9001,
      );
      assert.deepEqual(
        allFirebaseConfigsUris.value.map((u) => u.fsPath),
        [
          path.join(root, "firebase.json"),
          path.join(root, ".a/firebase.json"),
          path.join(root, "aaa/firebase.json"),
        ],
      );

      // Creating a shallower/new config keeps the list sorted and deduped.
      const configWatcher = ws.watchers.find(
        (w) => w.pattern === "**/firebase.json",
      );
      assert.ok(configWatcher);
      const bConfig = path.join(root, "b/firebase.json");
      fs.mkdirSync(path.dirname(bConfig), { recursive: true });
      fs.writeFileSync(bConfig, JSON.stringify({}));
      configWatcher.fireCreate(vscode.Uri.file(bConfig));
      configWatcher.fireCreate(vscode.Uri.file(bConfig));
      await waitForCondition(() => allFirebaseConfigsUris.value.length === 4);

      assert.deepEqual(
        allFirebaseConfigsUris.value.map((u) => u.fsPath),
        [
          path.join(root, "firebase.json"),
          path.join(root, ".a/firebase.json"),
          path.join(root, "aaa/firebase.json"),
          bConfig,
        ],
      );
    },
  );

  firebaseTest("handles getInitialData requests", async () => {
    const broker = createTestBroker();
    setupMockTestWorkspaces({
      firebaseRc: { projects: { default: "my-project" } },
      firebaseConfig: { emulators: { auth: { port: 9399 } } },
    });

    const context = createContext();
    await registerConfig(context, broker);
    broker.sentLogs.length = 0;

    broker.simulateOn("getInitialData");

    assert.deepEqual(broker.sentLogs, [
      {
        message: "notifyFirebaseConfig",
        args: [
          {
            firebaseJson: {
              value: {
                emulators: {
                  auth: {
                    port: 9399,
                  },
                },
              },
              error: undefined,
            },
            firebaseRC: {
              value: {
                etags: {},
                projects: {
                  default: "my-project",
                },
                targets: {},
              },
              error: undefined,
            },
          },
        ],
      },
    ]);
  });

  firebaseTest(
    "persists explicit selection across reloads and clears stale key",
    async () => {
      const broker1 = createTestBroker();
      const ws = setupMockTestWorkspaces({
        firebaseConfig: { emulators: { auth: { port: 9001 } } },
        files: {
          "sub/firebase.json": JSON.stringify({
            emulators: { auth: { port: 9002 } },
          }),
        },
      });
      const root = ws.byIndex(0)!.path;
      const rootConfig = path.join(root, "firebase.json");
      const subConfig = path.join(root, "sub/firebase.json");

      const context1 = createContext();
      await registerConfig(context1, broker1);
      assert.equal(selectedFirebaseConfigUri.value?.fsPath, rootConfig);
      assert.equal(
        context1.workspaceState.get(SELECTED_CONFIG_STATE_KEY),
        undefined,
      );

      // Explicit pick persists and survives reload sharing workspaceState.
      broker1.simulateOn("selectFirebaseConfig", "sub/firebase.json");
      assert.equal(selectedFirebaseConfigUri.value?.fsPath, subConfig);
      assert.equal(
        context1.workspaceState.get(SELECTED_CONFIG_STATE_KEY),
        vscode.Uri.file(subConfig).toString(),
      );

      context1.subscriptions.forEach((s) => s.dispose());
      context1.subscriptions.length = 0;
      resetGlobals();

      const broker2 = createTestBroker();
      const context2 = createContext({
        workspaceState: context1.workspaceState,
      });
      await registerConfig(context2, broker2);
      assert.equal(selectedFirebaseConfigUri.value?.fsPath, subConfig);

      // Deleting persisted config while closed clears key and selects root.
      context2.subscriptions.forEach((s) => s.dispose());
      context2.subscriptions.length = 0;
      fs.rmSync(path.join(root, "sub"), { recursive: true, force: true });
      resetGlobals();

      const broker3 = createTestBroker();
      const context3 = createContext({
        workspaceState: context2.workspaceState,
      });
      await registerConfig(context3, broker3);
      assert.equal(selectedFirebaseConfigUri.value?.fsPath, rootConfig);
      assert.equal(
        context3.workspaceState.get(SELECTED_CONFIG_STATE_KEY),
        undefined,
      );
    },
  );

  firebaseTest(
    "with no explicit pick, follows a newly created root firebase.json",
    async () => {
      const broker = createTestBroker();
      const ws = setupMockTestWorkspaces({
        files: {
          "sub/firebase.json": JSON.stringify({
            emulators: { auth: { port: 9002 } },
          }),
        },
      });
      const root = ws.byIndex(0)!.path;
      const rootConfig = path.join(root, "firebase.json");
      const subConfig = path.join(root, "sub/firebase.json");

      const context = createContext();
      await registerConfig(context, broker);
      assert.equal(selectedFirebaseConfigUri.value?.fsPath, subConfig);

      const configWatcher = ws.watchers.find(
        (w) => w.pattern === "**/firebase.json",
      );
      assert.ok(configWatcher);
      fs.writeFileSync(
        rootConfig,
        JSON.stringify({ emulators: { auth: { port: 9001 } } }),
      );
      configWatcher.fireCreate(vscode.Uri.file(rootConfig));
      await waitForCondition(
        () => selectedFirebaseConfigUri.value?.fsPath === rootConfig,
      );

      assert.equal(selectedFirebaseConfigUri.value?.fsPath, rootConfig);
    },
  );

  firebaseTest(
    "ignores newly created firebase.json under an excluded folder",
    async () => {
      const broker = createTestBroker();
      const ws = setupMockTestWorkspaces({
        firebaseConfig: {},
        filesExclude: { "**/.worktrees": true },
      });
      const root = ws.byIndex(0)!.path;
      const rootConfig = path.join(root, "firebase.json");

      const context = createContext();
      await registerConfig(context, broker);

      const configWatcher = ws.watchers.find(
        (w) => w.pattern === "**/firebase.json",
      );
      assert.ok(configWatcher);

      const excludedConfig = path.join(root, ".worktrees/wt2/firebase.json");
      fs.mkdirSync(path.dirname(excludedConfig), { recursive: true });
      fs.writeFileSync(excludedConfig, JSON.stringify({}));
      configWatcher.fireCreate(vscode.Uri.file(excludedConfig));

      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(
        allFirebaseConfigsUris.value.map((u) => u.fsPath),
        [rootConfig],
      );
    },
  );

  firebaseTest(
    "toggling files.exclude removes and restores a config",
    async () => {
      const broker = createTestBroker();
      const ws = setupMockTestWorkspaces({
        firebaseConfig: {},
        files: {
          "apps/sub/firebase.json": JSON.stringify({}),
        },
      });
      const root = ws.byIndex(0)!.path;
      const rootConfig = path.join(root, "firebase.json");
      const subConfig = path.join(root, "apps/sub/firebase.json");

      const context = createContext();
      await registerConfig(context, broker);

      broker.simulateOn("selectFirebaseConfig", "apps/sub/firebase.json");
      assert.equal(selectedFirebaseConfigUri.value?.fsPath, subConfig);

      // Exclude apps/sub -> removed from list, key cleared, selection moves to root.
      ws.setFilesExclude(0, { "**/apps/sub": true });
      ws.fireConfigChange("files.exclude");

      await waitForCondition(
        () =>
          allFirebaseConfigsUris.value.length === 1 &&
          selectedFirebaseConfigUri.value?.fsPath === rootConfig,
      );
      assert.equal(
        context.workspaceState.get(SELECTED_CONFIG_STATE_KEY),
        undefined,
      );

      // Restore apps/sub by clearing files.exclude -> reappears in list.
      ws.setFilesExclude(0, {});
      ws.fireConfigChange("files.exclude");
      await waitForCondition(() => allFirebaseConfigsUris.value.length === 2);
      assert.deepEqual(
        allFirebaseConfigsUris.value.map((u) => u.fsPath),
        [rootConfig, subConfig],
      );
    },
  );

  firebaseTest(
    "watches selected config with file-path RelativePattern base, disposes on switch/dispose, and prunes on onDidDelete when recursive watcher is silent",
    async () => {
      const broker = createTestBroker();
      const ws = setupMockTestWorkspaces({
        firebaseConfig: {},
        files: {
          ".worktrees/wt1/firebase.json": JSON.stringify({}),
        },
      });
      const root = ws.byIndex(0)!.path;
      const rootConfig = path.join(root, "firebase.json");
      const worktreeConfig = path.join(root, ".worktrees/wt1/firebase.json");

      const findFileBaseWatchers = (targetFsPath: string) =>
        ws.watchers.filter(
          (w) =>
            w.globPattern instanceof vscode.RelativePattern &&
            path.normalize(w.globPattern.baseUri.fsPath) ===
              path.normalize(targetFsPath) &&
            w.globPattern.pattern === "*",
        );

      const context = createContext();
      await registerConfig(context, broker);

      const initialRootWatchers = findFileBaseWatchers(rootConfig);
      assert.equal(initialRootWatchers.length, 1);
      assert.equal(initialRootWatchers[0].disposed, false);

      broker.simulateOn("selectFirebaseConfig", ".worktrees/wt1/firebase.json");
      assert.equal(selectedFirebaseConfigUri.value?.fsPath, worktreeConfig);
      assert.equal(
        context.workspaceState.get(SELECTED_CONFIG_STATE_KEY),
        vscode.Uri.file(worktreeConfig).toString(),
      );

      // Switching selection disposes the previous file-base watcher.
      assert.equal(initialRootWatchers[0].disposed, true);
      const activeWt1Watchers = findFileBaseWatchers(worktreeConfig).filter(
        (w) => !w.disposed,
      );
      assert.equal(activeWt1Watchers.length, 1);

      // Delete wt1 on disk and fire ONLY the selected-file watcher's onDidDelete.
      fs.rmSync(path.join(root, ".worktrees/wt1"), {
        recursive: true,
        force: true,
      });
      activeWt1Watchers[0].fireDelete(vscode.Uri.file(worktreeConfig));
      await waitForCondition(
        () => selectedFirebaseConfigUri.value?.fsPath === rootConfig,
      );

      assert.deepEqual(
        allFirebaseConfigsUris.value.map((u) => u.fsPath),
        [rootConfig],
      );
      assert.equal(selectedFirebaseConfigUri.value?.fsPath, rootConfig);
      assert.equal(
        context.workspaceState.get(SELECTED_CONFIG_STATE_KEY),
        undefined,
      );
      assert.equal(activeWt1Watchers[0].disposed, true);

      const activeRootAfter = findFileBaseWatchers(rootConfig).filter(
        (w) => !w.disposed,
      );
      assert.equal(activeRootAfter.length, 1);

      context.subscriptions.forEach((s) => s.dispose());
      context.subscriptions.length = 0;
      assert.equal(activeRootAfter[0].disposed, true);
    },
  );
});
