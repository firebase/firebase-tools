import * as path from "path";
import * as vscode from "vscode";
import { ExtensionBrokerImpl } from "../extension-broker";
import { effect, signal } from "@preact/signals-core";
import {
  configRefreshTrigger,
  dataConnectConfigs,
  firebaseConfig,
  selectedFirebaseConfigUri,
} from "./config";
import {
  clearCompilerDiagnostics,
  runDataConnectCompiler,
} from "./core-compiler";
import { DataConnectToolkitController } from "../../../src/emulator/dataconnectToolkitController";
import { DataConnectEmulatorArgs } from "../emulator/dataconnectEmulator";
import { Config } from "../config";
import { readFirebaseJson as readFdcFirebaseJson } from "../../../src/dataconnect/load";
import { findOpenPort } from "../utils/port_utils";
import { pluginLogger } from "../logger-wrapper";
import { getSettings } from "../utils/settings";
import { firstWhere } from "../utils/signal";

const DEFAULT_PORT = 50001;
const AUTO_RESTART_WINDOW_MS = 60_000;
const AUTO_RESTART_BACKOFF_MS: readonly number[] = [200, 1000, 3000];

interface ToolkitTarget {
  config: Config;
  configDir: string;
  key: string;
}

/** FDC-specific emulator logic; Toolkit and emulator */
export class DataConnectToolkit implements vscode.Disposable {
  private lifecycleChain: Promise<void> = Promise.resolve();
  private generation = 0;
  private desiredKey: string | undefined;
  private activeKey: string | undefined;
  private reconciling = false;
  private activeAbortController: AbortController | undefined;
  private compilerDisposable: vscode.Disposable | undefined;
  private disposed = false;
  private readonly restartNonce = signal(0);
  private recentUnexpectedExits: number[] = [];
  private restartTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly broker: ExtensionBrokerImpl,
    private readonly restartBackoffMs: readonly number[] = AUTO_RESTART_BACKOFF_MS,
  ) {
    let lastRefreshTrigger = configRefreshTrigger.peek();
    this.subs.push(
      effect(() => {
        this.restartNonce.value;
        const config = firebaseConfig.value?.tryReadValue;
        const configUri = selectedFirebaseConfigUri.value;
        const dcResult = dataConnectConfigs.value;
        const nextTarget = this.resolveTarget(config, configUri);

        if (
          nextTarget?.key === this.desiredKey &&
          (this.reconciling ||
            (!nextTarget && !this.isFDCToolkitRunning()) ||
            (nextTarget &&
              this.activeKey === nextTarget.key &&
              this.isFDCToolkitRunning()))
        ) {
          // If dataconnect.yaml / connector.yaml reloaded while toolkit is running for this target,
          // reconnect compiler stream & introspection for the updated services.
          if (
            nextTarget &&
            !this.reconciling &&
            this.activeKey === nextTarget.key &&
            this.isFDCToolkitRunning() &&
            dcResult?.tryReadValue &&
            path.normalize(dcResult.tryReadValue.projectDir ?? "") ===
              path.normalize(nextTarget.config.projectDir)
          ) {
            this.reconnectCompilerForActiveToolkit(nextTarget.config);
          }
          return;
        }

        const keyChanged = nextTarget?.key !== this.desiredKey;
        this.desiredKey = nextTarget?.key;
        this.clearRestartTimer();
        if (keyChanged) {
          this.recentUnexpectedExits = [];
        }
        const gen = ++this.generation;
        this.abortPendingConnect();
        void this.enqueue(() => this.reconcile(nextTarget, gen));
      }),
      effect(() => {
        const trigger = configRefreshTrigger.value;
        if (trigger === lastRefreshTrigger) {
          return;
        }
        lastRefreshTrigger = trigger;
        this.ensureRunning();
      }),
      DataConnectToolkitController.onUnexpectedExit(() => {
        this.handleUnexpectedExit();
      }),
      broker.on("getDocsLink", () => {
        if (!this.isFDCToolkitRunning()) {
          return;
        }
        broker.send("notifyDocksLink", this.getGeneratedDocsURL());
      }),
    );
  }

  private clearRestartTimer() {
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
  }

  private ensureRunning() {
    if (this.disposed) {
      return;
    }
    this.clearRestartTimer();
    this.recentUnexpectedExits = [];
    if (!this.isFDCToolkitRunning() && !this.reconciling) {
      this.activeKey = undefined;
      this.restartNonce.value = this.restartNonce.peek() + 1;
    }
  }

  private handleUnexpectedExit() {
    if (this.disposed) {
      return;
    }
    this.activeKey = undefined;
    this.abortPendingConnect();
    this.disposeCompilerStream();

    const now = Date.now();
    this.recentUnexpectedExits = this.recentUnexpectedExits.filter(
      (ts) => now - ts < AUTO_RESTART_WINDOW_MS,
    );
    const attempt = this.recentUnexpectedExits.length;
    if (attempt >= this.restartBackoffMs.length) {
      pluginLogger.error(
        "SQL Connect toolkit exited unexpectedly too many times; run 'Firebase SQL Connect Extension: Refresh' to restart it.",
      );
      return;
    }
    this.recentUnexpectedExits.push(now);
    const delayMs = this.restartBackoffMs[attempt];
    pluginLogger.warn(
      `SQL Connect toolkit exited unexpectedly; restarting in ${delayMs}ms (attempt ${attempt + 1}/${this.restartBackoffMs.length}).`,
    );
    this.clearRestartTimer();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (!this.disposed && !this.isFDCToolkitRunning() && !this.reconciling) {
        this.restartNonce.value = this.restartNonce.peek() + 1;
      }
    }, delayMs);
  }

  private resolveTarget(
    config: Config | undefined,
    configUri: vscode.Uri | undefined,
  ): ToolkitTarget | undefined {
    if (!config) {
      return undefined;
    }
    try {
      const fdcSources = readFdcFirebaseJson(config);
      if (fdcSources.length === 0) {
        return undefined;
      }
      const configDir = fdcSources[0].source;
      const resolvedDir = config.path(configDir);
      return {
        config,
        configDir,
        key: `${configUri?.fsPath ?? config.projectDir}::${resolvedDir}`,
      };
    } catch (e) {
      pluginLogger.error("Failed to resolve SQL Connect toolkit config:", e);
      return undefined;
    }
  }

  private abortPendingConnect() {
    this.activeAbortController?.abort();
    this.activeAbortController = undefined;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.lifecycleChain.then(task, task);
    this.lifecycleChain = next.catch((err) => {
      pluginLogger.error("SQL Connect toolkit lifecycle error:", err);
    });
    return next;
  }

  private disposeCompilerStream() {
    this.compilerDisposable?.dispose();
    this.compilerDisposable = undefined;
    clearCompilerDiagnostics();
  }

  private reconnectCompilerForActiveToolkit(targetConfig: Config) {
    const gen = this.generation;
    this.abortPendingConnect();
    const abortController = new AbortController();
    this.activeAbortController = abortController;
    void this.connectToToolkit(targetConfig, gen, abortController.signal);
  }

  private async reconcile(
    target: ToolkitTarget | undefined,
    expectedGen: number,
  ): Promise<void> {
    if (this.disposed || expectedGen !== this.generation) {
      return;
    }

    if (target && this.activeKey === target.key && this.isFDCToolkitRunning()) {
      return;
    }

    this.reconciling = true;
    try {
      this.disposeCompilerStream();

      if (this.isFDCToolkitRunning() || this.activeKey !== undefined) {
        try {
          await this.stopFDCToolkit();
        } catch (e) {
          pluginLogger.error("Failed stopping SQL Connect toolkit:", e);
        } finally {
          this.activeKey = undefined;
        }
      }

      if (this.disposed || expectedGen !== this.generation || !target) {
        return;
      }

      try {
        await this.startFDCToolkit(target.configDir, target.config);
        this.activeKey = target.key;
      } catch (e) {
        this.activeKey = undefined;
        pluginLogger.error(
          "Failed starting SQL Connect toolkit (run 'Firebase SQL Connect Extension: Refresh' to retry):",
          e,
        );
        return;
      }

      if (this.disposed || expectedGen !== this.generation) {
        try {
          await this.stopFDCToolkit();
        } finally {
          this.activeKey = undefined;
        }
        return;
      }

      this.broker.send("notifyDocksLink", this.getGeneratedDocsURL());
      const abortController = new AbortController();
      this.activeAbortController = abortController;
      // Do not hold lifecycleChain waiting on compiler backoff/stream retries across config switches.
      void this.connectToToolkit(
        target.config,
        expectedGen,
        abortController.signal,
      );
    } finally {
      this.reconciling = false;
    }
  }

  // special function to start FDC emulator with special flags & port
  async startFDCToolkit(configDir: string, config: Config) {
    const port = await findOpenPort(DEFAULT_PORT);
    const settings = getSettings();

    const toolkitArgs: DataConnectEmulatorArgs = {
      projectId: "toolkit",
      listen: [{ address: "localhost", port, family: "IPv4" }],
      config,
      configDir,
      autoconnectToPostgres: false,
      enable_output_generated_sdk: true,
      enable_output_schema_extensions: true,
      extraEnv: settings.extraEnv,
    };
    pluginLogger.info(
      `Starting SQL Connect toolkit (version ${DataConnectToolkitController.getVersion()}) on port ${port}`,
    );
    return DataConnectToolkitController.start(toolkitArgs);
  }

  async stopFDCToolkit() {
    pluginLogger.info(`Stopping SQL Connect toolkit`);
    return DataConnectToolkitController.stop();
  }

  isFDCToolkitRunning() {
    return DataConnectToolkitController.isRunning;
  }

  getFDCToolkitURL() {
    return DataConnectToolkitController.getUrl();
  }

  getGeneratedDocsURL() {
    return this.getFDCToolkitURL() + "/docs";
  }

  private readonly subs: Array<() => void> = [];

  // Commands to run after the emulator is started successfully
  private async connectToToolkit(
    targetConfig: Config,
    expectedGen: number,
    abortSignal: AbortSignal,
  ) {
    try {
      const resolved = await firstWhere(
        dataConnectConfigs,
        (res) => {
          if (!res) {
            return false;
          }
          if (res.tryReadValue) {
            return (
              path.normalize(res.tryReadValue.projectDir ?? "") ===
              path.normalize(targetConfig.projectDir)
            );
          }
          return true;
        },
        abortSignal,
      );
      if (
        this.disposed ||
        expectedGen !== this.generation ||
        abortSignal.aborted
      ) {
        return;
      }

      const configs = resolved?.tryReadValue;
      if (!configs || configs.values.length === 0) {
        return;
      }

      void vscode.commands.executeCommand(
        "firebase.dataConnect.executeIntrospection",
      );

      this.disposeCompilerStream();
      const disposable = await runDataConnectCompiler(
        configs,
        this.getFDCToolkitURL(),
        abortSignal,
      );
      if (
        this.disposed ||
        expectedGen !== this.generation ||
        abortSignal.aborted
      ) {
        disposable.dispose();
        return;
      }
      this.compilerDisposable = disposable;
    } catch (err) {
      if (
        !abortSignal.aborted &&
        !this.disposed &&
        expectedGen === this.generation
      ) {
        pluginLogger.error("Failed connecting to SQL Connect toolkit:", err);
      }
    }
  }

  dispose() {
    this.disposed = true;
    this.generation++;
    this.clearRestartTimer();
    this.abortPendingConnect();
    for (const sub of this.subs) {
      sub();
    }
    this.disposeCompilerStream();
    void this.enqueue(async () => {
      try {
        await this.stopFDCToolkit();
      } finally {
        this.activeKey = undefined;
      }
    });
  }
}
