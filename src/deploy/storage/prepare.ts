import * as _ from "lodash";

import * as gcp from "../../gcp";
import { RulesDeploy, RulesetServiceType } from "../../rulesDeploy";
import { FirebaseError } from "../../error";
import { DeployOptions } from "..";

interface StorageRuleConfig {
  rules: string;
  bucket?: string;
  target?: string;
}

interface StorageContext {
  projectId?: string;
  storage?: {
    rules: StorageRuleConfig[];
    rulesConfigsToDeploy: StorageRuleConfig[];
    rulesDeploy: RulesDeploy;
  };
}

interface StorageSelection {
  allStorage: boolean;
  onlyTargets: Set<string>;
}

function invalidDeployTargetError(value: string): FirebaseError {
  return new FirebaseError(
    `Invalid Storage deploy target: "${value}". Expected "storage", "storage:rules", "storage:<target>", or "storage:<target>:rules".`,
    { exit: 1 },
  );
}

function parseStorageSelection(
  only: string | undefined,
  hasRulesTarget: boolean,
): StorageSelection {
  const onlyTargets = new Set<string>();
  if (!only) {
    return { allStorage: true, onlyTargets };
  }

  let allStorage = false;
  for (const value of only.split(",")) {
    if (value === "storage") {
      allStorage = true;
      continue;
    }
    if (!value.startsWith("storage:")) {
      continue;
    }

    const parts = value.split(":");
    const targetOrResource = parts[1];
    const resource = parts[2];
    if (!targetOrResource || parts.length > 3 || (parts.length === 3 && resource !== "rules")) {
      throw invalidDeployTargetError(value);
    }

    if (targetOrResource === "rules" && !hasRulesTarget) {
      if (resource) {
        throw invalidDeployTargetError(value);
      }
      allStorage = true;
      continue;
    }

    onlyTargets.add(targetOrResource);
  }

  return { allStorage, onlyTargets };
}

/**
 * Prepares for a Firebase Storage deployment.
 * @param context The deploy context.
 * @param options The CLI options object.
 */
export default async function (context: StorageContext, options: DeployOptions): Promise<void> {
  const rawConfig = options.config.get("storage") as
    | StorageRuleConfig
    | StorageRuleConfig[]
    | undefined;
  if (!rawConfig) {
    return;
  }

  const rawConfigs = Array.isArray(rawConfig) ? rawConfig : [rawConfig];
  const hasRulesTarget = rawConfigs.some((config) => config.target === "rules");
  const { allStorage, onlyTargets } = parseStorageSelection(options.only, hasRulesTarget);

  const rulesDeploy = new RulesDeploy(options, RulesetServiceType.FIREBASE_STORAGE);
  const rulesConfigsToDeploy: StorageRuleConfig[] = [];

  let rulesConfig: StorageRuleConfig[];
  if (!Array.isArray(rawConfig) && options.project) {
    const defaultBucket = await gcp.storage.getDefaultBucket(options.project);
    rulesConfig = [Object.assign(rawConfig, { bucket: defaultBucket })];
  } else {
    rulesConfig = rawConfigs;
  }

  const projectId = context.projectId ?? options.project ?? "";
  for (const ruleConfig of rulesConfig) {
    const target = ruleConfig.target;
    if (target) {
      options.rc.requireTarget(projectId, "storage", target);
    }
    if (allStorage || (target !== undefined && onlyTargets.has(target))) {
      rulesDeploy.addFile(ruleConfig.rules); // Add the rules to the deploy object.
      rulesConfigsToDeploy.push(ruleConfig); // Copy the rule config into our list of configs to deploy.
      if (target !== undefined) {
        onlyTargets.delete(target); // Remove the target from our only list.
      }
    }
  }

  if (onlyTargets.size !== 0) {
    throw new FirebaseError(
      `Could not find rules for the following storage targets: ${[...onlyTargets].join(", ")}`,
      { exit: 1 },
    );
  }

  _.set(context, "storage.rules", rulesConfig);
  _.set(context, "storage.rulesConfigsToDeploy", rulesConfigsToDeploy);
  _.set(context, "storage.rulesDeploy", rulesDeploy);

  await rulesDeploy.compile();
}
