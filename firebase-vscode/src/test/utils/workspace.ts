import * as fs from "fs";
import * as glob from "glob";
import path from "path";
import { workspace } from "../../utils/test_hooks";
import { createFile, createTemporaryDirectory } from "./fs";
import { createFake, mock } from "./mock";
import { addTearDown } from "./test_hooks";
import * as vscode from "vscode";

export type TestWorkspaceConfig = {
  debugLabel?: string;
  firebaseRc?: unknown;
  firebaseConfig?: unknown;
  files?: Record<string, string>;
  filesExclude?: Record<string, unknown>;
};

export interface TestWorkspace {
  debugName?: string;
  path: string;
  firebaseRCPath: string;
  firebaseConfigPath: string;
  filesExclude?: Record<string, unknown>;
}

export interface FakeFileSystemWatcher extends vscode.FileSystemWatcher {
  readonly globPattern: vscode.GlobPattern;
  readonly baseUri?: vscode.Uri;
  readonly pattern: string;
  disposed: boolean;
  fireCreate(uri: vscode.Uri): void;
  fireChange(uri: vscode.Uri): void;
  fireDelete(uri: vscode.Uri): void;
}

export interface FakeWatcherFactory {
  readonly watchers: FakeFileSystemWatcher[];
  createFileSystemWatcher(
    globPattern: vscode.GlobPattern,
  ): FakeFileSystemWatcher;
}

export function createFakeWatcherFactory(): FakeWatcherFactory {
  const watchers: FakeFileSystemWatcher[] = [];

  return {
    watchers,
    createFileSystemWatcher(
      globPattern: vscode.GlobPattern,
    ): FakeFileSystemWatcher {
      const onCreate = new vscode.EventEmitter<vscode.Uri>();
      const onChange = new vscode.EventEmitter<vscode.Uri>();
      const onDelete = new vscode.EventEmitter<vscode.Uri>();
      const baseUri =
        typeof globPattern === "string" ? undefined : globPattern.baseUri;
      const pattern =
        typeof globPattern === "string" ? globPattern : globPattern.pattern;

      const watcher: FakeFileSystemWatcher = {
        globPattern,
        baseUri,
        pattern,
        disposed: false,
        ignoreCreateEvents: false,
        ignoreChangeEvents: false,
        ignoreDeleteEvents: false,
        onDidCreate: onCreate.event,
        onDidChange: onChange.event,
        onDidDelete: onDelete.event,
        fireCreate(uri: vscode.Uri) {
          if (!watcher.disposed) {
            onCreate.fire(uri);
          }
        },
        fireChange(uri: vscode.Uri) {
          if (!watcher.disposed) {
            onChange.fire(uri);
          }
        },
        fireDelete(uri: vscode.Uri) {
          if (!watcher.disposed) {
            onDelete.fire(uri);
          }
        },
        dispose() {
          if (watcher.disposed) {
            return;
          }
          watcher.disposed = true;
          onCreate.dispose();
          onChange.dispose();
          onDelete.dispose();
        },
      };

      watchers.push(watcher);
      addTearDown(() => watcher.dispose());
      return watcher;
    },
  };
}

export interface TestWorkspaces {
  readonly watchers: FakeFileSystemWatcher[];
  byName(name: string): TestWorkspace | undefined;
  byIndex(index: number): TestWorkspace | undefined;
  setFilesExclude(index: number, exclude: Record<string, unknown>): void;
  fireConfigChange(section?: string): void;
}

function splitTopLevelBraces(globStr: string): string[] {
  const trimmed = globStr.trim();
  const inner =
    trimmed.startsWith("{") && trimmed.endsWith("}")
      ? trimmed.slice(1, -1)
      : trimmed;
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts.filter(Boolean);
}

/* Sets up a mock workspace with the given files and firebase config. */
export function setupMockTestWorkspaces(
  ...workspaces: TestWorkspaceConfig[]
): TestWorkspaces {
  const workspaceFolders = workspaces.map<TestWorkspace>((ws) => {
    const dir = createTemporaryDirectory({
      debugLabel: ws.debugLabel,
    });

    const firebaseRCPath = path.join(dir, ".firebaserc");
    const firebaseConfigPath = path.join(dir, "firebase.json");

    if (ws.firebaseRc) {
      createFile(firebaseRCPath, JSON.stringify(ws.firebaseRc));
    }
    if (ws.firebaseConfig) {
      createFile(firebaseConfigPath, JSON.stringify(ws.firebaseConfig));
    }

    if (ws.files) {
      for (const [filename, content] of Object.entries(ws.files)) {
        const fullPath = path.join(dir, filename);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        createFile(dir, filename, content);
      }
    }

    return {
      debugName: ws.debugLabel,
      path: dir,
      firebaseRCPath,
      firebaseConfigPath,
      filesExclude: ws.filesExclude,
    };
  });

  const watcherFactory = createFakeWatcherFactory();
  const configChangeEmitter =
    new vscode.EventEmitter<vscode.ConfigurationChangeEvent>();
  addTearDown(() => configChangeEmitter.dispose());

  const folders = workspaceFolders.map((ws, idx) =>
    createFake<vscode.WorkspaceFolder>({
      uri: vscode.Uri.file(ws.path),
      name: path.basename(ws.path),
      index: idx,
    }),
  );

  mock(workspace, {
    workspaceFolders: folders,
    createFileSystemWatcher: (globPattern) =>
      watcherFactory.createFileSystemWatcher(globPattern),
    getConfiguration: ((
      section?: string,
      scope?: vscode.ConfigurationScope,
    ) => {
      return createFake<vscode.WorkspaceConfiguration>({
        get: (<T>(key: string, defaultValue?: T): T | undefined => {
          if (section === "files" && key === "exclude") {
            const scopePath =
              scope && "fsPath" in scope ? scope.fsPath : undefined;
            const match = scopePath
              ? workspaceFolders.find(
                  (wf) => path.normalize(wf.path) === path.normalize(scopePath),
                )
              : workspaceFolders[0];
            return (match?.filesExclude ?? defaultValue) as T | undefined;
          }
          return defaultValue;
        }) as any,
      });
    }) as any,
    findFiles: (async (
      include: vscode.GlobPattern,
      exclude?: vscode.GlobPattern | null,
    ) => {
      const includePattern =
        typeof include === "string" ? include : include.pattern;
      const searchRoots =
        typeof include !== "string" && include.baseUri
          ? [include.baseUri.fsPath]
          : workspaceFolders.map((wf) => wf.path);

      const results: vscode.Uri[] = [];
      for (const root of searchRoots) {
        const ws = workspaceFolders.find(
          (wf) => path.normalize(wf.path) === path.normalize(root),
        );
        let excludePatterns: string[];
        if (typeof exclude === "string") {
          excludePatterns = splitTopLevelBraces(exclude);
        } else if (exclude && typeof exclude === "object") {
          excludePatterns = splitTopLevelBraces(exclude.pattern);
        } else {
          excludePatterns = Object.entries(ws?.filesExclude ?? {})
            .filter(([, enabled]) => enabled === true)
            .map(([pat]) => pat);
        }
        const ignore = excludePatterns.flatMap((ex) => {
          const clean = ex.replace(/\/+$/, "");
          return [clean, `${clean}/**`];
        });
        const matched = glob.sync(includePattern, {
          cwd: root,
          dot: true,
          nodir: true,
          ignore,
        });
        for (const rel of matched) {
          results.push(vscode.Uri.file(path.join(root, rel)));
        }
      }
      return results;
    }) as any,
    asRelativePath: (pathOrUri: string | vscode.Uri) => {
      const targetPath =
        typeof pathOrUri === "string" ? pathOrUri : pathOrUri.fsPath;
      const owning = folders.find((f) => {
        const rel = path.relative(f.uri.fsPath, targetPath);
        return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
      });
      if (!owning) {
        return targetPath;
      }
      const rel = path
        .relative(owning.uri.fsPath, targetPath)
        .split(path.sep)
        .join("/");
      if (folders.length > 1) {
        return `${owning.name}/${rel}`;
      }
      return rel;
    },
    onDidChangeConfiguration: configChangeEmitter.event,
  });

  return {
    watchers: watcherFactory.watchers,
    byName(name: string) {
      return workspaceFolders.find((wf) => wf.debugName === name);
    },
    byIndex(index: number) {
      return workspaceFolders[index];
    },
    setFilesExclude(index: number, exclude: Record<string, unknown>) {
      if (workspaceFolders[index]) {
        workspaceFolders[index].filesExclude = exclude;
      }
    },
    fireConfigChange(section = "files.exclude") {
      configChangeEmitter.fire({
        affectsConfiguration: (s: string) =>
          section === s ||
          section.startsWith(`${s}.`) ||
          s.startsWith(`${section}.`),
      });
    },
  };
}
