import { expect } from "chai";
import { Command as Program } from "commander";
import * as sinon from "sinon";

import { CLIClient, isCommandModule } from "../command";
import * as experiments from "../experiments";
import { load } from "./index";

function loadRegisteredCommands(obj: Record<string, unknown>, seen = new Set<unknown>()): void {
  if (seen.has(obj)) return;
  seen.add(obj);
  for (const [key, value] of Object.entries(obj)) {
    if (key === "cli") continue;
    if (isCommandModule(value)) {
      value.load();
    }
    if (
      (typeof value === "object" || typeof value === "function") &&
      value !== null &&
      !Array.isArray(value)
    ) {
      loadRegisteredCommands(value as Record<string, unknown>, seen);
    }
  }
}

describe("commands/index", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("registers all ailogic:* commands with no experiments enabled", () => {
    sinon.stub(experiments, "isEnabled").returns(false);

    const program = new Program();
    const client = load({
      cli: program as CLIClient["cli"],
      errorOut: sinon.stub(),
    });

    const ailogic = client.ailogic as {
      providers?: Record<string, unknown>;
      config?: Record<string, unknown>;
      templates?: Record<string, unknown>;
    };
    const expectedCommands: Array<[string, unknown]> = [
      ["ailogic:providers:enable", ailogic?.providers?.enable],
      ["ailogic:providers:disable", ailogic?.providers?.disable],
      ["ailogic:providers:list", ailogic?.providers?.list],
      ["ailogic:config:get", ailogic?.config?.get],
      ["ailogic:config:set", ailogic?.config?.set],
      ["ailogic:templates:list", ailogic?.templates?.list],
      ["ailogic:templates:get", ailogic?.templates?.get],
      ["ailogic:templates:delete", ailogic?.templates?.delete],
      ["ailogic:templates:lock", ailogic?.templates?.lock],
      ["ailogic:templates:unlock", ailogic?.templates?.unlock],
    ];

    for (const [name, mod] of expectedCommands) {
      expect(isCommandModule(mod), `${name} should be a loaded CommandModule`).to.be.true;
      if (isCommandModule(mod)) {
        mod.load();
      }
    }

    const registeredNames = program.commands.map((cmd: { name: () => string }) => cmd.name());
    expect(registeredNames).to.include.members(expectedCommands.map(([name]) => name));
  });

  it("loads all registered commands including experiment-gated commands without error", () => {
    sinon.stub(experiments, "isEnabled").returns(true);
    const program = new Program();
    const client = load({
      cli: program as CLIClient["cli"],
      errorOut: sinon.stub(),
    });

    expect(() => loadRegisteredCommands(client)).not.to.throw();

    const registeredNames = program.commands.map((cmd: { name: () => string }) => cmd.name());
    expect(registeredNames).to.include("crashlytics:setup");
    expect(registeredNames).to.not.include("crashlytics:onboard:web");
  }).timeout(15000);

  it("registers crashlytics:setup under client.crashlytics.setup", () => {
    const program = new Program();
    const client = load({
      cli: program as CLIClient["cli"],
      errorOut: sinon.stub(),
    });

    const crashlytics = client.crashlytics as { setup?: unknown; onboard?: unknown };
    expect(isCommandModule(crashlytics.setup)).to.be.true;
    expect(crashlytics.onboard).to.be.undefined;

    if (isCommandModule(crashlytics.setup)) {
      crashlytics.setup.load();
    }
    const registeredNames = program.commands.map((cmd: { name: () => string }) => cmd.name());
    expect(registeredNames).to.include("crashlytics:setup");
  });

  it("registers appcheck:debugtokens create, list, prune, and delete commands", () => {
    const program = new Program();
    const client = load({
      cli: program as CLIClient["cli"],
      errorOut: sinon.stub(),
    });

    const debugtokens = (client.appcheck as { debugtokens?: Record<string, unknown> })?.debugtokens;
    expect(debugtokens).to.be.an("object");
    expect(Object.keys(debugtokens ?? {})).to.have.members(["create", "list", "prune", "delete"]);

    for (const cmdModule of Object.values(debugtokens ?? {})) {
      expect(isCommandModule(cmdModule)).to.be.true;
      if (isCommandModule(cmdModule)) {
        cmdModule.load();
      }
    }

    const registeredNames = program.commands.map((cmd: { name: () => string }) => cmd.name());
    expect(registeredNames).to.include.members([
      "appcheck:debugtokens:create",
      "appcheck:debugtokens:list",
      "appcheck:debugtokens:prune",
      "appcheck:debugtokens:delete",
    ]);
  });
  it("registers the read-only crashlytics commands without any experiment enabled", () => {
    sinon.stub(experiments, "isEnabled").returns(false);
    const client = load({
      cli: new Program() as CLIClient["cli"],
      errorOut: sinon.stub(),
    });

    const crashlytics = client.crashlytics as Record<string, Record<string, unknown>>;
    for (const [group, command] of [
      ["issues", "get"],
      ["events", "list"],
      ["events", "get"],
      ["reports", "list"],
      ["reports", "get"],
    ]) {
      expect(isCommandModule(crashlytics[group]?.[command]), `crashlytics:${group}:${command}`).to
        .be.true;
    }
  });

  it("registers crashlytics:issues:update and crashlytics:notes:* only when the crashlyticswritecli experiment is enabled", () => {
    const isEnabled = sinon.stub(experiments, "isEnabled").returns(false);
    const loadCrashlytics = (): Record<string, Record<string, unknown>> =>
      load({
        cli: new Program() as CLIClient["cli"],
        errorOut: sinon.stub(),
      }).crashlytics as Record<string, Record<string, unknown>>;

    const disabled = loadCrashlytics();
    expect(disabled.issues?.update).to.be.undefined;
    expect(disabled.notes).to.be.undefined;

    isEnabled.withArgs("crashlyticswritecli").returns(true);
    const enabled = loadCrashlytics();
    expect(isCommandModule(enabled.issues?.update)).to.be.true;
    for (const command of ["list", "create", "delete"]) {
      expect(isCommandModule(enabled.notes?.[command]), `crashlytics:notes:${command}`).to.be.true;
    }
  });

  it("registers developerknowledge commands", () => {
    const program = new Program();
    const client = load({
      cli: program as CLIClient["cli"],
      errorOut: sinon.stub(),
    });

    const dk = client.developerknowledge as {
      answer?: unknown;
      documents?: Record<string, unknown>;
    };
    expect(isCommandModule(dk.answer)).to.be.true;
    expect(dk.documents).to.be.an("object");
    expect(Object.keys(dk.documents ?? {})).to.have.members(["get", "search"]);

    if (isCommandModule(dk.answer)) {
      dk.answer.load();
    }
    for (const cmdModule of Object.values(dk.documents ?? {})) {
      expect(isCommandModule(cmdModule)).to.be.true;
      if (isCommandModule(cmdModule)) {
        cmdModule.load();
      }
    }

    const registeredNames = program.commands.map((cmd: { name: () => string }) => cmd.name());
    expect(registeredNames).to.include.members([
      "developerknowledge:answer",
      "developerknowledge:documents:get",
      "developerknowledge:documents:search",
    ]);
  });
});
