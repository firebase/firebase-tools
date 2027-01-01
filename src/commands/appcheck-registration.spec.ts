import { expect } from "chai";
import * as sinon from "sinon";
import { Command as CommanderCommand, CommanderStatic } from "commander";

import { load } from "./index";
import { CLIClient, isCommandModule } from "../command";
import * as experiments from "../experiments";

describe("appcheck command registration", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("registers all appcheck:* commands with no experiments enabled", () => {
    sinon.stub(experiments, "isEnabled").returns(false);

    const cli = new CommanderCommand();
    const client: CLIClient = {
      cli: cli as unknown as CommanderStatic,
      errorOut: () => undefined,
    };

    load(client);

    const expectedCommands: Array<[string, unknown]> = [
      ["appcheck:debugtokens:create", client.appcheck?.debugtokens?.create],
      ["appcheck:debugtokens:list", client.appcheck?.debugtokens?.list],
      ["appcheck:debugtokens:prune", client.appcheck?.debugtokens?.prune],
      ["appcheck:debugtokens:delete", client.appcheck?.debugtokens?.delete],
      ["appcheck:services:list", client.appcheck?.services?.list],
      ["appcheck:services:get", client.appcheck?.services?.get],
      ["appcheck:services:set", client.appcheck?.services?.set],
      ["appcheck:providers:list", client.appcheck?.providers?.list],
      ["appcheck:providers:get", client.appcheck?.providers?.get],
      ["appcheck:providers:set", client.appcheck?.providers?.set],
      ["appcheck:apps:list", client.appcheck?.apps?.list],
    ];

    for (const [name, mod] of expectedCommands) {
      expect(isCommandModule(mod), `${name} should be a loaded CommandModule`).to.be.true;
      if (isCommandModule(mod)) {
        mod.load();
      }
    }

    const registeredNames = cli.commands.map((cmd) => cmd.name());
    expect(registeredNames).to.include.members(expectedCommands.map(([name]) => name));
  });
});
