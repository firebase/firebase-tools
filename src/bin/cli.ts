import * as updateNotifierPkg from "update-notifier-cjs";
import * as clc from "colorette";
import { markedTerminal } from "marked-terminal";
import { marked } from "marked";
marked.use(markedTerminal() as any);

import { CommanderStatic } from "commander";
import * as fs from "node:fs";

import { configstore } from "../configstore";
import { errorOut } from "../errorOut";
import { logger, useFileLogger, useConsoleLoggers } from "../logger";
import { setupProgressiveHelp } from "./progressiveHelp";

import { enableExperimentsFromCliEnvVariable } from "../experiments";
enableExperimentsFromCliEnvVariable();

import * as client from "..";
import * as fsutils from "../fsutils";
import * as utils from "../utils";

import { fetchMOTD } from "../fetchMOTD";

import { isCommandModule } from "../command";
import { detectAIAgent } from "../env";

/**
 * Recursively registers every command in the client tree so that they all
 * appear in `firebase --help`.
 *
 * A node can be both a leaf command and a namespace parent (e.g. `login`,
 * `target`, `ext`): these are command functions that have their subcommands
 * attached as properties. We therefore load command functions *and* recurse
 * into them so the nested subcommands are not skipped.
 */
export function loadAllCommands(client: Record<string, unknown>): void {
  const seen = new Set<unknown>();
  const loadAll = (obj: Record<string, unknown>) => {
    if (seen.has(obj)) return;
    seen.add(obj);
    for (const [key, value] of Object.entries(obj)) {
      if (key === "cli") {
        continue;
      }
      if (isCommandModule(value)) {
        value.load();
      }
      if (
        (typeof value === "object" || typeof value === "function") &&
        value !== null &&
        !Array.isArray(value)
      ) {
        loadAll(value as Record<string, unknown>);
      }
    }
  };
  loadAll(client);
}

/**
 * Ignores writes to an output stream whose reader has gone away, for example
 * `firebase emulators:exec ... | head`.
 *
 * Without this, the resulting EPIPE is an uncaught exception that exits the
 * process before commands can clean up, which leaves emulators running.
 */
export function ignoreClosedPipe(stream: NodeJS.WritableStream): void {
  stream.on("error", (err?: NodeJS.ErrnoException) => {
    if (err?.code !== "EPIPE") {
      throw err;
    }
  });
}

export function cli(pkg: any) {
  ignoreClosedPipe(process.stdout);
  ignoreClosedPipe(process.stderr);

  const updateNotifier = updateNotifierPkg({ pkg });

  const args = process.argv.slice(2);
  let cmd: CommanderStatic;

  if (!process.env.DEBUG && args.includes("--debug")) {
    process.env.DEBUG = "true";
  }

  process.env.IS_FIREBASE_CLI = "true";

  const logFilename = useFileLogger();

  // Console loggers are initialized early here so that:
  // 1. Any errors during startup (loading commands, etc.) are printed to the console.
  // 2. Commander's help display logic (which prints and exits early, bypassing command action hooks)
  //    still has console loggers registered so our custom help hooks can output to the console.
  // We skip this if the user requested JSON output, to avoid polluting stdout.
  const hasJson = args.includes("--json") || args.includes("-j");
  if (!hasJson) {
    useConsoleLoggers();
  }

  logger.debug("-".repeat(70));
  logger.debug("Command:      ", process.argv.join(" "));
  logger.debug("CLI Version:  ", pkg.version);
  logger.debug("Platform:     ", process.platform);
  logger.debug("Node Version: ", process.version);
  logger.debug("Detected Agent:", detectAIAgent());
  logger.debug("Time:         ", new Date().toString());
  if (utils.envOverrides.length) {
    logger.debug("Env Overrides:", utils.envOverrides.join(", "));
  }
  logger.debug("-".repeat(70));
  logger.debug();

  fetchMOTD();

  process.on("exit", (code) => {
    code = typeof process.exitCode === "number" ? process.exitCode : code;
    if (!process.env.DEBUG && code < 2 && fsutils.fileExistsSync(logFilename)) {
      fs.unlinkSync(logFilename);
    }

    if (code > 0 && process.stdout.isTTY) {
      const lastError = configstore.get("lastError") || 0;
      const timestamp = Date.now();
      if (lastError > timestamp - 120000) {
        let help;
        if (code === 1 && cmd) {
          help = "Having trouble? Try " + clc.bold("firebase [command] --help");
        } else {
          help = `Having trouble? Try again or contact support with contents of ${logFilename}`;
        }

        if (cmd) {
          console.log();
          console.log(help);
        }
      }
      configstore.set("lastError", timestamp);
    } else {
      configstore.delete("lastError");
    }

    // Notify about updates right before process exit.
    try {
      const installMethod = !process.env.FIREPIT_VERSION ? "npm" : "automatic script";
      const updateCommand = !process.env.FIREPIT_VERSION
        ? "npm install -g firebase-tools"
        : "curl -sL https://firebase.tools | upgrade=true bash";

      const updateMessage =
        `Update available ${clc.gray("{currentVersion}")} → ${clc.green("{latestVersion}")}\n` +
        `To update to the latest version using ${installMethod}, run\n${clc.cyan(updateCommand)}\n` +
        `For other CLI management options, visit the ${marked(
          "[CLI documentation](https://firebase.google.com/docs/cli#update-cli)",
        )}`;
      // `defer: true` would interfere with commands that perform tasks (emulators etc.)
      // before exit since it installs a SIGINT handler that immediately exits. See:
      // https://github.com/firebase/firebase-tools/issues/4981
      updateNotifier.notify({ defer: false, isGlobal: true, message: updateMessage });
    } catch (err) {
      // This is not a fatal error -- let's debug log, swallow, and exit cleanly.
      logger.debug("Error when notifying about new CLI updates:");
      if (err instanceof Error) {
        logger.debug(err);
      } else {
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        logger.debug(`${err}`);
      }
    }
  });

  process.on("uncaughtException", (err) => {
    errorOut(err);
  });

  // If this is a help command, load all commands so we can display them.
  const commandName = args[0];
  const hasHelpFlag = args.includes("--help") || args.includes("-h");
  const isHelp =
    !args.length ||
    commandName === "help" ||
    (args.length === 1 && commandName === "ext") ||
    commandName === "--help" ||
    hasHelpFlag;

  if (hasHelpFlag) {
    client.getCommand(commandName);
  }

  if (isHelp) {
    loadAllCommands(client as Record<string, unknown>);
    setupProgressiveHelp(client);
  }
  // If there are no args, display help
  if (!args.length) {
    client.cli.help();
  } else {
    cmd = client.cli.parse(process.argv);
  }
}
