import * as vscode from "vscode";
import {
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
  RevealOutputChannelOn,
  LanguageClient,
} from "vscode-languageclient/node";
import * as path from "node:path";
import { ResolvedDataConnectConfigs, getConfigPath } from "./config";

function toGraphqlGlob(dotFirebaseDir: string, targetDir: string): string {
  const rel = path
    .relative(dotFirebaseDir, targetDir)
    .split(path.sep)
    .join("/");
  return rel ? `${rel}/**/*.{gql,graphql}` : "**/*.{gql,graphql}";
}

export async function generateGraphqlRcFile(
  configs: ResolvedDataConnectConfigs,
  basePath: string,
): Promise<void> {
  const folderUri = vscode.Uri.file(path.join(basePath, ".firebase"));
  const fileUri = vscode.Uri.file(
    path.join(basePath, ".firebase", ".graphqlrc"),
  );
  const dotFirebaseDir = folderUri.fsPath;

  const schemaPaths: string[] = [];
  const documentPaths: string[] = [];

  for (const config of configs.values) {
    schemaPaths.push(
      toGraphqlGlob(dotFirebaseDir, path.join(config.path, ".dataconnect")),
    );
    for (const schemaDir of [
      config.mainSchemaDir,
      ...config.secondarySchemaDirs,
    ]) {
      schemaPaths.push(
        toGraphqlGlob(dotFirebaseDir, path.resolve(config.path, schemaDir)),
      );
    }
    for (const connectorDir of config.connectorDirs) {
      documentPaths.push(
        toGraphqlGlob(dotFirebaseDir, path.resolve(config.path, connectorDir)),
      );
    }
  }

  const yamlJson = JSON.stringify({
    schema: schemaPaths,
    document: documentPaths,
  });
  await vscode.workspace.fs.createDirectory(folderUri);
  await vscode.workspace.fs.writeFile(fileUri, Buffer.from(yamlJson));
}

export class LanguageClientManager implements vscode.Disposable {
  private activeClient: LanguageClient | undefined;
  private activeFileWatchers: vscode.FileSystemWatcher[] = [];
  private activeConfigs: ResolvedDataConnectConfigs | undefined;
  private chain: Promise<void> = Promise.resolve();
  private generation = 0;
  private disposed = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly outputChannel: vscode.OutputChannel,
  ) {
    this.disposables.push(
      vscode.commands.registerCommand("fdc-graphql.showOutputChannel", () =>
        this.outputChannel.show(),
      ),
      vscode.commands.registerCommand("fdc-graphql.start", () =>
        this.enqueueStart(),
      ),
      vscode.commands.registerCommand("fdc-graphql.restart", () =>
        this.enqueueRestart(),
      ),
    );
  }

  updateConfigs(
    configs: ResolvedDataConnectConfigs | undefined,
  ): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    const gen = ++this.generation;
    this.activeConfigs = configs;
    return this.enqueue(() => this.reconcile(configs, gen));
  }

  private enqueueStart(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    const gen = ++this.generation;
    return this.enqueue(() => this.reconcile(this.activeConfigs, gen));
  }

  private enqueueRestart(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    const gen = ++this.generation;
    return this.enqueue(() => this.reconcile(this.activeConfigs, gen));
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => {
      // Errors are logged inside reconcile.
    });
    return next;
  }

  private disposeFileWatchers(): void {
    for (const watcher of this.activeFileWatchers) {
      watcher.dispose();
    }
    this.activeFileWatchers = [];
  }

  private async stopActiveClient(): Promise<void> {
    const client = this.activeClient;
    this.activeClient = undefined;
    if (client) {
      try {
        await client.stop();
      } catch (err) {
        this.outputChannel.appendLine(
          `Error stopping GraphQL Language Server: ${err}`,
        );
      }
      try {
        await client.dispose();
      } catch {
        // Ignore secondary errors during client disposal.
      }
    }
    this.disposeFileWatchers();
  }

  private async reconcile(
    configs: ResolvedDataConnectConfigs | undefined,
    gen: number,
  ): Promise<void> {
    await this.stopActiveClient();

    if (
      this.disposed ||
      gen !== this.generation ||
      !configs ||
      configs.values.length === 0
    ) {
      return;
    }

    const basePath =
      configs.projectDir ??
      getConfigPath() ??
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!basePath) {
      return;
    }

    let client: LanguageClient | undefined;
    try {
      await generateGraphqlRcFile(configs, basePath);
      if (this.disposed || gen !== this.generation) {
        return;
      }

      const created = this.createClient(basePath);
      client = created.client;
      this.activeFileWatchers = created.fileWatchers;

      await client.start();

      if (this.disposed || gen !== this.generation) {
        await client.stop().catch(() => undefined);
        await client.dispose().catch(() => undefined);
        this.disposeFileWatchers();
        return;
      }

      this.activeClient = client;
      this.outputChannel.appendLine("Firebase GraphQL Language Server started");
    } catch (err) {
      this.activeClient = undefined;
      if (client) {
        await client.stop().catch(() => undefined);
        await client.dispose().catch(() => undefined);
      }
      this.disposeFileWatchers();
      this.outputChannel.appendLine(
        `Failed to start GraphQL Language Server: ${err}`,
      );
    }
  }

  private createClient(cwd: string): {
    client: LanguageClient;
    fileWatchers: vscode.FileSystemWatcher[];
  } {
    const serverPath = path.join("dist", "server.js");
    const serverModule = this.context.asAbsolutePath(serverPath);

    const debugOptions = {
      execArgv: ["--nolazy", "--inspect=localhost:6009"],
      cwd,
    };

    const serverOptions: ServerOptions = {
      run: {
        module: serverModule,
        transport: TransportKind.ipc,
        options: { cwd },
      },
      debug: {
        module: serverModule,
        transport: TransportKind.ipc,
        options: debugOptions,
      },
    };

    const fileWatchers = [
      vscode.workspace.createFileSystemWatcher(
        "/{graphql.config.*,.graphqlrc,.graphqlrc.*,package.json}",
        false,
        // Ignore change events for graphql config, we only care about create, delete and save events
        // otherwise, the underlying language service is re-started on every key change.
        // also, it makes sense that it should only re-load on file save, but we need to document that.
        // TODO: perhaps we can intercept change events, and remind the user
        // to save for the changes to take effect
        true,
      ),
      // TODO: load ignore file
      // These ignore node_modules and .git by default
      vscode.workspace.createFileSystemWatcher(
        "**/{*.graphql,*.graphqls,*.gql,*.js,*.mjs,*.cjs,*.esm,*.es,*.es6,*.jsx,*.ts,*.tsx,*.vue,*.svelte,*.cts,*.mts}",
      ),
    ];

    const clientOptions: LanguageClientOptions = {
      documentSelector: [{ scheme: "file", language: "graphql" }],
      synchronize: {
        // TODO: This should include any referenced graphql files inside the graphql-config
        fileEvents: fileWatchers,
      },
      outputChannel: this.outputChannel,
      outputChannelName: "GraphQL Language Server",
      revealOutputChannelOn: RevealOutputChannelOn.Never,
      initializationFailedHandler: (err) => {
        this.outputChannel.appendLine("Initialization failed");
        this.outputChannel.appendLine(err.message);
        if (err.stack) {
          this.outputChannel.appendLine(err.stack);
        }
        this.outputChannel.show();
        return false;
      },
    };

    return {
      client: new LanguageClient(
        "graphQLlanguageServer",
        "GraphQL Language Server",
        serverOptions,
        clientOptions,
      ),
      fileWatchers,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposeFileWatchers();
    void this.enqueue(() => this.stopActiveClient());
  }
}
