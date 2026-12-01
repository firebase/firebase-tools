import * as express from "express";
import * as os from "os";
import * as fs from "fs";
import * as path from "path";

import * as utils from "../utils";
import { logger } from "../logger";
import { Emulators, EmulatorInfo, ListenSpec } from "./types";
import { HubExport } from "./hubExport";
import { EmulatorRegistry } from "./registry";
import { FunctionsEmulator } from "./functionsEmulator";
import { ExpressBasedEmulator } from "./ExpressBasedEmulator";
import { PortName } from "./portUtils";
import { DataConnectEmulator } from "./dataconnectEmulator";
import { asyncHandler, jsonErrorHandler } from "./shared/express";

// We use the CLI version from package.json
const pkg = require("../../package.json");

export interface Locator {
  version: string;
  // Ways of reaching the hub as URL prefix, such as http://127.0.0.1:4000
  origins: string[];
  pid: number;
}

export interface EmulatorHubArgs {
  projectId: string;
  listen: ListenSpec[];
  listenForEmulator: Record<PortName, ListenSpec[]>;
}

export type GetEmulatorsResponse = Partial<Record<Emulators, EmulatorInfo>>;

export class EmulatorHub extends ExpressBasedEmulator {
  static MISSING_PROJECT_PLACEHOLDER = "demo-no-project";
  static CLI_VERSION = pkg.version;
  static PATH_EXPORT = "/_admin/export";
  static PATH_DISABLE_FUNCTIONS = "/functions/disableBackgroundTriggers";
  static PATH_ENABLE_FUNCTIONS = "/functions/enableBackgroundTriggers";
  static PATH_EMULATORS = "/emulators";
  static PATH_CLEAR_DATA_CONNECT = "/dataconnect/clearData";

  /**
   * Given a project ID, find and read the Locator file for the emulator hub.
   * This is useful so that multiple copies of the Firebase CLI can discover
   * each other.
   */
  static readLocatorFile(projectId: string | undefined): Locator | undefined {
    const locatorPath = this.getLocatorFilePath(projectId);
    if (!fs.existsSync(locatorPath)) {
      return undefined;
    }

    const data = fs.readFileSync(locatorPath, "utf8").toString();
    const locator = JSON.parse(data) as Locator;
    logger.debug(`Found emulator hub locator: ${JSON.stringify(locator)}`);
    return locator;
  }

  static getLocatorFilePath(projectId: string | undefined): string {
    const dir = os.tmpdir();
    if (!projectId) {
      projectId = EmulatorHub.MISSING_PROJECT_PLACEHOLDER;
    }
    const filename = `hub-${projectId}.json`;
    const locatorPath = path.join(dir, filename);
    return locatorPath;
  }

  constructor(private args: EmulatorHubArgs) {
    super({
      listen: args.listen,
    });
  }

  override async start(): Promise<void> {
    await super.start();
    await this.writeLocatorFile();
  }

  getRunningEmulatorsMapping(): GetEmulatorsResponse {
    const emulators: GetEmulatorsResponse = {};
    for (const info of EmulatorRegistry.listRunningWithInfo()) {
      emulators[info.name] = {
        listen: this.args.listenForEmulator[info.name],
        ...info,
      };
    }
    return emulators;
  }

  protected override async createExpressApp(): Promise<express.Express> {
    const app = await super.createExpressApp();
    app.get("/", (req, res) => {
      res.json({
        ...this.buildLocator(),
        // For backward compatibility:
        host: utils.connectableHostname(this.args.listen[0].address),
        port: this.args.listen[0].port,
      });
    });

    app.get(EmulatorHub.PATH_EMULATORS, (req, res) => {
      res.json(this.getRunningEmulatorsMapping());
    });

    app.post(
      EmulatorHub.PATH_EXPORT,
      asyncHandler(async (req, res) => {
        if (req.headers.origin) {
          res.status(403).json({
            message: `Export cannot be triggered by external callers.`,
          });
          return;
        }
        const path: string = req.body.path;
        const initiatedBy: string = req.body.initiatedBy || "unknown";
        const targets: string[] = req.body.targets;
        const firestoreDatabases: string[] | undefined = req.body.firestoreDatabases;
        utils.logLabeledBullet("emulators", `Received export request. Exporting data to ${path}.`);
        try {
          await new HubExport(this.args.projectId, {
            path,
            initiatedBy,
            targets,
            firestoreDatabases,
          }).exportAll();
          utils.logLabeledSuccess("emulators", "Export complete.");
          res.status(200).send({
            message: "OK",
          });
        } catch (e: any) {
          const errorString = e.message || JSON.stringify(e);
          utils.logLabeledWarning("emulators", `Export failed: ${errorString}`);
          res.status(500).json({
            message: errorString,
          });
        }
      }),
    );

    app.put(
      EmulatorHub.PATH_DISABLE_FUNCTIONS,
      asyncHandler(async (req, res) => {
        utils.logLabeledBullet(
          "emulators",
          `Disabling Cloud Functions triggers, non-HTTP functions will not execute.`,
        );

        const instance = EmulatorRegistry.get(Emulators.FUNCTIONS);
        if (!instance) {
          res.status(400).json({ error: "The Cloud Functions emulator is not running." });
          return;
        }

        const emu = instance as FunctionsEmulator;
        await emu.disableBackgroundTriggers();
        res.status(200).json({ enabled: false });
      }),
    );

    app.put(
      EmulatorHub.PATH_ENABLE_FUNCTIONS,
      asyncHandler(async (req, res) => {
        utils.logLabeledBullet(
          "emulators",
          `Enabling Cloud Functions triggers, non-HTTP functions will execute.`,
        );

        const instance = EmulatorRegistry.get(Emulators.FUNCTIONS);
        if (!instance) {
          res.status(400).send("The Cloud Functions emulator is not running.");
          return;
        }

        const emu = instance as FunctionsEmulator;
        await emu.reloadTriggers();
        res.status(200).json({ enabled: true });
      }),
    );

    app.post(
      EmulatorHub.PATH_CLEAR_DATA_CONNECT,
      asyncHandler(async (req, res) => {
        if (req.headers.origin) {
          res.status(403).json({
            message: `Clear SQL Connect cannot be triggered by external callers.`,
          });
          return;
        }
        utils.logLabeledBullet("emulators", `Clearing data from SQL Connect data sources.`);

        const instance = EmulatorRegistry.get(Emulators.DATACONNECT) as DataConnectEmulator;
        if (!instance) {
          res.status(400).json({ error: "The SQL Connect emulator is not running." });
          return;
        }

        await instance.clearData();
        res.status(200).json({ success: true });
      }),
    );

    app.use(jsonErrorHandler(Emulators.HUB));
    return app;
  }

  async stop(): Promise<void> {
    await super.stop();
  }

  getName(): Emulators {
    return Emulators.HUB;
  }

  private buildLocator(): Locator {
    const version = pkg.version;
    const origins: string[] = [];
    for (const spec of this.args.listen) {
      if (spec.family === "IPv6") {
        origins.push(`http://[${utils.connectableHostname(spec.address)}]:${spec.port}`);
      } else {
        origins.push(`http://${utils.connectableHostname(spec.address)}:${spec.port}`);
      }
    }
    return {
      version,
      origins,
      pid: process.pid,
    };
  }

  private async writeLocatorFile(): Promise<void> {
    const projectId = this.args.projectId;
    const prevLocator = EmulatorHub.readLocatorFile(projectId);
    if (prevLocator && prevLocator.pid && isProcessLive(prevLocator.pid)) {
      utils.logLabeledWarning(
        "emulators",
        `It seems that you are running multiple instances of the emulator suite for project ${projectId}. This may result in unexpected behavior.`,
      );
      return;
    }

    const locatorPath = EmulatorHub.getLocatorFilePath(projectId);
    logger.debug(`Write emulator hub locator at ${locatorPath}`);
    fs.writeFileSync(locatorPath, JSON.stringify(this.buildLocator()));

    // Delete the emulator hub locator file on exit
    const cleanup = () => {
      try {
        const curLocator = EmulatorHub.readLocatorFile(projectId);
        if (curLocator && curLocator.pid === process.pid) {
          fs.unlinkSync(locatorPath);
          logger.debug(`Delete emulator hub locator file: ${locatorPath}`);
        }
      } catch (e: any) {
        logger.debug(`Cannot delete emulator hub locator file`, e);
      }
    };
    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);
    process.on("exit", cleanup);
  }
}

function isProcessLive(pid: number): boolean {
  try {
    // Send signal 0 to check if process is alive.
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // ESRCH: The process does not exist (it's dead)
    // EPERM: The process exists, but you don't have permission to signal it (it's live)
    return error.code === "EPERM";
  }
}
