import { expect } from "chai";
import * as program from "commander";
import * as sinon from "sinon";

import { CLIClient, Command } from "../command";
import { JSON_OUTPUT_HELP } from "../crashlytics/commandUtils";
import { command as eventsGetCommand } from "./crashlytics-events-get";
import { command as eventsListCommand } from "./crashlytics-events-list";
import { command as issuesGetCommand } from "./crashlytics-issues-get";
import { command as reportsGetCommand } from "./crashlytics-reports-get";
import { command as reportsListCommand } from "./crashlytics-reports-list";

const CRASHLYTICS_COMMANDS: ReadonlyArray<[string, Command]> = [
  ["crashlytics:reports:list", reportsListCommand],
  ["crashlytics:reports:get", reportsGetCommand],
  ["crashlytics:issues:get", issuesGetCommand],
  ["crashlytics:events:list", eventsListCommand],
  ["crashlytics:events:get", eventsGetCommand],
];

/** Registers a command on a fresh Commander program and returns its option help, whitespace-collapsed. */
function optionHelp(name: string, command: Command): string {
  const cli = new program.Command();
  const client: CLIClient = { cli: cli as unknown as typeof program, errorOut: sinon.stub() };
  command.register(client);
  const registered = cli.commands.find((cmd) => cmd.name() === name);
  if (!registered) {
    expect.fail(`Expected ${name} to be registered`);
  }
  return registered.helpInformation().replace(/\s+/g, " ");
}

function helpText(command: Command): string {
  return (command as unknown as { helpText: string }).helpText;
}

describe("crashlytics command --help", () => {
  for (const [name, command] of CRASHLYTICS_COMMANDS) {
    describe(name, () => {
      it("should mark --app as required", () => {
        expect(optionHelp(name, command)).to.include(
          "--app <appId> the Firebase App ID (required)",
        );
      });

      it("should point to --json from the -o, --output option", () => {
        expect(optionHelp(name, command)).to.include(
          "-o, --output <path> write raw JSON output to a file (use --json to print JSON to stdout instead)",
        );
      });

      it("should end with the shared --json footer", () => {
        const text = helpText(command);
        expect(text.endsWith(JSON_OUTPUT_HELP)).to.be.true;
        expect(text).to.include("Pass the global --json flag");
      });
    });
  }

  it("should mark --issue-id as required only on crashlytics:events:list", () => {
    expect(optionHelp("crashlytics:events:list", eventsListCommand)).to.include(
      "--issue-id <id> filter by Crashlytics issue ID (required)",
    );
    const reportsGetHelp = optionHelp("crashlytics:reports:get", reportsGetCommand);
    expect(reportsGetHelp).to.include("--issue-id <id> filter by Crashlytics issue ID");
    expect(reportsGetHelp).to.not.include("filter by Crashlytics issue ID (required)");
  });

  it("should keep the existing reports:get and events:list help bodies", () => {
    expect(helpText(reportsGetCommand)).to.match(/^Gets a Crashlytics report/);
    expect(helpText(reportsGetCommand)).to.include("Examples:");
    expect(helpText(eventsListCommand)).to.match(/^Lists the most recent Crashlytics events/);
    expect(helpText(eventsListCommand)).to.include("Custom Key Filtering (--filter):");
  });
});
