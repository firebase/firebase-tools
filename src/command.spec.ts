import { expect } from "chai";
import { Command as Program } from "commander";
import * as sinon from "sinon";
import * as rc from "./rc";
import * as track from "./track";
import * as utils from "./utils";
import nock from "./test/helpers/nock";
import { configstore } from "./configstore";

import { Command, CLIClient, validateProjectId } from "./command";
import { FirebaseError } from "./error";
import * as extWarnings from "./extensions/warnings";
import { getDefaultQuotaProject, setDefaultQuotaProject } from "./apiv2";

describe("Command", () => {
  let command: Command;

  beforeEach(() => {
    command = new Command("example");
  });

  it("should allow all basic behavior", () => {
    expect(() => {
      command.description("description!");
      command.option("-x, --foobar", "description", "value");
      command.withForce();
      command.before(
        (arr: string[]) => {
          return arr;
        },
        ["foo", "bar"],
      );
      command.alias("example2");
      command.help("here's how!");
      command.action(() => {
        // do nothing
      });
    }).not.to.throw();
  });

  it("should not mutate its options when registered more than once", () => {
    command.option("-x, --foobar", "description", "value");
    command.withForce();

    // A fresh client (commander program) per registration mirrors firebase-tools
    // being imported as a module and used across multiple CLI invocations, where
    // each runner re-registers the same cached command instance (see
    // src/commands/index.ts).
    const makeClient = () => ({ cli: new Program() }) as CLIClient;

    // register() used to shift the flags out of each stored option array, so
    // repeated registration eventually passed `undefined` to commander and threw
    // `Cannot read properties of undefined (reading 'indexOf')`.
    expect(() => {
      command.register(makeClient());
      command.register(makeClient());
      command.register(makeClient());
    }).not.to.throw();

    // The stored option definitions must be preserved across registrations.
    expect((command as unknown as { options: unknown[][] }).options).to.deep.equal([
      ["-x, --foobar", "description", "value"],
      ["-f, --force", "automatically accept all interactive prompts"],
    ]);
  });

  describe("runner", () => {
    let rcStub: sinon.SinonStub;
    let configstoreStub: sinon.SinonStub;

    beforeEach(() => {
      configstoreStub = sinon.stub(configstore, "get").returns({});
      rcStub = sinon
        .stub(rc, "loadRC")
        .returns(new rc.RC(undefined, { projects: { default: "default-project" } }));
    });

    afterEach(() => {
      rcStub.restore();
      configstoreStub.restore();
      nock.cleanAll();
    });

    it("should work when no arguments are passed and options", async () => {
      const run = command
        .action((options) => {
          options.foo = "bar";
          return options;
        })
        .runner();

      const result = run({ foo: "baz" });
      await expect(result).to.eventually.have.property("foo", "bar");
    });

    it("should execute befores before the action", async () => {
      const run = command
        .before((options) => {
          options.foo = true;
        })
        .action((options) => {
          if (options.foo) {
            options.bar = "baz";
          }
          return options;
        })
        .runner();

      const result = run({});
      await expect(result).to.eventually.have.property("bar");
    });

    it("should terminate execution if a before errors", async () => {
      const run = command
        .before(() => {
          throw new Error("foo");
        })
        .action(() => {
          throw new Error("THIS IS NOT FOO");
        })
        .runner();

      const result = run();
      return expect(result).to.be.rejectedWith("foo");
    });

    it("should reject the promise if an error is thrown", async () => {
      const run = command
        .action(() => {
          throw new Error("foo");
        })
        .runner();

      const result = run();
      await expect(result).to.be.rejectedWith("foo");
    });

    it("should resolve a numeric --project flag into a project id", async () => {
      nock("https://cloudresourcemanager.googleapis.com").get("/v1/projects/12345678").reply(200, {
        projectNumber: "12345678",
        projectId: "resolved-project",
      });
      nock("https://serviceusage.googleapis.com")
        .get("/v1/projects/12345678/services/cloudresourcemanager.googleapis.com")
        .reply(200, {
          state: "ENABLED",
        });
      const run = command
        .action((options) => {
          return {
            project: options.project,
            projectNumber: options.projectNumber,
            projectId: options.projectId,
          };
        })
        .runner();

      const result = await run({ project: "12345678", token: "thisisatoken" });
      expect(result).to.deep.eq({
        projectId: "resolved-project",
        projectNumber: "12345678",
        project: "12345678",
      });
    });

    it("should resolve a non-numeric --project flag into a project id", async () => {
      const run = command
        .action((options) => {
          return {
            project: options.project,
            projectNumber: options.projectNumber,
            projectId: options.projectId,
          };
        })
        .runner();

      const result = await run({ project: "resolved-project" });
      expect(result).to.deep.eq({
        projectId: "resolved-project",
        projectNumber: undefined,
        project: "resolved-project",
      });
    });

    it("should use the 'default' alias if no project is passed", async () => {
      const run = command
        .action((options) => {
          return {
            project: options.project,
            projectNumber: options.projectNumber,
            projectId: options.projectId,
          };
        })
        .runner();

      const result = await run({});
      expect(result).to.deep.eq({
        projectId: "default-project",
        projectNumber: undefined,
        project: "default-project",
      });
    });
  });

  it("should handle comma separated values in 'only' options", async () => {
    const run = command
      .action((options) => {
        return {
          only: options.only,
        };
      })
      .runner();

    const result = await run({
      only: "firestore,hosting,auth",
    });

    expect(result).to.deep.eq({
      only: "firestore,hosting,auth",
    });
  });

  it("should normalize space separated values in 'only' options", async () => {
    const run = command
      .action((options) => {
        return {
          only: options.only,
        };
      })
      .runner();

    const result = await run({
      only: "firestore hosting auth",
    });

    expect(result).to.deep.eq({
      only: "firestore,hosting,auth",
    });
  });

  it("should normalize space and commas separated values in 'only' options", async () => {
    const run = command
      .action((options) => {
        return {
          only: options.only,
        };
      })
      .runner();

    const result = await run({
      only: "firestore, hosting,  auth",
    });

    expect(result).to.deep.eq({
      only: "firestore,hosting,auth",
    });
  });

  it("should normalize space and commas separated values in 'except' options", async () => {
    const run = command
      .action((options) => {
        return {
          except: options.except,
        };
      })
      .runner();

    const result = await run({
      except: "firestore, hosting,  auth",
    });

    expect(result).to.deep.eq({
      except: "firestore,hosting,auth",
    });
  });

  describe("deprecated", () => {
    let logWarningStub: sinon.SinonStub;
    let rcStub: sinon.SinonStub;
    let configstoreStub: sinon.SinonStub;

    beforeEach(() => {
      configstoreStub = sinon.stub(configstore, "get").returns({});
      rcStub = sinon
        .stub(rc, "loadRC")
        .returns(new rc.RC(undefined, { projects: { default: "default-project" } }));
      logWarningStub = sinon.stub(utils, "logWarning");
    });

    afterEach(() => {
      logWarningStub.restore();
      rcStub.restore();
      configstoreStub.restore();
      nock.cleanAll();
    });

    it("should print deprecation warning with custom message after action runs", async () => {
      const order: string[] = [];
      logWarningStub.callsFake(() => order.push("warn"));
      const deprecatedCmd = new Command("old:cmd").deprecated("Use new:cmd instead.").action(() => {
        order.push("action");
        return "ok";
      });

      await deprecatedCmd.runner()({});

      expect(order).to.deep.equal(["action", "warn"]);
      expect(logWarningStub).to.have.been.calledOnce;
      const loggedMessage = logWarningStub.firstCall.args[0] as string;
      expect(loggedMessage).to.include("old:cmd");
      expect(loggedMessage).to.include("will be removed in a future major version");
      expect(loggedMessage).to.include("Use new:cmd instead.");
    });

    it("should skip deprecation warning when condition returns false", async () => {
      const deprecatedCmd = new Command("old:cmd")
        .deprecated("Migrate soon.", (opts) => opts.mode !== "functions")
        .action(() => "ok");

      await deprecatedCmd.runner()({ mode: "functions" });
      expect(logWarningStub).to.not.have.been.called;

      await deprecatedCmd.runner()({ mode: "extensions" });
      expect(logWarningStub).to.have.been.calledOnce;
    });

    it("should print deprecation warning in non-interactive runs", async () => {
      const deprecatedCmd = new Command("old:cmd").deprecated("Migrate soon.").action(() => "ok");

      await deprecatedCmd.runner()({ nonInteractive: true });

      expect(logWarningStub).to.have.been.calledOnce;
      expect(logWarningStub.firstCall.args[0] as string).to.include("Migrate soon.");
    });

    it("should silence deprecation warning when --json is set", async () => {
      const deprecatedCmd = new Command("old:cmd").deprecated("Migrate soon.").action(() => "ok");

      await deprecatedCmd.runner()({ json: true });
      await deprecatedCmd.runner()({ parent: { json: true } });

      expect(logWarningStub).to.not.have.been.called;
    });

    it("should not print deprecation warning for non-deprecated commands", async () => {
      const run = command.action(() => "ok").runner();
      await run({});

      expect(logWarningStub).to.not.have.been.called;
    });

    it("should prepend (deprecated) to description when registered", () => {
      const client = {
        cli: new Program(),
        errorOut: sinon.stub(),
      } as unknown as CLIClient;
      const deprecatedCmd = new Command("old:cmd")
        .description("do something old")
        .deprecated("Use new:cmd instead.")
        .action(() => "ok");

      deprecatedCmd.register(client);

      const registered = client.cli.commands.find((c) => c.name() === "old:cmd");
      expect(registered?.description()).to.equal("(deprecated) do something old");
    });
  });

  describe("extensions deprecation hooks", () => {
    let beforeStub: sinon.SinonStub;
    let rcStub: sinon.SinonStub;
    let configstoreStub: sinon.SinonStub;

    beforeEach(() => {
      configstoreStub = sinon.stub(configstore, "get").returns({});
      rcStub = sinon
        .stub(rc, "loadRC")
        .returns(new rc.RC(undefined, { projects: { default: "default-project" } }));
      beforeStub = sinon.stub(extWarnings, "showDeprecationWarningBefore").resolves();
    });

    afterEach(() => {
      beforeStub.restore();
      rcStub.restore();
      configstoreStub.restore();
      nock.cleanAll();
    });

    it("should invoke extension pre-hook for ext:* commands", async () => {
      const extListCommand = new Command("ext:list").action(() => "ok");
      await extListCommand.runner()({});

      expect(beforeStub).to.have.been.calledOnceWith("ext:list");
    });

    it("should not invoke extension pre-hook for non-ext commands", async () => {
      const run = command.action(() => "ok").runner();
      await run({});

      expect(beforeStub).to.not.have.been.called;
    });
  });

  describe("register", () => {
    let exitStub: sinon.SinonStub;

    beforeEach(() => {
      sinon.stub(configstore, "get").returns({});
      sinon
        .stub(rc, "loadRC")
        .returns(new rc.RC(undefined, { projects: { default: "default-project" } }));
      sinon.stub(track, "trackGA4").resolves();
      sinon.stub(track, "trackEmulator").resolves();
      exitStub = sinon.stub(process, "exit");
    });

    afterEach(() => {
      sinon.restore();
      nock.cleanAll();
    });

    it("should still call client.errorOut when analytics tracking times out on command error", async () => {
      const deployError = new FirebaseError("There was an error deploying functions", { exit: 2 });
      sinon.stub(utils, "withTimeout").rejects(new Error("Timed out."));
      let resolveErrorOut!: () => void;
      const errorOutCalled = new Promise<void>((resolve) => {
        resolveErrorOut = resolve;
      });
      const errorOutStub = sinon.stub().callsFake(() => {
        resolveErrorOut();
      });
      const client = {
        cli: new Program(),
        errorOut: errorOutStub,
      } as unknown as CLIClient;
      command.action(() => {
        throw deployError;
      });
      command.register(client);

      client.cli.parse(["node", "firebase", "example"]);
      await errorOutCalled;

      expect(errorOutStub.calledOnceWithExactly(deployError)).to.be.true;
      expect(exitStub.called).to.be.false;
    });

    it("should exit cleanly without calling client.errorOut when analytics tracking times out on success", async () => {
      sinon.stub(utils, "withTimeout").rejects(new Error("Timed out."));
      let resolveExit!: () => void;
      const exitCalled = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      exitStub.callsFake((() => {
        resolveExit();
      }) as unknown as typeof process.exit);
      const errorOutStub = sinon.stub();
      const client = {
        cli: new Program(),
        errorOut: errorOutStub,
      } as unknown as CLIClient;
      command.action(() => "ok");
      command.register(client);

      client.cli.parse(["node", "firebase", "example"]);
      await exitCalled;

      expect(exitStub.calledOnce).to.be.true;
      expect(errorOutStub.called).to.be.false;
    });
  });

  describe("default quota project", () => {
    let rcStub: sinon.SinonStub;
    let configstoreStub: sinon.SinonStub;

    beforeEach(() => {
      setDefaultQuotaProject("");
      configstoreStub = sinon.stub(configstore, "get").returns({});
      rcStub = sinon
        .stub(rc, "loadRC")
        .returns(new rc.RC(undefined, { projects: { default: "default-project" } }));
    });

    afterEach(() => {
      setDefaultQuotaProject("");
      rcStub.restore();
      configstoreStub.restore();
    });

    it("should set default quota project to resolved projectId in prepare()", async () => {
      await command.prepare({ project: "my-project" } as any);
      expect(getDefaultQuotaProject()).to.equal("my-project");
    });

    it("should resolve default quota project from .firebaserc alias", async () => {
      await command.prepare({} as any);
      expect(getDefaultQuotaProject()).to.equal("default-project");
    });

    it("should clear default quota project when no project is active", async () => {
      setDefaultQuotaProject("stale-project");
      rcStub.returns(new rc.RC(undefined, {}));

      await command.prepare({} as any);
      expect(getDefaultQuotaProject()).to.equal("");
    });

    it("should clear default quota project for demo- projects", async () => {
      setDefaultQuotaProject("stale-project");

      await command.prepare({ project: "demo-local-app" } as any);
      expect(getDefaultQuotaProject()).to.equal("");
    });
  });
});

describe("validateProjectId", () => {
  it("should not throw for valid project ids", () => {
    expect(() => validateProjectId("example")).not.to.throw();
    expect(() => validateProjectId("my-project")).not.to.throw();
    expect(() => validateProjectId("myproject4fun")).not.to.throw();
  });

  it("should not throw for legacy project ids", () => {
    // The project IDs below are not technically valid, but some legacy projects
    // may have IDs like that. We should not block these.
    // https://cloud.google.com/resource-manager/reference/rest/v1beta1/projects#resource:-project
    expect(() => validateProjectId("example-")).not.to.throw();
    expect(() => validateProjectId("0123456")).not.to.throw();
    expect(() => validateProjectId("google.com:some-project")).not.to.throw();
  });

  it("should block invalid project ids", () => {
    expect(() => validateProjectId("EXAMPLE")).to.throw(FirebaseError, /Invalid project id/);
    expect(() => validateProjectId("!")).to.throw(FirebaseError, /Invalid project id/);
    expect(() => validateProjectId("with space")).to.throw(FirebaseError, /Invalid project id/);
    expect(() => validateProjectId(" leadingspace")).to.throw(FirebaseError, /Invalid project id/);
    expect(() => validateProjectId("trailingspace ")).to.throw(FirebaseError, /Invalid project id/);
    expect(() => validateProjectId("has.dot")).to.throw(FirebaseError, /Invalid project id/);
  });

  it("should error with additional note for uppercase project ids", () => {
    expect(() => validateProjectId("EXAMPLE")).to.throw(FirebaseError, /lowercase/);
    expect(() => validateProjectId("Example")).to.throw(FirebaseError, /lowercase/);
    expect(() => validateProjectId("Example-Project")).to.throw(FirebaseError, /lowercase/);
  });
});
