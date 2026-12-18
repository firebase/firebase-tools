import { Disposable, FileSystemWatcher } from "vscode";
import * as vscode from "vscode";
import path from "path";
import fs from "fs";
import { currentOptions } from "../options";
import { ExtensionBrokerImpl } from "../extension-broker";
import { RC, RCData } from "../../../src/rc";
import { Config } from "../../../src/config";
import { globalSignal } from "../utils/globals";
import { workspace } from "../utils/test_hooks";
import { ValueOrError } from "../../common/messaging/protocol";
import { firstWhereDefined, onChange } from "../utils/signal";
import { Result, ResultError, ResultValue } from "../result";
import { FirebaseConfig } from "../firebaseConfig";
import { batch, computed, effect } from "@preact/signals-react";

const NODE_MODULES_GLOB = "**/node_modules";

export const SELECTED_CONFIG_STATE_KEY = "firebase.selectedFirebaseConfigUri";

export const allFirebaseConfigsUris = globalSignal<Array<vscode.Uri>>([]);

export const selectedFirebaseConfigUri = globalSignal<vscode.Uri | undefined>(
  undefined,
);

/**
 * The firebase.json configs.
 *
 * `undefined` means that the extension has yet to load the file.
 * {@link ResultValue} with an `undefined` value means that the file was not found.
 * {@link ResultError} means that the file was found but the parsing failed.
 *
 * This enables the UI to differentiate between "no config" and "error reading config",
 * and also await for configs to be loaded (thanks to the {@link firstWhereDefined} util)
 */
export const firebaseConfig = globalSignal<
  Result<Config | undefined> | undefined
>(undefined);

const selectedRCUri = computed(() => {
  const configUri = selectedFirebaseConfigUri.value;
  if (!configUri) {
    return undefined;
  }

  const folderPath = path.dirname(configUri.fsPath);
  return vscode.Uri.file(path.join(folderPath, ".firebaserc"));
});

/**
 * The .firebaserc configs.
 *
 * `undefined` means that the extension has yet to load the file.
 * {@link ResultValue} with an `undefined` value means that the file was not found.
 * {@link ResultError} means that the file was found but the parsing failed.
 *
 * This enables the UI to differentiate between "no config" and "error reading config",
 * and also await for configs to be loaded (thanks to the {@link firstWhereDefined} util)
 */
export const firebaseRC = globalSignal<Result<RC | undefined> | undefined>(
  undefined,
);

/**
 * Write new default project to .firebaserc
 */
export async function updateFirebaseRCProject(values: {
  projectAlias?: {
    alias: string;
    projectId: string;
  };
}) {
  let didChange = false;
  const newRCPath = path.join(currentOptions.value.cwd!, ".firebaserc");
  const isNewRC = !firebaseRC.value?.tryReadValue;

  const rc = firebaseRC.value?.tryReadValue ?? new RC(newRCPath, {});

  if (
    values.projectAlias &&
    rc.resolveAlias(values.projectAlias.alias) !== values.projectAlias.projectId
  ) {
    rc.addProjectAlias(
      values.projectAlias.alias,
      values.projectAlias.projectId,
    );
    rc.save();
    if (isNewRC) {
      firebaseRC.value = _readRC(vscode.Uri.file(newRCPath));
    }
  }
}

function notifyFirebaseConfig(broker: ExtensionBrokerImpl) {
  broker.send("notifyFirebaseConfig", {
    firebaseJson: firebaseConfig.value?.switchCase<
      ValueOrError<FirebaseConfig | undefined> | undefined
    >(
      (value) => ({ value: value?.data, error: undefined }),
      (error) => ({ value: undefined, error: `${error}` }),
    ),
    firebaseRC: firebaseRC.value?.switchCase<
      ValueOrError<RCData | undefined> | undefined
    >(
      (value) => ({
        value: value?.data,
        error: undefined,
      }),
      (error) => ({ value: undefined, error: `${error}` }),
    ),
  });
}

function displayStringForUri(uri: vscode.Uri): string {
  const asRelPath =
    workspace.value?.asRelativePath ?? vscode.workspace.asRelativePath;
  return asRelPath(uri);
}

function notifyFirebaseConfigListChanged(broker: ExtensionBrokerImpl) {
  broker.send("notifyFirebaseConfigListChanged", {
    values: allFirebaseConfigsUris.value.map(displayStringForUri),
    selected: selectedFirebaseConfigUri.value
      ? displayStringForUri(selectedFirebaseConfigUri.value)
      : undefined,
  });
}

async function registerRc(
  context: vscode.ExtensionContext,
  broker: ExtensionBrokerImpl,
) {
  context.subscriptions.push({
    dispose: effect(() => {
      firebaseRC.value = undefined;

      const rcUri = selectedRCUri.value;
      if (!rcUri) {
        return;
      }

      const watcher = workspace.value.createFileSystemWatcher(rcUri.fsPath);

      watcher.onDidChange(() => (firebaseRC.value = _readRC(rcUri)));
      watcher.onDidCreate(() => (firebaseRC.value = _readRC(rcUri)));
      // TODO handle deletion of .firebaserc/.firebase.json/firemat.yaml
      watcher.onDidDelete(() => (firebaseRC.value = undefined));

      firebaseRC.value = _readRC(rcUri);

      return () => {
        watcher.dispose();
      };
    }),
  });

  context.subscriptions.push({
    dispose: onChange(firebaseRC, () => notifyFirebaseConfig(broker)),
  });

  context.subscriptions.push({
    dispose: effect(() => {
      const rc = firebaseRC.value;
      if (rc instanceof ResultError) {
        vscode.window.showErrorMessage(
          `Error reading .firebaserc:\n${rc.error}`,
        );
      }
    }),
  });
}

let activeRefreshFn: (() => Promise<void>) | undefined;

export const configRefreshTrigger = globalSignal<number>(0);

export async function refreshFirebaseConfigs(): Promise<void> {
  if (activeRefreshFn) {
    await activeRefreshFn();
  } else {
    allFirebaseConfigsUris.value = _sortConfigUris(
      await findFiles("**/firebase.json"),
    );
  }
  configRefreshTrigger.value = configRefreshTrigger.peek() + 1;
}

function isSameFsPath(a?: vscode.Uri, b?: vscode.Uri): boolean {
  if (!a || !b) {
    return a === b;
  }
  return path.normalize(a.fsPath) === path.normalize(b.fsPath);
}

async function registerFirebaseConfig(
  context: vscode.ExtensionContext,
  broker: ExtensionBrokerImpl,
) {
  const firebaseJsonPattern = "**/firebase.json";
  let hasExplicitSelection = false;
  let refreshGeneration = 0;
  let disposed = false;

  const clearPersistedSelection = () => {
    hasExplicitSelection = false;
    void context.workspaceState?.update(SELECTED_CONFIG_STATE_KEY, undefined);
  };

  const applyDiscoveredUris = (uris: vscode.Uri[]) => {
    const sorted = _sortConfigUris(uris);
    const persisted = context.workspaceState?.get<string>(
      SELECTED_CONFIG_STATE_KEY,
    );
    const current = selectedFirebaseConfigUri.peek();

    batch(() => {
      allFirebaseConfigsUris.value = sorted;

      if (hasExplicitSelection && current) {
        const stillValid = sorted.find((u) => isSameFsPath(u, current));
        if (stillValid) {
          if (!isSameFsPath(stillValid, current)) {
            selectedFirebaseConfigUri.value = stillValid;
          }
          return;
        }
        clearPersistedSelection();
      } else if (persisted) {
        const matched = sorted.find(
          (u) =>
            u.toString() === persisted ||
            path.normalize(u.fsPath) === path.normalize(persisted),
        );
        if (matched && fs.existsSync(matched.fsPath)) {
          hasExplicitSelection = true;
          if (!isSameFsPath(matched, current)) {
            selectedFirebaseConfigUri.value = matched;
          }
          return;
        }
        clearPersistedSelection();
      }

      if (!isSameFsPath(sorted[0], current)) {
        selectedFirebaseConfigUri.value = sorted[0];
      }
    });
  };

  const refresh = async () => {
    const gen = ++refreshGeneration;
    const uris = await findFiles(firebaseJsonPattern);
    if (disposed || gen !== refreshGeneration) {
      return;
    }
    applyDiscoveredUris(uris);
  };
  activeRefreshFn = refresh;
  context.subscriptions.push({
    dispose: () => {
      disposed = true;
      if (activeRefreshFn === refresh) {
        activeRefreshFn = undefined;
      }
    },
  });

  await refresh();

  const configWatcher = await _createWatcher(firebaseJsonPattern);
  // Track the URI of any firebase.json in the project.
  if (configWatcher) {
    context.subscriptions.push(configWatcher);

    // We don't listen to changes here, as we'll only watch the selected config.
    configWatcher.onDidCreate(() => {
      void refresh();
    });
    configWatcher.onDidDelete(() => {
      void refresh();
    });
  }

  const configChangeSub = workspace.value?.onDidChangeConfiguration?.((e) => {
    if (e.affectsConfiguration("files.exclude")) {
      void refresh();
    }
  });
  if (configChangeSub) {
    context.subscriptions.push(configChangeSub);
  }

  context.subscriptions.push({
    dispose: onChange(firebaseConfig, () => notifyFirebaseConfig(broker)),
  });

  // When no config is selected, or the selected config is deleted or excluded, select the first one.
  // With no explicit pick, follow the highest-priority config when the list updates.
  context.subscriptions.push({
    dispose: effect(() => {
      const configUri = selectedFirebaseConfigUri.value;
      // We watch all config URIs before selecting one, so that when deleting the selected
      // config, the effect runs again and selects a new one.
      const allConfigUris = allFirebaseConfigsUris.value;
      if (
        configUri &&
        fs.existsSync(configUri.fsPath) &&
        allConfigUris.some((u) => isSameFsPath(u, configUri))
      ) {
        if (
          !hasExplicitSelection &&
          allConfigUris[0] &&
          !isSameFsPath(allConfigUris[0], configUri)
        ) {
          selectedFirebaseConfigUri.value = allConfigUris[0];
        }
        return;
      }

      if (hasExplicitSelection) {
        clearPersistedSelection();
      }
      if (!isSameFsPath(allConfigUris[0], configUri)) {
        selectedFirebaseConfigUri.value = allConfigUris[0];
      }
    }),
  });

  // VS Code's recursive "**/firebase.json" watcher respects files.watcherExclude,
  // and a non-recursive directory-base watcher misses deletion when the selected
  // folder itself is removed. Watch the selected config file directly (file-path
  // RelativePattern base with "*") so deletion still refreshes without focus change.
  context.subscriptions.push({
    dispose: effect(() => {
      const configUri = selectedFirebaseConfigUri.value;
      if (!configUri) {
        return;
      }

      const watcher = workspace.value?.createFileSystemWatcher?.(
        new vscode.RelativePattern(vscode.Uri.file(configUri.fsPath), "*"),
      );
      if (!watcher) {
        return;
      }

      const deleteSub = watcher.onDidDelete(() => {
        void refresh();
      });

      return () => {
        deleteSub.dispose();
        watcher.dispose();
      };
    }),
  });

  let disposable: Disposable | undefined;
  context.subscriptions.push({ dispose: () => disposable?.dispose() });
  context.subscriptions.push({
    dispose: effect(() => {
      disposable?.dispose();
      disposable = undefined;
      firebaseRC.value = undefined;

      const configUri = selectedFirebaseConfigUri.value;
      if (!configUri) {
        firebaseConfig.value = undefined;
        return;
      }

      disposable = configWatcher?.onDidChange((uri) => {
        // ignore changes from firebase.json files that are not the selected one
        if (uri.fsPath === configUri.fsPath) {
          firebaseConfig.value = _readFirebaseConfig(configUri);
        }
      });

      firebaseConfig.value = _readFirebaseConfig(configUri);
    }),
  });

  // Bind the list of URIs to webviews
  context.subscriptions.push({
    dispose: effect(() => {
      // Listen to changes
      allFirebaseConfigsUris.value;
      selectedFirebaseConfigUri.value;

      notifyFirebaseConfigListChanged(broker);
    }),
  });
  context.subscriptions.push({
    dispose: broker.on("getInitialFirebaseConfigList", () => {
      notifyFirebaseConfigListChanged(broker);
    }),
  });
  context.subscriptions.push({
    dispose: broker.on("selectFirebaseConfig", (uri) => {
      const match = allFirebaseConfigsUris.value.find(
        (u) => displayStringForUri(u) === uri,
      );
      if (!match) {
        return;
      }
      hasExplicitSelection = true;
      selectedFirebaseConfigUri.value = match;
      void context.workspaceState?.update(
        SELECTED_CONFIG_STATE_KEY,
        match.toString(),
      );
    }),
  });
}

export async function registerConfig(
  context: vscode.ExtensionContext,
  broker: ExtensionBrokerImpl,
) {
  // On getInitialData, forcibly notifies the extension.
  context.subscriptions.push({
    dispose: broker.on("getInitialData", () => {
      notifyFirebaseConfig(broker);
    }),
  });

  // Register configs before RC as the path to RC depends on the path to configs.
  await registerFirebaseConfig(context, broker);
  await registerRc(context, broker);
}

/** @internal */
export function _readRC(uri: vscode.Uri): Result<RC | undefined> {
  return Result.guard(() => {
    // RC.loadFile silences errors and returns a non-empty object if the rc file is
    // missing. Let's load it ourselves.

    if (!fs.existsSync(uri.fsPath)) {
      return undefined;
    }

    const json = fs.readFileSync(uri.fsPath);
    const data = JSON.parse(json.toString());

    return new RC(uri.fsPath, data);
  });
}

/** @internal */
export function _readFirebaseConfig(
  uri: vscode.Uri,
): Result<Config | undefined> | undefined {
  const result = Result.guard(() => {
    const config = Config.load({ configPath: uri.fsPath });
    if (!config) {
      // Config.load may return null. We transform it to undefined.
      return undefined;
    }

    return config;
  });

  if (result instanceof ResultError && (result.error as any).status === 404) {
    return undefined;
  }

  return result;
}

/** @internal */
export async function _createWatcher(
  file: string,
): Promise<FileSystemWatcher | undefined> {
  const cwdSignal = computed(() => currentOptions.value.cwd);
  const cwd = await firstWhereDefined(cwdSignal);

  return workspace.value.createFileSystemWatcher(
    // Using RelativePattern enables tests to use watchers too.
    new vscode.RelativePattern(vscode.Uri.file(cwd), file),
  );
}

async function findFiles(file: string) {
  const ws = workspace.value;
  if (!ws) {
    return [];
  }
  const filesExclude = ws
    .getConfiguration("files")
    .get<Record<string, unknown> | null>("exclude");
  return ws.findFiles(file, _buildExcludeGlob(filesExclude));
}

/**
 * Passing an explicit exclude to `findFiles` disables `files.exclude`, so we
 * merge its patterns into the exclude glob ourselves. Otherwise, configs in
 * hidden folders (such as git worktrees) are picked up.
 *
 * @internal
 */
export function _buildExcludeGlob(
  filesExclude?: Record<string, unknown> | null,
): string {
  const patterns = Object.entries(filesExclude ?? {})
    // Conditional (`{ when: ... }`) entries can't be expressed as a glob, and
    // VS Code globs don't support nested braces, so both are skipped.
    .filter(([pattern, value]) => value === true && !pattern.includes("{"))
    .map(([pattern]) => pattern);
  if (!patterns.length) {
    return NODE_MODULES_GLOB;
  }
  return `{${[NODE_MODULES_GLOB, ...patterns].join(",")}}`;
}

function getOwningWorkspaceFolder(uri: vscode.Uri): {
  folder?: vscode.WorkspaceFolder;
  index: number;
} {
  const folders = workspace.value?.workspaceFolders ?? [];
  const normalizedTarget = path.normalize(uri.fsPath);
  let bestMatch:
    | { folder: vscode.WorkspaceFolder; index: number; len: number }
    | undefined;

  for (let i = 0; i < folders.length; i++) {
    const folder = folders[i];
    const folderPath = path.normalize(folder.uri.fsPath);
    const rel = path.relative(folderPath, normalizedTarget);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      if (!bestMatch || folderPath.length > bestMatch.len) {
        bestMatch = {
          folder,
          index: folder.index ?? i,
          len: folderPath.length,
        };
      }
    }
  }

  if (bestMatch) {
    return { folder: bestMatch.folder, index: bestMatch.index };
  }
  return { folder: undefined, index: Number.MAX_SAFE_INTEGER };
}

/** @internal */
export function _sortConfigUris(uris: readonly vscode.Uri[]): vscode.Uri[] {
  const deduped = new Map<string, vscode.Uri>();
  for (const uri of uris) {
    const key = path.normalize(uri.fsPath);
    if (!deduped.has(key)) {
      deduped.set(key, uri);
    }
  }

  const entries = Array.from(deduped.values()).map((uri) => {
    const { folder, index } = getOwningWorkspaceFolder(uri);
    const baseDir = folder?.uri.fsPath;
    let depth = Number.MAX_SAFE_INTEGER;
    let relKey = uri.fsPath;
    if (baseDir) {
      const relDir = path.relative(baseDir, path.dirname(uri.fsPath));
      depth =
        relDir === "" || relDir === "."
          ? 0
          : relDir.split(path.sep).filter(Boolean).length;
      const relFile = path.relative(baseDir, uri.fsPath);
      relKey = relFile.split(path.sep).join("/");
    }
    return { uri, depth, folderIndex: index, relKey };
  });

  entries.sort((a, b) => {
    if (a.depth !== b.depth) {
      return a.depth - b.depth;
    }
    if (a.folderIndex !== b.folderIndex) {
      return a.folderIndex - b.folderIndex;
    }
    if (a.relKey < b.relKey) {
      return -1;
    }
    if (a.relKey > b.relKey) {
      return 1;
    }
    if (a.uri.fsPath < b.uri.fsPath) {
      return -1;
    }
    if (a.uri.fsPath > b.uri.fsPath) {
      return 1;
    }
    return 0;
  });

  return entries.map((e) => e.uri);
}

export function getRootFolders() {
  const ws = workspace.value;
  if (!ws) {
    return [];
  }
  const folders = ws.workspaceFolders
    ? ws.workspaceFolders.map((wf) => wf.uri.fsPath)
    : [];
  if (ws.workspaceFile) {
    folders.push(path.dirname(ws.workspaceFile.fsPath));
  }
  return Array.from(new Set(folders));
}

export function getConfigPath(): string | undefined {
  // Usually there's only one root folder unless someone is using a
  // multi-root VS Code workspace.
  // https://code.visualstudio.com/docs/editor/multi-root-workspaces
  // We are trying to play it safe by assigning the cwd
  // based on where a .firebaserc or firebase.json was found but if
  // the user hasn't run firebase init there won't be one, and without
  // a cwd we won't know where to put it.
  const rootFolders = getRootFolders();

  let folder = rootFolders.find((folder) => {
    return (
      fs.existsSync(path.join(folder, ".firebaserc")) ||
      fs.existsSync(path.join(folder, "firebase.json"))
    );
  });

  folder ??= rootFolders[0];
  return folder;
}
