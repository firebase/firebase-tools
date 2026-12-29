import { expect } from "chai";
import { Command as Program } from "commander";
import * as sinon from "sinon";

import * as auth from "../auth";
import { CLIClient } from "../command";
import { Config } from "../config";
import { FirebaseError } from "../error";
import * as fsutils from "../fsutils";
import * as initModule from "../init";
import { logger } from "../logger";
import { Options } from "../options";
import * as prompt from "../prompt";
import * as utils from "../utils";
import { command, initAction } from "./init";

describe("init command", () => {
  let initStub: sinon.SinonStub;
  let checkboxStub: sinon.SinonStub;
  let confirmStub: sinon.SinonStub;
  let writeProjectFileStub: sinon.SinonStub;
  let originalNonInteractive: boolean;

  beforeEach(() => {
    originalNonInteractive = prompt.isNonInteractive();
    sinon.stub(Config, "load").returns(null);
    sinon.stub(Config.prototype, "readProjectFile").returns({});
    writeProjectFileStub = sinon.stub(Config.prototype, "writeProjectFile");
    sinon.stub(auth, "getAllAccounts").returns([]);
    sinon.stub(auth, "selectAccount").returns(undefined);
    sinon.stub(fsutils, "fileExistsSync").returns(true);
    sinon.stub(logger, "info");
    sinon.stub(utils, "logSuccess");
    sinon.stub(utils, "logBullet");
    checkboxStub = sinon.stub(prompt, "checkbox").resolves(["hosting"]);
    confirmStub = sinon.stub(prompt, "confirm").resolves(true);
    initStub = sinon.stub(initModule, "init").resolves();
  });

  afterEach(() => {
    prompt.setNonInteractive(originalNonInteractive);
    sinon.restore();
  });

  it("registers the --only option on the init command", () => {
    const program = new Program();
    command.register({ cli: program } as CLIClient);

    const registered = program.commands.find((c) => c.name() === "init");
    expect(registered).to.exist;
    const onlyOpt = (
      registered?.options as Array<{ long?: string; flags?: string }> | undefined
    )?.find((o) => o.long === "--only");
    expect(onlyOpt).to.exist;
    expect(onlyOpt?.flags).to.equal("--only <features>");
  });

  it("initializes a single feature passed via --only", async () => {
    await initAction(undefined, { cwd: "/tmp/test-project", only: "hosting" } as Options);

    expect(checkboxStub).to.not.have.been.called;
    expect(initStub).to.have.been.calledOnce;
    const setupArg = initStub.firstCall.args[0] as initModule.Setup;
    expect(setupArg.featureArg).to.be.true;
    expect(setupArg.features).to.deep.equal(["project", "hosting", "agentSkills"]);
    expect(writeProjectFileStub).to.have.been.calledWith("firebase.json");
  });

  it("initializes multiple comma-separated features via --only in canonical order without duplicates", async () => {
    await initAction(undefined, {
      cwd: "/tmp/test-project",
      only: "emulators, hosting, firestore, hosting",
    } as Options);

    expect(checkboxStub).to.not.have.been.called;
    expect(initStub).to.have.been.calledOnce;
    const setupArg = initStub.firstCall.args[0] as initModule.Setup;
    expect(setupArg.featureArg).to.be.true;
    expect(setupArg.features).to.deep.equal([
      "project",
      "firestore",
      "hosting",
      "emulators",
      "agentSkills",
    ]);
  });

  it("normalizes whitespace-separated --only values through command.runner()", async () => {
    await command.runner()(undefined, {
      cwd: "/tmp/test-project",
      only: "hosting firestore",
    });

    expect(checkboxStub).to.not.have.been.called;
    expect(initStub).to.have.been.calledOnce;
    const setupArg = initStub.firstCall.args[0] as initModule.Setup;
    expect(setupArg.features).to.deep.equal(["project", "firestore", "hosting", "agentSkills"]);
  });

  it("deduplicates hosting:github when hosting is also passed via --only", async () => {
    await initAction(undefined, {
      cwd: "/tmp/test-project",
      only: "hosting,hosting:github",
    } as Options);

    const setupArg = initStub.firstCall.args[0] as initModule.Setup;
    expect(setupArg.features).to.deep.equal(["project", "hosting", "agentSkills"]);
  });

  it("supports hidden colon-delimited feature names like hosting:github via --only", async () => {
    await initAction(undefined, {
      cwd: "/tmp/test-project",
      only: "hosting:github",
    } as Options);

    const setupArg = initStub.firstCall.args[0] as initModule.Setup;
    expect(setupArg.features).to.deep.equal(["project", "hosting:github", "agentSkills"]);
  });

  it("rejects when both a positional feature argument and --only are provided", async () => {
    await expect(
      initAction("hosting", { cwd: "/tmp/test-project", only: "firestore" } as Options),
    ).to.be.rejectedWith(
      FirebaseError,
      /Cannot specify both a positional feature argument and --only/,
    );

    expect(initStub).to.not.have.been.called;
    expect(checkboxStub).to.not.have.been.called;
  });

  it("rejects unsupported features in --only before prompting or initializing", async () => {
    await expect(
      initAction(undefined, { cwd: "/tmp/test-project", only: "hosting,notafeature" } as Options),
    ).to.be.rejectedWith(FirebaseError, /notafeature.*is not a supported feature/);

    expect(initStub).to.not.have.been.called;
    expect(checkboxStub).to.not.have.been.called;
  });

  it("rejects empty and separator-only --only values through command.runner()", async () => {
    for (const only of ["", " , "]) {
      let caught: unknown;
      try {
        await command.runner()(undefined, { cwd: "/tmp/test-project", only });
      } catch (err) {
        caught = err;
      }
      expect(caught).to.be.instanceOf(FirebaseError);
      const firebaseErr = caught as FirebaseError;
      expect(firebaseErr.message).to.match(/Must specify at least one feature with --only/);
      expect(firebaseErr.exit).to.equal(1);
    }

    expect(checkboxStub).to.not.have.been.called;
    expect(confirmStub).to.not.have.been.called;
    expect(initStub).to.not.have.been.called;
  });

  it("rejects a positional feature with an empty --only value through command.runner()", async () => {
    let caught: unknown;
    try {
      await command.runner()("hosting", { cwd: "/tmp/test-project", only: "" });
    } catch (err) {
      caught = err;
    }
    expect(caught).to.be.instanceOf(FirebaseError);
    const firebaseErr = caught as FirebaseError;
    expect(firebaseErr.message).to.match(
      /Cannot specify both a positional feature argument and --only/,
    );
    expect(firebaseErr.exit).to.equal(1);
    expect(checkboxStub).to.not.have.been.called;
    expect(confirmStub).to.not.have.been.called;
    expect(initStub).to.not.have.been.called;
  });

  it("preserves positional feature and interactive checkbox behavior when --only is omitted", async () => {
    await initAction("hosting", { cwd: "/tmp/test-project" } as Options);
    expect(checkboxStub).to.not.have.been.called;
    expect((initStub.firstCall.args[0] as initModule.Setup).features).to.deep.equal([
      "project",
      "hosting",
      "agentSkills",
    ]);

    await initAction(undefined, { cwd: "/tmp/test-project" } as Options);
    expect(checkboxStub).to.have.been.calledOnce;
  });
});
