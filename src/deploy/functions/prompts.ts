import * as clc from "colorette";

import { getFunctionLabel } from "./functionsDeployHelper";
import { FirebaseError } from "../../error";
import { confirm, number, select } from "../../prompt";
import { logger } from "../../logger";
import * as backend from "./backend";
import * as pricing from "./pricing";
import * as utils from "../../utils";
import * as artifacts from "../../functions/artifacts";
import { Options } from "../../options";
import { EndpointUpdate } from "./release/planner";
import * as iam from "../../gcp/iam";
import { LifecycleEvent } from "./backend";
import { DEFAULT_CODEBASE } from "../../functions/projectConfig";
import { isFirebaseManaged } from "../../deploymentTool";

export interface ActiveSecurityPlan {
  managedServiceAccount: string;
  rolesToAdd?: string[];
  rolesToRemove?: string[];
  serviceAccountToCreate?: string;
  serviceAccountToDelete?: undefined;
}

export interface InactiveSecurityPlan {
  managedServiceAccount?: undefined;
  rolesToAdd?: undefined;
  rolesToRemove?: undefined;
  serviceAccountToCreate?: undefined;
  serviceAccountToDelete?: string;
}

export type CodebasePlan = ActiveSecurityPlan | InactiveSecurityPlan;

/**
 * Checks if a deployment will create any functions with a failure policy
 * or add a failure policy to an existing function.
 * If there are any, prompts the user to acknowledge the retry behavior.
 * @param options
 * @param functions A list of all functions in the deployment
 */
export async function promptForFailurePolicies(
  options: Options,
  want: backend.Backend,
  have: backend.Backend,
): Promise<void> {
  // Collect all the functions that have a retry policy
  const retryEndpoints = backend.allEndpoints(want).filter((e) => {
    return backend.isEventTriggered(e) && e.eventTrigger.retry;
  });

  if (retryEndpoints.length === 0) {
    return;
  }

  const newRetryEndpoints = retryEndpoints.filter((endpoint) => {
    const existing = have.endpoints[endpoint.region]?.[endpoint.id];
    return !(existing && backend.isEventTriggered(existing) && existing.eventTrigger.retry);
  });

  if (newRetryEndpoints.length === 0) {
    return;
  }

  const warnMessage =
    "The following functions will newly be retried in case of failure: " +
    clc.bold(newRetryEndpoints.sort(backend.compareFunctions).map(getFunctionLabel).join(", ")) +
    ". " +
    "Retried executions are billed as any other execution, and functions are retried repeatedly until they either successfully execute or the maximum retry period has elapsed, which can be up to 7 days. " +
    "For safety, you might want to ensure that your functions are idempotent; see https://firebase.google.com/docs/functions/retries to learn more.";

  utils.logLabeledWarning("functions", warnMessage);

  if (options.force) {
    return;
  }
  if (options.nonInteractive) {
    throw new FirebaseError("Pass the --force option to deploy functions with a failure policy", {
      exit: 1,
    });
  }
  const proceed = await confirm("Would you like to proceed with deployment?");
  if (!proceed) {
    throw new FirebaseError("Deployment canceled.", { exit: 1 });
  }
}

/**
 * Checks whether a deployment will update existing functions that belong to a different codebase.
 * Deploying takes the function over and relabels it with the deploying codebase, so another
 * codebase's live function would be silently replaced. Prompts the user to confirm, and
 * requires --force in non-interactive mode.
 * @param options The deploy options; force and nonInteractive control the prompt.
 * @param want The endpoints being deployed.
 * @param have The existing endpoints, labeled with the codebase they belong to.
 * @param wantBackends Every codebase in this deploy, keyed by name, with all of its functions.
 */
export async function promptForCodebaseChange(
  options: Options,
  want: backend.Backend,
  have: backend.Backend,
  wantBackends: Record<string, backend.Backend>,
): Promise<void> {
  const moves = backend
    .allEndpoints(want)
    .map((endpoint) => ({ endpoint, existing: have.endpoints[endpoint.region]?.[endpoint.id] }))
    .filter(({ endpoint, existing }) => {
      // A function deployed outside Firebase has no codebase label; adopting it is supported.
      if (!existing || !isFirebaseManaged(existing.labels || {})) {
        return false;
      }
      const from = existing.codebase || DEFAULT_CODEBASE;
      const to = endpoint.codebase || DEFAULT_CODEBASE;
      if (from === to) {
        return false;
      }
      // Codebases are always loaded in full, so a function missing from a codebase in this
      // deploy was removed from its source: a deliberate move rather than a takeover.
      const fromSource = wantBackends[from];
      return !fromSource || !!fromSource.endpoints[existing.region]?.[existing.id];
    });

  if (moves.length === 0) {
    return;
  }

  const moveList = moves
    .sort((a, b) => backend.compareFunctions(a.endpoint, b.endpoint))
    .map(
      ({ endpoint, existing }) =>
        `\t${getFunctionLabel(endpoint)} (from codebase ${existing?.codebase || DEFAULT_CODEBASE} to ${endpoint.codebase || DEFAULT_CODEBASE})`,
    )
    .join("\n");
  utils.logLabeledWarning(
    "functions",
    "The following functions already exist in a different codebase. Deploying will replace their code " +
      "and move them to the codebase being deployed:\n" +
      moveList,
  );

  if (options.force) {
    return;
  }
  if (options.nonInteractive) {
    throw new FirebaseError(
      "Aborting because these functions belong to a different codebase. Pass the --force option to move them to the codebase being deployed.",
      { exit: 1 },
    );
  }
  const proceed = await confirm({
    default: false,
    message: "Would you like to proceed with deployment and move these functions?",
  });
  if (!proceed) {
    throw new FirebaseError("Deployment canceled.", { exit: 1 });
  }
}

/**
 * Checks if a deployment will delete any functions.
 * If there are any, prompts the user if they should be deleted or not.
 * @param options
 * @param functions A list of functions to be deleted.
 */
export async function promptForFunctionDeletion(
  functionsToDelete: (backend.TargetIds & { platform: backend.FunctionsPlatform })[],
  options: Options,
): Promise<boolean> {
  let shouldDeleteFns = true;
  if (functionsToDelete.length === 0 || options.force) {
    return true;
  }
  const deleteList = functionsToDelete
    .sort(backend.compareFunctions)
    .map((fn) => "\t" + getFunctionLabel(fn))
    .join("\n");

  if (options.nonInteractive) {
    const deleteCommands = functionsToDelete
      .map((func) => {
        return "\tfirebase functions:delete " + func.id + " --region " + func.region;
      })
      .join("\n");

    throw new FirebaseError(
      "The following functions are found in your project but do not exist in your local source code:\n" +
        deleteList +
        "\n\nAborting because deletion cannot proceed in non-interactive mode. To fix, manually delete the functions by running:\n" +
        clc.bold(deleteCommands),
    );
  } else {
    logger.info(
      "\nThe following functions are found in your project but do not exist in your local source code:\n" +
        deleteList +
        "\n\nIf you are renaming a function or changing its region, it is recommended that you create the new " +
        "function first before deleting the old one to prevent event loss. For more info, visit " +
        clc.underline("https://firebase.google.com/docs/functions/manage-functions#modify" + "\n"),
    );
    shouldDeleteFns = await confirm({
      default: false,
      message:
        "Would you like to proceed with deletion? Selecting no will continue the rest of the deployments.",
    });
  }
  return shouldDeleteFns;
}

/**
 * Prompts users to confirm potentially unsafe function updates.
 * Cases include:
 * Migrating from 2nd gen Firestore  triggers to Firestore triggers with auth context
 * @param fnsToUpdate An array of endpoint updates
 * @param options
 * @return An array of endpoints to proceed with updating
 */
export async function promptForUnsafeMigration(
  fnsToUpdate: EndpointUpdate[],
  options: Options,
): Promise<EndpointUpdate[]> {
  const unsafeUpdates = fnsToUpdate.filter((eu) => eu.unsafe);

  if (unsafeUpdates.length === 0 || options.force) {
    return fnsToUpdate;
  }

  const warnMessage =
    "The following functions are unsafely changing event types: " +
    clc.bold(
      unsafeUpdates
        .map((eu) => eu.endpoint)
        .sort(backend.compareFunctions)
        .map(getFunctionLabel)
        .join(", "),
    ) +
    ". " +
    "While automatic migration is allowed for these functions, updating the underlying event type may result in data loss. " +
    "To avoid this, consider the best practices outlined in the migration guide: https://firebase.google.com/docs/functions/manage-functions?gen=2nd#modify-trigger";

  utils.logLabeledWarning("functions", warnMessage);

  const safeUpdates = fnsToUpdate.filter((eu) => !eu.unsafe);

  if (options.nonInteractive) {
    utils.logLabeledWarning(
      "functions",
      "Skipping updates for functions that may be unsafe to update. To update these functions anyway, deploy again in interactive mode or use the --force option.",
    );
    return safeUpdates;
  }

  for (const eu of unsafeUpdates) {
    const shouldUpdate = await confirm({
      message: `[${getFunctionLabel(
        eu.endpoint,
      )}] Would you like to proceed with the unsafe migration?`,
    });
    if (shouldUpdate) {
      safeUpdates.push(eu);
    }
  }
  return safeUpdates;
}

/**
 * Checks whether a deploy will increase the min instance idle time bill of
 * any function. Cases include:
 * Setting minInstances on a new or existing function
 * Increasing the minInstances of an existing function
 * Increasing the CPU or memory of a function with min instances
 * If there are any, prompts the user to confirm a minimum bill.
 */
export async function promptForMinInstances(
  options: Options,
  want: backend.Backend,
  have: backend.Backend,
): Promise<void> {
  if (options.force) {
    return;
  }

  const increasesCost = backend.someEndpoint(want, (wantE) => {
    // If we don't know how much this will cost, be pessimal
    if (!pricing.canCalculateMinInstanceCost(wantE)) {
      return true;
    }
    const wantCost = pricing.monthlyMinInstanceCost([wantE]);
    const haveE = have.endpoints[wantE.region]?.[wantE.id];
    let haveCost;
    if (!haveE) {
      haveCost = 0;
    } else if (!pricing.canCalculateMinInstanceCost(wantE)) {
      return true;
    } else {
      haveCost = pricing.monthlyMinInstanceCost([haveE]);
    }
    return wantCost > haveCost;
  });

  if (!increasesCost) {
    return;
  }

  if (options.nonInteractive) {
    throw new FirebaseError(
      "Pass the --force option to deploy functions that increase the minimum bill",
      {
        exit: 1,
      },
    );
  }

  // Considerations for future versions:
  // Group Tier 1 and Tier 2 regions
  // Add Tier 1 or Tier 2 annotations to functionLines
  const functionLines = backend
    .allEndpoints(want)
    .filter((fn) => fn.minInstances)
    .sort(backend.compareFunctions)
    .map((fn) => {
      return (
        `\t${getFunctionLabel(fn)}: ${fn.minInstances} instances, ` +
        backend.memoryOptionDisplayName(fn.availableMemoryMb || backend.DEFAULT_MEMORY) +
        " of memory each"
      );
    })
    .join("\n");

  let costLine;
  if (backend.someEndpoint(want, (fn) => !pricing.canCalculateMinInstanceCost(fn))) {
    costLine =
      "Cannot calculate the minimum monthly bill for this configuration. Consider running " +
      clc.bold("npm install -g firebase-tools");
  } else {
    const cost = pricing.monthlyMinInstanceCost(backend.allEndpoints(want)).toFixed(2);
    costLine = `With these options, your minimum bill will be $${cost} in a 30-day month`;
  }
  const warnMessage =
    "The following functions have reserved minimum instances. This will " +
    "reduce the frequency of cold starts but increases the minimum cost. " +
    "You will be charged for the memory allocation and a fraction of the " +
    "CPU allocation of instances while they are idle.\n\n" +
    functionLines +
    "\n\n" +
    costLine;

  utils.logLabeledWarning("functions", warnMessage);

  const proceed = await confirm("Would you like to proceed with deployment?");
  if (!proceed) {
    throw new FirebaseError("Deployment canceled.", { exit: 1 });
  }
}

/**
 * Prompt users for days before containers are cleanuped up by the cleanup policy.
 */
export async function promptForCleanupPolicyDays(
  options: Options,
  locations: string[],
): Promise<number> {
  utils.logLabeledWarning(
    "functions",
    `No cleanup policy detected for repositories in ${locations.join(", ")}. ` +
      "This may result in a small monthly bill as container images accumulate over time.",
  );

  if (options.force) {
    return artifacts.DEFAULT_CLEANUP_DAYS;
  }

  if (options.nonInteractive) {
    throw new FirebaseError(
      `Functions successfully deployed but could not set up cleanup policy in ` +
        `${locations.length > 1 ? "locations" : "location"} ${locations.join(", ")}. ` +
        `Pass the --force option to automatically set up a cleanup policy or ` +
        "run 'firebase functions:artifacts:setpolicy' to manually set up a cleanup policy.",
    );
  }

  return await number({
    default: artifacts.DEFAULT_CLEANUP_DAYS,
    message: "How many days do you want to keep container images before they're deleted?",
    validate: (days) =>
      !days || isNaN(days) || days < 0 ? "Please enter a non-negative number" : true,
  });
}

/**
 * Prompts operators for codebase-wide declarative security changes.
 */
export async function promptForSecurityChanges(
  plan: Record<string, CodebasePlan>,
  options: Options,
): Promise<void> {
  if (options.force) {
    return;
  }
  for (const [codebase, codebasePlan] of Object.entries(plan)) {
    if (codebasePlan.serviceAccountToDelete) {
      if (options.nonInteractive) {
        throw new FirebaseError(
          `Cannot opt out of declarative security and delete managed service account ${codebasePlan.serviceAccountToDelete} in non-interactive mode. Please deploy with --force to confirm.`,
          { exit: 1 },
        );
      }
      const msg = `Deploying this code will opt out of declarative security for codebase ${codebase}. All functions which do not specify a custom service account will use a default service account on next deploy. As a cleanup, the managed service account ${codebasePlan.serviceAccountToDelete} will be deleted. Continue?`;
      const confirmed = await confirm({ default: false, message: msg });
      if (!confirmed) {
        throw new FirebaseError("Deployment canceled by user.");
      }
    }

    if (codebasePlan.serviceAccountToCreate) {
      if (options.nonInteractive) {
        throw new FirebaseError(
          `Cannot enable declarative security and create managed service account ${codebasePlan.serviceAccountToCreate} in non-interactive mode. Please deploy with --force to confirm.`,
          { exit: 1 },
        );
      }
      const roleNames = await Promise.all(
        (codebasePlan.rolesToAdd || []).map((r) => iam.getRoleName(r)),
      );
      let msg = "This codebase uses declarative security. ";
      if (roleNames.length > 0) {
        msg += `It will use the following role(s):\n${roleNames
          .map((r) => `* ${r}`)
          .join("\n")}\nContinue?`;
      } else {
        msg += "It will not use any additional roles. Continue?";
      }
      const confirmed = await confirm({ default: false, message: msg });
      if (!confirmed) {
        throw new FirebaseError("Deployment canceled by user.");
      }
    } else if (
      (codebasePlan.rolesToAdd && codebasePlan.rolesToAdd.length > 0) ||
      (codebasePlan.rolesToRemove && codebasePlan.rolesToRemove.length > 0)
    ) {
      if (options.nonInteractive) {
        throw new FirebaseError(
          `Cannot modify declarative security roles for codebase ${codebase} in non-interactive mode. Please deploy with --force to confirm.`,
          { exit: 1 },
        );
      }
      let msg = `Deploying this code will modify the managed service account for codebase ${codebase}.\n`;
      if (codebasePlan.rolesToAdd && codebasePlan.rolesToAdd.length > 0) {
        const addedNames = await Promise.all(
          codebasePlan.rolesToAdd.map((r) => iam.getRoleName(r)),
        );
        msg += `All functions in this codebase will be granted the following new role(s):\n${addedNames
          .map((r) => `* ${r}`)
          .join("\n")}\n`;
      }
      if (codebasePlan.rolesToRemove && codebasePlan.rolesToRemove.length > 0) {
        const removedNames = await Promise.all(
          codebasePlan.rolesToRemove.map((r) => iam.getRoleName(r)),
        );
        msg += `All functions in this codebase will lose access to the following role(s):\n${removedNames
          .map((r) => `* ${r}`)
          .join("\n")}\n`;
      }
      msg += "Continue?";
      const confirmed = await confirm({ default: false, message: msg });
      if (!confirmed) {
        throw new FirebaseError("Deployment canceled by user.");
      }
    }
  }
}

/**
 * Prompts the user to select which lifecycle hook to execute when a partial deployment retry is detected.
 * If no lifecycle hooks are defined in wantBackend, the prompt is skipped and returns undefined.
 */
export async function promptForLifecycleEvent(
  codebase: string,
  wantBackend: backend.Backend,
  options?: Options,
): Promise<LifecycleEvent | undefined> {
  const hooks = wantBackend.lifecycleHooks || {};
  const choices: { name: string; value: LifecycleEvent | "skip" }[] = [];

  for (const hookName of Object.keys(hooks)) {
    choices.push({ name: hookName, value: hookName as LifecycleEvent });
  }

  if (choices.length === 0) {
    return undefined;
  }

  choices.push({ name: "skip (default)", value: "skip" });

  const selection = await select<LifecycleEvent | "skip">({
    message: `Cannot determine if this is a first deploy or a redeploy for codebase "${codebase}" because the last deployment was partial (either due to a failure or a filtered deploy).`,
    choices,
    default: "skip",
    nonInteractive: options?.nonInteractive,
  });

  return selection === "skip" ? undefined : selection;
}
