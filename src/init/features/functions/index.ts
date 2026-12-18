import * as clc from "colorette";

import { logger } from "../../../logger";
import { input, select } from "../../../prompt";
import { requirePermissions } from "../../../requirePermissions";
import { Options } from "../../../options";
import { ensure } from "../../../ensureApiEnabled";
import { Config } from "../../../config";
import {
  normalizeAndValidate,
  configForCodebase,
  validateCodebase,
  assertUnique,
} from "../../../functions/projectConfig";
import { FirebaseError } from "../../../error";
import { functionsOrigin, runtimeconfigOrigin } from "../../../api";
import * as supported from "../../../deploy/functions/runtimes/supported";
import * as experiments from "../../../experiments";
import { isBillingEnabled } from "../../../gcp/cloudbilling";
import { logLabeledWarning } from "../../../utils";
import { Setup } from "../..";

const MAX_ATTEMPTS = 5;

async function warnIfSparkBillingPlan(setup: Setup, projectId: string): Promise<void> {
  try {
    const billingSetup: Setup = setup.projectId ? setup : { ...setup, projectId };
    const billingEnabled = await isBillingEnabled(billingSetup);
    if (!billingEnabled) {
      const upgradeUrl = `https://console.firebase.google.com/project/${projectId}/usage/details`;
      logLabeledWarning(
        "functions",
        `Project ${clc.bold(projectId)} is not on the Blaze billing plan. ` +
          `Cloud Functions deployment requires the pay-as-you-go (Blaze) billing plan, ` +
          `though you can still develop and test locally with the Firebase Emulator Suite.\n` +
          `To upgrade your project, visit: ${upgradeUrl}`,
      );
      if (Array.isArray(setup.instructions)) {
        setup.instructions.push(
          `Upgrade project ${clc.bold(projectId)} to the Blaze billing plan before running ${clc.bold("firebase deploy")}: ${upgradeUrl}`,
        );
      }
    }
  } catch (err: unknown) {
    logger.debug(`Unable to check billing status for ${projectId}:`, err);
  }
}

/**
 * Set up a new firebase project for functions.
 */
export async function askQuestions(setup: any, config: Config, options: Options): Promise<void> {
  const projectId: string | undefined = setup?.projectId || setup?.rcfile?.projects?.default;
  if (projectId) {
    await requirePermissions({ ...options, project: projectId });
    await Promise.all([
      ensure(projectId, functionsOrigin(), "unused", true),
      ensure(projectId, runtimeconfigOrigin(), "unused", true),
    ]);
    await warnIfSparkBillingPlan(setup as Setup, projectId);
  }
  setup.functions = {};
  // check if functions have been initialized yet
  if (!config.src.functions) {
    setup.config.functions = [];
    return initNewCodebase(setup);
  }
  setup.config.functions = normalizeAndValidate(setup.config.functions);
  const codebases = setup.config.functions.map((cfg: any) => clc.bold(cfg.codebase));
  logger.info(`\nDetected existing codebase(s): ${codebases.join(", ")}\n`);
  const choices = [
    {
      name: "Initialize",
      value: "new",
    },
    {
      name: "Overwrite",
      value: "overwrite",
    },
  ];
  const initOpt = await select({
    message: "Would you like to initialize a new codebase, or overwrite an existing one?",
    default: "new",
    choices,
  });
  return initOpt === "new" ? initNewCodebase(setup) : overwriteCodebase(setup);
}

/**
 *  User dialogue to set up configuration for functions codebase.
 */
async function initNewCodebase(setup: any): Promise<void> {
  logger.info("Let's create a new codebase for your functions.");
  logger.info("A directory corresponding to the codebase will be created in your project");
  logger.info("with sample code pre-configured.\n");

  logger.info("See https://firebase.google.com/docs/functions/organize-functions for");
  logger.info("more information on organizing your functions using codebases.\n");

  logger.info(`Functions can be deployed with ${clc.bold("firebase deploy")}.\n`);

  let source: string;
  let codebase: string;

  if (setup.config.functions.length === 0) {
    source = "functions";
    codebase = "default";
  } else {
    let attempts = 0;
    while (true) {
      if (attempts++ >= MAX_ATTEMPTS) {
        throw new FirebaseError(
          "Exceeded max number of attempts to input valid codebase name. Please restart.",
        );
      }
      codebase = await input("What should be the name of this codebase?");
      try {
        validateCodebase(codebase);
        assertUnique(setup.config.functions, "codebase", codebase);
        break;
      } catch (err: any) {
        logger.error(err as FirebaseError);
      }
    }

    attempts = 0;
    while (true) {
      if (attempts >= MAX_ATTEMPTS) {
        throw new FirebaseError(
          "Exceeded max number of attempts to input valid source. Please restart.",
        );
      }
      attempts++;
      source = await input({
        message: `In what sub-directory would you like to initialize your functions for codebase ${clc.bold(
          codebase,
        )}?`,
        default: codebase,
      });
      try {
        assertUnique(setup.config.functions, "source", source);
        break;
      } catch (err: any) {
        logger.error(err as FirebaseError);
      }
    }
  }

  setup.config.functions.push({
    source,
    codebase,
    // Disable legacy runtime config for new codebases by default
    disallowLegacyRuntimeConfig: true,
  });
  setup.functions.source = source;
  setup.functions.codebase = codebase;
  return languageSetup(setup);
}

async function overwriteCodebase(setup: any): Promise<void> {
  let codebase;
  if (setup.config.functions.length > 1) {
    const choices = setup.config.functions.map((cfg: any) => ({
      name: cfg["codebase"],
      value: cfg["codebase"],
    }));
    codebase = await select({
      message: "Which codebase would you like to overwrite?",
      choices,
    });
  } else {
    codebase = setup.config.functions[0].codebase; // only one codebase exists
  }

  const cbconfig = configForCodebase(setup.config.functions, codebase);
  setup.functions.source = cbconfig.source;
  setup.functions.codebase = cbconfig.codebase;

  logger.info(`\nOverwriting ${clc.bold(`codebase ${codebase}...\n`)}`);
  return languageSetup(setup);
}

/**
 * User dialogue to set up configuration for functions codebase language choice.
 */
async function languageSetup(setup: any): Promise<void> {
  // During genkit setup, Typescript is always selected.
  if (setup.languageOverride) {
    return;
  }

  const choices = [
    {
      name: "JavaScript",
      value: "javascript",
    },
    {
      name: "TypeScript",
      value: "typescript",
    },
  ];
  if (!setup.featureInfo?.dataconnectResolver) {
    // SQL Connect resolvers do not yet support Python.
    choices.push({
      name: "Python",
      value: "python",
    });
  }
  if (experiments.isEnabled("dartfunctions")) {
    choices.push({
      name: "Dart",
      value: "dart",
    });
  }
  const language = await select({
    message: "What language would you like to use to write Cloud Functions?",
    default: "javascript",
    choices,
  });
  const cbconfig = configForCodebase(setup.config.functions, setup.functions.codebase);
  switch (language) {
    case "javascript":
      cbconfig.ignore = [
        "node_modules",
        ".git",
        "firebase-debug.log",
        "firebase-debug.*.log",
        "*.local",
      ];
      break;
    case "typescript":
      cbconfig.ignore = [
        "node_modules",
        ".git",
        "firebase-debug.log",
        "firebase-debug.*.log",
        "*.local",
      ];
      break;
    case "python":
      cbconfig.ignore = ["venv", ".git", "firebase-debug.log", "firebase-debug.*.log", "*.local"];
      // In practical sense, latest supported runtime will not be a decomissioned runtime,
      // but in theory this doesn't have to be the case.
      cbconfig.runtime = supported.latest("python") as supported.ActiveRuntime;
      break;
    case "dart":
      cbconfig.ignore = [
        ".dart_tool",
        ".git",
        "firebase-debug.log",
        "firebase-debug.*.log",
        "*.local",
      ];
      // In practical sense, latest supported runtime will not be a decomissioned runtime,
      // but in theory this doesn't have to be the case.
      cbconfig.runtime = supported.latest("dart") as supported.ActiveRuntime;
      break;
  }
  setup.functions.languageChoice = language;
}

export async function actuate(setup: any, config: Config): Promise<void> {
  // During genkit setup, always select TypeScript here.
  if (setup.languageOverride) {
    return require(`./${String(setup.languageOverride)}`).setup(setup, config);
  }
  return require(`./${String(setup.functions.languageChoice)}`).setup(setup, config);
}
