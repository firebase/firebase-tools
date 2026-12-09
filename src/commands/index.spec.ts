import { expect } from "chai";
import * as sinon from "sinon";
import { Command as CommanderCommand, CommanderStatic } from "commander";

import { load } from "./index";
import { CLIClient, isCommandModule } from "../command";
import * as experiments from "../experiments";

describe("commands/index", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("registers all ailogic:* commands with no experiments enabled", () => {
    sinon.stub(experiments, "isEnabled").returns(false);

    const cli = new CommanderCommand();
    const client: CLIClient = {
      cli: cli as unknown as CommanderStatic,
      errorOut: () => undefined,
    };

    load(client);

    const expectedCommands: Array<[string, unknown]> = [
      ["ailogic:providers:enable", client.ailogic?.providers?.enable],
      ["ailogic:providers:disable", client.ailogic?.providers?.disable],
      ["ailogic:providers:list", client.ailogic?.providers?.list],
      ["ailogic:config:get", client.ailogic?.config?.get],
      ["ailogic:config:set", client.ailogic?.config?.set],
      ["ailogic:templates:list", client.ailogic?.templates?.list],
      ["ailogic:templates:get", client.ailogic?.templates?.get],
      ["ailogic:templates:delete", client.ailogic?.templates?.delete],
      ["ailogic:templates:lock", client.ailogic?.templates?.lock],
      ["ailogic:templates:unlock", client.ailogic?.templates?.unlock],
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
