import * as program from "commander";
import * as clc from "colorette";
import { stringDistance } from "./utils";

import { logger } from "./logger";
import { isCommandModule, CLIClient } from "./command";

const pkg = require("../package.json");

program.version(pkg.version);
program.option(
  "-P, --project <alias_or_project_id>",
  "the Firebase project to use for this command",
);
program.option("--account <email>", "the Google account to use for authorization");
program.option("-j, --json", "output JSON instead of text, also triggers non-interactive mode");
program.option(
  "--token <token>",
  "DEPRECATED - will be removed in a future major version - supply an auth token for this command",
);
program.option(
  "--non-interactive",
  "do not wait for interactive prompts; use defaults or error out (auto-enabled when stdin is not a TTY, --json is set, or an AI agent is detected)",
);
program.option(
  "-i, --interactive",
  "force prompts to be displayed, overriding automatic non-interactive detection",
);
program.option("--debug", "print verbose debug output and keep a debug log file");
program.option("-c, --config <path>", "path to the firebase.json file to use for configuration");
program.allowUnknownOption();

const client: CLIClient = {
  cli: program,
  logger: require("./logger"),
  errorOut: require("./errorOut").errorOut,
  getCommand: (name: string) => {
    for (let i = 0; i < client.cli.commands.length; i++) {
      if (client.cli.commands[i]._name === name) {
        return client.cli.commands[i];
      }
    }
    const keys = name.split(":");
    let obj: any = client;
    for (const key of keys) {
      if (!obj || (typeof obj !== "object" && typeof obj !== "function")) {
        return;
      }
      const nextKey = Object.keys(obj).find((k) => k.toLowerCase() === key.toLowerCase());
      if (!nextKey) {
        return;
      }
      obj = obj[nextKey];
    }
    if (isCommandModule(obj)) {
      obj.load();
      for (let i = 0; i < client.cli.commands.length; i++) {
        if (client.cli.commands[i]._name === name) {
          return client.cli.commands[i];
        }
      }
    }
    return;
  },
};

require("./commands").load(client);

/**
 * Checks to see if there is a different command similar to the provided one.
 * This prints the suggestion and returns it if there is one.
 * @param cmd The command as provided by the user.
 * @param cmdList List of commands available in the CLI.
 * @return Returns the suggested command; undefined if none.
 */
function suggestCommands(cmd: string, cmdList: string[]): string | undefined {
  const suggestion = cmdList.find((c) => {
    return stringDistance(c, cmd) < c.length * 0.4;
  });
  if (suggestion) {
    logger.error();
    logger.error("Did you mean " + clc.bold(suggestion) + "?");
    return suggestion;
  }
}

const commandNames = program.commands.map((cmd) => {
  return cmd._name;
});

const RENAMED_COMMANDS: Record<string, string> = {
  "delete-site": "hosting:disable",
  "disable:hosting": "hosting:disable",
  "data:get": "database:get",
  "data:push": "database:push",
  "data:remove": "database:remove",
  "data:set": "database:set",
  "data:update": "database:update",
  "deploy:hosting": "deploy --only hosting",
  "deploy:database": "deploy --only database",
  "prefs:token": "login:ci",
};

// Default handler, this is called when no other command action matches.
program.action((_, args) => {
  const cmd = args[0];
  const keys = cmd.split(":");
  let obj = client;
  let hit = true;
  for (const key of keys) {
    if (!obj || (typeof obj !== "object" && typeof obj !== "function")) {
      hit = false;
      break;
    }
    const nextKey = Object.keys(obj).find((k) => k.toLowerCase() === key.toLowerCase());
    if (!nextKey) {
      hit = false;
      break;
    }
    obj = obj[nextKey];
  }

  if (hit && isCommandModule(obj)) {
    obj.load();
    client.cli.allowUnknownOption(false);
    client.cli.parse(process.argv);
    return;
  }

  logger.error(clc.bold(clc.red("Error:")), clc.bold(cmd), "is not a Firebase command");

  if (RENAMED_COMMANDS[cmd]) {
    logger.error();
    logger.error(
      clc.bold(cmd) + " has been renamed, please run",
      clc.bold("firebase " + RENAMED_COMMANDS[cmd]),
      "instead",
    );
  } else {
    // Check if the first argument is close to a command.
    if (!suggestCommands(cmd, commandNames)) {
      // Check to see if combining the two arguments comes close to a command.
      // e.g. `firebase hosting disable` may suggest `hosting:disable`.
      suggestCommands(args.join(":"), commandNames);
    }
  }

  process.exit(1);
});

// NB: Keep this export line to keep firebase-tools-as-a-module working.
export = client;
