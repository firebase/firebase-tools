import * as clc from "colorette";
import * as path from "node:path";
import { CommanderStatic } from "commander";
import { first, last, size, head, keys, values } from "lodash";

import { FirebaseError } from "./error";
import { getInheritedOption, logWarning, withTimeout } from "./utils";
import { loadRC } from "./rc";
import { Config } from "./config";
import { configstore } from "./configstore";
import { detectProjectRoot } from "./detectProjectRoot";
import { trackEmulator, trackGA4 } from "./track";
import { selectAccount, setActiveAccount } from "./auth";
import { getProject } from "./management/projects";
import { reconcileStudioFirebaseProject } from "./management/studio";
import { requireAuth } from "./requireAuth";
import { Options } from "./options";
import { isFirebaseStudio, detectAIAgent } from "./env";
import { showDeprecationWarningBefore } from "./extensions/warnings";
import { setNonInteractive } from "./prompt";
import { logger } from "./logger";
import { setDefaultQuotaProject } from "./apiv2";
import { Constants } from "./emulator/constants";

export interface CommandModule {
  load: () => void;
}

export function isCommandModule(value: unknown): value is CommandModule {
  return typeof value === "function" && typeof (value as any).load === "function";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ActionFunction = (...args: any[]) => any;

interface BeforeFunction {
  fn: ActionFunction;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any[];
}

export interface CLIClient {
  cli: CommanderStatic;
  errorOut: (e: Error) => void;
  [key: string]: any;
}

/**
 * Command is a wrapper around commander to simplify our use of promise-based
 * actions and pre-action hooks.
 */
export class Command {
  private name = "";
  private descriptionText = "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private options: any[][] = [];
  private aliases: string[] = [];
  private actionFn: ActionFunction = (): void => {
    // noop by default, unless overwritten by `.action(fn)`.
  };
  private befores: BeforeFunction[] = [];
  private helpText = "";
  private isDeprecated = false;
  private deprecationMessage = "";
  private deprecationCondition?: (options: Record<string, unknown>) => boolean;
  private positionalArgs: { name: string; required: boolean }[] = [];

  /**
   * @param cmd the command to create.
   */
  constructor(private cmd: string) {
    this.name = first(cmd.split(" ")) || "";
  }

  /**
   * Sets the description of the command.
   * @param t a human readable description.
   * @return the command, for chaining.
   */
  description(t: string): Command {
    this.descriptionText = t;
    return this;
  }

  /**
   * Marks the command as deprecated.
   *
   * When set, `(deprecated)` is prepended to the command description and a
   * warning stating that the command will be removed in a future major version
   * is printed after the command runs (silenced when `--json` is set).
   *
   * @param message additional context or migration instructions to display.
   * @param condition optional predicate; when provided, the warning is only printed if it returns true.
   * @return the command, for chaining.
   */
  deprecated(message = "", condition?: (options: Record<string, unknown>) => boolean): Command {
    this.isDeprecated = true;
    this.deprecationMessage = message;
    this.deprecationCondition = condition;
    return this;
  }

  /**
   * Sets an alias for a command.
   * @param aliases an alternativre name for the command. Users will be able to call the command via this name.
   * @return the command, for chaining.
   */
  alias(alias: string): Command {
    this.aliases.push(alias);
    return this;
  }

  /**
   * Sets any options for the command.
   *
   * @example
   *   command.option("-d, --debug", "turn on debugging", false)
   *
   * @param args the commander-style option definition.
   * @return the command, for chaining.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  option(...args: any[]): Command {
    this.options.push(args);
    return this;
  }

  /**
   * Sets up --force flag for the command.
   *
   * @param message overrides the description for --force for this command
   * @returns the command, for chaining
   */
  withForce(message?: string): Command {
    this.options.push(["-f, --force", message || "automatically accept all interactive prompts"]);
    return this;
  }

  /**
   * Adds the --ephemeral flag to the command.
   * @return The command, for chaining.
   */
  withEphemeral(): Command {
    this.option(
      "--ephemeral",
      "ignore emulators.dataDir and start with a clean state",
      false, // Default value if the flag is not present
    );
    return this;
  }
  /**
   * Attaches a function to run before the command's action function.
   * @param fn the function to run.
   * @param args arguments, as an array, for the function.
   * @return the command, for chaining.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  before(fn: ActionFunction, ...args: any[]): Command {
    this.befores.push({ fn: fn, args: args });
    return this;
  }

  /**
   * Sets the help text for the command.
   *
   * This text is displayed when:
   *   - the `--help` flag is passed to the command, or
   *   - the `help <command>` command is used.
   *
   * @param t the human-readable help text.
   * @return the command, for chaining.
   */
  help(t: string): Command {
    this.helpText = t;
    return this;
  }

  /**
   * Sets the function to be run for the command.
   * @param fn the function to be run.
   * @return the command, for chaining.
   */
  action(fn: ActionFunction): Command {
    this.actionFn = fn;
    return this;
  }

  /**
   * Registers the command with the client. This is used to initially set up
   * all the commands and wraps their functionality with analytics and error
   * handling.
   * @param client the client object (from src/index.js).
   */
  register(client: CLIClient): void {
    const program = client.cli;
    const cmd = program.command(this.cmd);
    const description = this.isDeprecated
      ? this.descriptionText
        ? `(deprecated) ${this.descriptionText}`
        : "(deprecated)"
      : this.descriptionText;
    if (description) {
      cmd.description(description);
    }
    if (this.aliases) {
      cmd.aliases(this.aliases);
    }
    this.options.forEach(([flags, ...args]) => {
      cmd.option(flags, ...args);
    });

    if (this.helpText) {
      cmd.on("--help", () => {
        console.log(); // Seperates the help text from global options.
        console.log(this.helpText);
      });
    }

    // See below about using this private property
    this.positionalArgs = cmd._args;

    // args is an array of all the arguments provided for the command PLUS the
    // options object as provided by Commander (on the end).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    cmd.action((...args: any[]) => {
      const runner = this.runner();
      const start = process.uptime();
      const options = last(args);
      // We do not want to provide more arguments to the action functions than
      // we are able to - we're not sure what the ripple effects are. Our
      // action functions are supposed to be of the form (options, ...args)
      // where `...args` are the <required> and [optional] arguments of the
      // command. Therefore, if we check the number of arguments we have
      // against the number of arguments the action function has, we can error
      // out if we would provide too many.
      // TODO(bkendall): it would be nice to not depend on this internal
      //   property of Commander, but that's the limitation we have today. What
      //   we would like is the following:
      //   > if (args.length > this.actionFn.length)
      if (args.length - 1 > cmd._args.length) {
        client.errorOut(
          new FirebaseError(
            `Too many arguments. Run ${clc.bold(
              "firebase help " + this.name,
            )} for usage instructions`,
            { exit: 1 },
          ),
        );
        return;
      }

      const isEmulator = this.name.includes("emulator") || this.name === "serve";
      if (isEmulator) {
        void trackEmulator("command_start", { command_name: this.name });
      }

      runner(...args)
        .then(async (result) => {
          if (getInheritedOption(options, "json")) {
            await new Promise((resolve) => {
              process.stdout.write(
                JSON.stringify(
                  {
                    status: "success",
                    result: result,
                  },
                  null,
                  2,
                ),
                resolve,
              );
            });
          }
          const duration = Math.floor((process.uptime() - start) * 1000);
          try {
            const trackSuccess = trackGA4(
              "command_execution",
              {
                command_name: this.name,
                result: "success",
                interactive: getInheritedOption(options, "nonInteractive") ? "false" : "true",
              },
              duration,
            );
            const tracks = [trackSuccess];
            if (isEmulator) {
              tracks.push(
                trackEmulator("command_success", {
                  command_name: this.name,
                  duration,
                }),
              );
            }
            await withTimeout(5000, Promise.all(tracks));
          } catch (gaErr) {
            logger.debug("Analytics tracking failed during success path:", gaErr);
          }
          process.exit();
        })
        .catch(async (err) => {
          if (getInheritedOption(options, "json")) {
            await new Promise((resolve) => {
              process.stdout.write(
                JSON.stringify(
                  {
                    status: "error",
                    error: err.message,
                  },
                  null,
                  2,
                ),
                resolve,
              );
            });
          }
          const duration = Math.floor((process.uptime() - start) * 1000);
          try {
            const trackError = trackGA4(
              "command_execution",
              {
                command_name: this.name,
                result: "error",
                interactive: getInheritedOption(options, "nonInteractive") ? "false" : "true",
              },
              duration,
            );
            const tracks = [trackError];
            if (isEmulator) {
              tracks.push(
                trackEmulator("command_error", {
                  command_name: this.name,
                  duration,
                  error_type: err?.exit === 1 ? "user" : "unexpected",
                }),
              );
            }
            await withTimeout(5000, Promise.all(tracks));
          } catch (gaErr) {
            logger.debug("Analytics tracking failed during error path:", gaErr);
          }

          client.errorOut(err);
        });
    });
  }

  /**
   * Extends the options with various properties for use in commands.
   * @param options the command options object.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public async prepare(options: Options): Promise<void> {
    options = options || {};
    options.project = getInheritedOption(options, "project");

    if (
      !process.stdin.isTTY ||
      getInheritedOption(options, "nonInteractive") ||
      getInheritedOption(options, "json") || // --json implies --non-interactive.
      detectAIAgent() !== "unknown"
    ) {
      options.nonInteractive = true;
    }

    // allow override of detected non-interactive with --interactive flag
    if (getInheritedOption(options, "interactive")) {
      options.nonInteractive = false;
    }

    setNonInteractive(!!options.nonInteractive);

    if (getInheritedOption(options, "debug")) {
      options.debug = true;
    }

    if (getInheritedOption(options, "config")) {
      options.configPath = getInheritedOption(options, "config");
    }

    const onlyOption = getInheritedOption(options, "only");
    if (onlyOption) {
      // Handle cases where PowerShell replaces commas with spaces.
      // see https://github.com/firebase/firebase-tools/issues/7506
      options.only = onlyOption
        .split(/[\s,]+/)
        .filter(Boolean)
        .join(",");
    }

    const exceptOption = getInheritedOption(options, "except");
    if (exceptOption) {
      // Handle cases where PowerShell replaces commas with spaces.
      // see https://github.com/firebase/firebase-tools/issues/7506
      options.except = exceptOption
        .split(/[\s,]+/)
        .filter(Boolean)
        .join(",");
    }

    try {
      options.config = Config.load(options);
    } catch (e: any) {
      options.configError = e;
    }

    const account = getInheritedOption(options, "account");
    options.account = account;

    // selectAccount needs the projectRoot to be set.
    options.projectRoot = detectProjectRoot(options);

    const projectRoot = options.projectRoot;
    const activeAccount = selectAccount(account, projectRoot);

    if (activeAccount) {
      setActiveAccount(options, activeAccount);
    }

    await this.applyRC(options);
    if (options.project) {
      await this.resolveProjectIdentifiers(options); // Sets options.projectId.
      validateProjectId(options.projectId!);
      setDefaultQuotaProject(
        Constants.isDemoProject(options.projectId) ? "" : options.projectId || "",
      );
    } else {
      setDefaultQuotaProject("");
    }
  }

  /**
   * Apply configuration from .firebaserc files in the working directory tree.
   * @param options the command options object.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async applyRC(options: Options) {
    const rc = loadRC(options);
    options.rc = rc;
    let activeProject = this.configstoreProject(options.projectRoot || process.cwd());

    // Only fetch the Studio Workspace project if we're running in Firebase
    // Studio. If the user passes the project via --project, it should take
    // priority.
    // If this is the firebase use command, don't worry about reconciling - the user is changing it anyway
    const isUseCommand = process.argv.includes("use");
    if (isFirebaseStudio() && !options.project && !isUseCommand) {
      activeProject = await reconcileStudioFirebaseProject(options, activeProject);
    }

    options.project = options.project ?? activeProject;

    const aliases = rc.projects;
    const rcProject = options.project ? aliases[options.project] : undefined;
    if (rcProject) {
      // Look up aliases
      options.projectAlias = options.project;
      options.project = rcProject;
    } else if (!options.project && size(aliases) === 1) {
      // If there's only a single alias, use that.
      // This seems to be how we originally implemented default project - keeping this behavior to avoid breaking any unusual set ups.
      options.projectAlias = head(keys(aliases));
      options.project = head(values(aliases));
    } else if (!options.project && aliases["default"]) {
      // If there's an alias named 'default', default to that.
      options.projectAlias = "default";
      options.project = aliases["default"];
    }
  }

  private configstoreProject(dir: string) {
    const projectMap = configstore.get("activeProjects") ?? {};
    let currentDir = path.resolve(dir);
    while (true) {
      if (projectMap[currentDir]) {
        return projectMap[currentDir];
      }
      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        return null;
      }
      currentDir = parentDir;
    }
  }

  private async resolveProjectIdentifiers(options: {
    project?: string;
    projectId?: string;
    projectNumber?: string;
  }): Promise<void> {
    if (options.project?.match(/^\d+$/)) {
      await requireAuth(options);
      const { projectId, projectNumber } = await getProject(options.project);
      options.projectId = projectId;
      options.projectNumber = projectNumber;
    } else {
      options.projectId = options.project;
    }
  }

  /**
   * Returns an async function that calls the pre-action hooks and then the
   * command's action function.
   * @return an async function that executes the command.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  runner(): (...a: any[]) => Promise<any> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return async (...args: any[]) => {
      // Make sure the last argument is an object for options, add {} if none
      if (typeof last(args) !== "object" || last(args) === null) {
        args.push({});
      }

      // Args should have one entry for each positional arg (even the optional
      // ones) and end with options.
      while (args.length < this.positionalArgs.length + 1) {
        // Add "" for missing args while keeping options at the end
        args.splice(args.length - 1, 0, "");
      }

      const options = last(args);
      await this.prepare(options);

      if (this.name.startsWith("ext:")) {
        await showDeprecationWarningBefore(this.name, options, args);
      }

      for (const before of this.befores) {
        await before.fn(options, ...before.args);
      }
      const result = await this.actionFn(...args);

      if (
        this.isDeprecated &&
        !options.json &&
        !getInheritedOption(options, "json") &&
        (!this.deprecationCondition || this.deprecationCondition(options))
      ) {
        const baseMessage = `The ${clc.bold(this.name)} command is deprecated and will be removed in a future major version.`;
        logWarning(
          this.deprecationMessage ? `${baseMessage} ${this.deprecationMessage}` : baseMessage,
        );
      }

      return result;
    };
  }
}

// Project IDs must follow a certain format, as documented at:
// https://cloud.google.com/resource-manager/reference/rest/v1beta1/projects#resource:-project
// However, the regex below, matching internal ones, is more permissive so that
// some legacy projects with irregular project IDs still works.
const PROJECT_ID_REGEX = /^(?:[^:]+:)?[a-z0-9-]+$/;

/**
 * Validate the project id and throw on invalid format.
 * @param project the project id to validate
 * @throws {FirebaseError} if project id has invalid format.
 */
export function validateProjectId(project: string): void {
  if (PROJECT_ID_REGEX.test(project)) {
    return;
  }
  void trackGA4("error", {
    error_type: "Error (User)",
    details: "Invalid project ID",
  });
  const invalidMessage = "Invalid project id: " + clc.bold(project) + ".";
  if (project.toLowerCase() !== project) {
    // Attempt to be more helpful in case uppercase letters are used.
    throw new FirebaseError(invalidMessage + "\nNote: Project id must be all lowercase.");
  } else {
    throw new FirebaseError(invalidMessage);
  }
}
