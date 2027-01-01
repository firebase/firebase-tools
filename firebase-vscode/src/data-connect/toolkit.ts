import * as vscode from "vscode";
import { ExtensionBrokerImpl } from "../extension-broker";
import { effect } from "@preact/signals-core";
import { dataConnectConfigs, firebaseConfig } from "./config";
import { runDataConnectCompiler } from "./core-compiler";
import { DataConnectToolkitController } from "../../../src/emulator/dataconnectToolkitController";
import { DataConnectEmulatorArgs } from "../emulator/dataconnectEmulator";
import { Config } from "../config";
import { RC } from "../rc";
import { findOpenPort } from "../utils/port_utils";
import { pluginLogger } from "../logger-wrapper";
import { getSettings } from "../utils/settings";
import { firstWhereDefined } from "../utils/signal";

const DEFAULT_PORT = 50001;
const CONFIG_DIR = "./dataconnect";
/** FDC-specific emulator logic; Toolkit and emulator */
export class DataConnectToolkit implements vscode.Disposable {
  constructor(readonly broker: ExtensionBrokerImpl) {
    this.subs.push(
      effect(() => {
        const config = firebaseConfig.value?.tryReadValue;
        if (config) {
          this.requestedConfig = config;
          // Run one switch at a time, so that quick changes can't overlap.
          this.pendingSwitch = this.pendingSwitch.then(() =>
            this.switchToRequestedConfig(),
          );
        }
      }),
      broker.on("getDocsLink", () => {
        broker.send("notifyDocksLink", this.getGeneratedDocsURL());
      }),
    );
  }

  private requestedConfig: Config | undefined;
  private runningConfigPath: string | undefined;
  private pendingSwitch: Promise<void> = Promise.resolve();
  private disposed = false;

  /** Starts the toolkit, or restarts it if it runs with another config folder. */
  private async switchToRequestedConfig() {
    const config = this.requestedConfig;
    if (this.disposed || !config) {
      return;
    }

    try {
      // firebase.json is also reloaded when its content changes, which doesn't
      // need a restart as long as the folder is the same.
      const configPath = config.path(CONFIG_DIR);
      if (configPath === this.runningConfigPath) {
        return;
      }

      if (this.isFDCToolkitRunning()) {
        await this.stopFDCToolkit();
        this.runningConfigPath = undefined;
      }
      if (this.disposed) {
        return;
      }
      await this.startFDCToolkit(CONFIG_DIR, config);
      if (this.disposed) {
        // dispose() may have run before there was anything to stop.
        await this.stopFDCToolkit();
        return;
      }
      this.runningConfigPath = configPath;
      this.connectToToolkit(configPath);
    } catch (e) {
      pluginLogger.error("Failed to start the SQL Connect toolkit:", e);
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
    pluginLogger.info(`Starting SQL Connect toolkit (version ${DataConnectToolkitController.getVersion()}) on port ${port}`);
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
  private async connectToToolkit(configPath: string) {
    vscode.commands.executeCommand("firebase.dataConnect.executeIntrospection");

    // The configs are reloaded after another firebase.json is selected.
    const configs = (await firstWhereDefined(dataConnectConfigs)).tryReadValue!;
    if (
      this.disposed ||
      this.requestedConfig?.path(CONFIG_DIR) !== configPath
    ) {
      // The toolkit is stopping. After a switch, the restart connects again.
      return;
    }
    runDataConnectCompiler(configs, this.getFDCToolkitURL());
  }

  dispose() {
    this.disposed = true;
    for (const sub of this.subs) {
      sub();
    }
    this.stopFDCToolkit();
  }
}
