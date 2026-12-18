import { expect } from "chai";
import * as sinon from "sinon";
import { setupProgressiveHelp, getNamespaceDescription, CommanderCommand } from "./progressiveHelp";
import { CLIClient } from "../command";
import { CommanderStatic } from "commander";
import { VALID_DEPLOY_TARGETS } from "../deploy";
import * as experiments from "../experiments";

interface MockCommand extends CommanderCommand {
  _name: string;
  _description: string;
  commands: MockCommand[];
  capturedCommands: MockCommand[];
  description(desc: string): MockCommand;
  action(cb: () => void): MockCommand;
  on(event: string, callback: () => void): MockCommand;
  command(name: string): MockCommand;
}

describe("progressiveHelp", function (this: any) {
  this.timeout(5000);
  let mockProgram: MockCommand;
  let mockClient: CLIClient;

  beforeEach(() => {
    const createMockCommand = (name: string): MockCommand => {
      const cmd = {
        _name: name,
        _description: "",
        commands: [] as MockCommand[],
        capturedCommands: [] as MockCommand[],
        name() {
          return this._name;
        },
        description(desc: string) {
          this._description = desc;
          return this;
        },
        action() {
          return this;
        },
        on() {
          return this;
        },
        helpInformation: function (this: CommanderCommand) {
          const self = this as unknown as MockCommand;
          self.capturedCommands = [...self.commands];
          return "";
        },
        command(childName: string) {
          const childCmd = createMockCommand(childName);
          this.commands.push(childCmd);
          return childCmd;
        },
      };
      return cmd;
    };

    mockProgram = createMockCommand("firebase");

    mockClient = {
      cli: mockProgram as unknown as CommanderStatic,
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      errorOut: () => {},
    };
  });

  afterEach(() => {
    sinon.restore();
  });

  it("registers missing intermediate namespaces", () => {
    // Register leaf commands directly
    mockProgram.command("firestore:databases:create");
    mockProgram.command("firestore:databases:list");
    mockProgram.command("firestore:delete");
    mockProgram.command("deploy");

    setupProgressiveHelp(mockClient);

    const registeredNames = mockProgram.commands.map((cmd: MockCommand) => cmd.name());

    // Should register "firestore" and "firestore:databases"
    expect(registeredNames).to.include("firestore");
    expect(registeredNames).to.include("firestore:databases");

    // Should register dummy commands for all deploy targets
    for (const target of VALID_DEPLOY_TARGETS) {
      expect(registeredNames).to.include(`deploy:${target}`);
    }
  });

  it("patches helpInformation to filter commands based on progressive prefix", () => {
    mockProgram.command("deploy");
    const firestore = mockProgram.command("firestore");
    mockProgram.command("firestore:delete");
    const fDatabases = mockProgram.command("firestore:databases");
    mockProgram.command("firestore:databases:create");
    mockProgram.command("firestore:databases:list");

    setupProgressiveHelp(mockClient);

    // 1. Test root program filtering
    mockProgram.helpInformation();
    const rootNames = mockProgram.capturedCommands.map((c) => c.name());
    expect(rootNames).to.have.members(["deploy", "firestore"]);

    // 2. Test "firestore" namespace filtering
    firestore.helpInformation();
    const firestoreNames = firestore.capturedCommands.map((c) => c.name());
    expect(firestoreNames).to.have.members(["firestore:delete", "firestore:databases"]);

    // 3. Test "firestore:databases" namespace filtering
    fDatabases.helpInformation();
    const dbNames = fDatabases.capturedCommands.map((c) => c.name());
    expect(dbNames).to.have.members(["firestore:databases:create", "firestore:databases:list"]);
  });

  describe("crashlytics descriptions", () => {
    const CRASHLYTICS_COMMANDS = [
      "crashlytics:setup",
      "crashlytics:symbols:upload",
      "crashlytics:mappingfile:generateid",
      "crashlytics:mappingfile:upload",
      "crashlytics:sourcemap:upload",
      "crashlytics:heapdumps:enable",
      "crashlytics:heapdumps:disable",
      "crashlytics:heapdumps:status",
      "crashlytics:issues:get",
      "crashlytics:events:list",
      "crashlytics:events:get",
      "crashlytics:reports:list",
      "crashlytics:reports:get",
    ];

    const describedAs = (cmds: MockCommand[]): Record<string, string> =>
      Object.fromEntries(cmds.map((c) => [c.name(), c._description]));

    beforeEach(() => {
      mockProgram.command("deploy");
      for (const name of CRASHLYTICS_COMMANDS) {
        mockProgram.command(name);
      }
    });

    it("describes all crashlytics capabilities in `firebase --help` when crashlyticscli is enabled", () => {
      sinon.stub(experiments, "isEnabled").withArgs("crashlyticscli").returns(true);

      setupProgressiveHelp(mockClient);
      mockProgram.helpInformation();

      expect(describedAs(mockProgram.capturedCommands)["crashlytics"]).to.equal(
        "investigate Crashlytics issues, events, and reports, and manage symbols and mappings",
      );
    });

    it("keeps the symbols and mappings description when crashlyticscli is disabled", () => {
      sinon.stub(experiments, "isEnabled").withArgs("crashlyticscli").returns(false);

      expect(getNamespaceDescription("crashlytics")).to.equal(
        "manage Crashlytics symbols and mappings",
      );
    });

    it("gives each command group in `firebase crashlytics --help` a specific description", () => {
      sinon.stub(experiments, "isEnabled").withArgs("crashlyticscli").returns(true);

      setupProgressiveHelp(mockClient);
      const [crashlytics] = mockProgram.commands.filter((c) => c.name() === "crashlytics");
      crashlytics.helpInformation();

      expect(describedAs(crashlytics.capturedCommands)).to.deep.equal({
        "crashlytics:setup": "",
        "crashlytics:symbols": "upload native symbol files",
        "crashlytics:mappingfile": "generate and upload Android mapping files",
        "crashlytics:sourcemap": "upload JavaScript source maps",
        "crashlytics:heapdumps": "manage Crashlytics heap dump collection for Android apps",
        "crashlytics:issues": "view Crashlytics issue details",
        "crashlytics:events": "list and view Crashlytics events",
        "crashlytics:reports": "list and view Crashlytics reports",
      });
    });

    it("does not describe read-only crashlytics command groups as managing resources", () => {
      for (const ns of ["crashlytics:issues", "crashlytics:events", "crashlytics:reports"]) {
        expect(getNamespaceDescription(ns)).not.to.match(/manage|resources/);
      }
    });
  });

  it("falls back to a generic description for namespaces without one", () => {
    expect(getNamespaceDescription("firestore:databases")).to.equal(
      "manage firestore:databases resources",
    );
  });
});
