import { FunctionsConfig, FunctionConfig, KitSourcePackage } from "../firebaseConfig";
import { FirebaseError } from "../error";
import type { ActiveRuntime } from "../deploy/functions/runtimes/supported/types";
import * as experiments from "../experiments";

export type NormalizedConfig = [FunctionConfig, ...FunctionConfig[]];
// Stronger validated variants: local vs kit.
type FunctionConfigCommon = Omit<
  FunctionConfig,
  "source" | "codebase" | "runtime" | "kit" | "sourcePackage" | "instances"
>;

export type ValidatedLocalSingle = FunctionConfigCommon & {
  source: string;
  codebase: string;
  // runtime optional for local (auto-detected if not provided)
  runtime?: ActiveRuntime;
  disallowLegacyRuntimeConfig?: boolean;
  kit?: never;
};

export type ValidatedKitSingle = FunctionConfigCommon & {
  kit: string;
  sourcePackage?: KitSourcePackage;
  source: string;
  instances: Record<string, string>;
  codebase?: never;
  runtime?: ActiveRuntime;
};

export type ValidatedSingle = ValidatedLocalSingle | ValidatedKitSingle;
export type ValidatedConfig = [ValidatedSingle, ...ValidatedSingle[]];

export const DEFAULT_CODEBASE = "default";

/**
 * Normalize functions config to return functions config in an array form.
 */
export function normalize(config?: FunctionsConfig): NormalizedConfig {
  if (!config) {
    throw new FirebaseError("No valid functions configuration detected in firebase.json");
  }

  if (Array.isArray(config)) {
    if (config.length < 1) {
      throw new FirebaseError("Requires at least one functions.source in firebase.json.");
    }
    // Unfortunately, Typescript can't figure out that config has at least one element. We assert the type manually.
    return config as NormalizedConfig;
  }
  return [config];
}

/**
 * Check that the codebase name is less than 64 characters and only contains allowed characters.
 */
export function validateCodebase(codebase: string): void {
  if (codebase.length === 0 || codebase.length > 63 || !/^[a-z0-9_-]+$/.test(codebase)) {
    throw new FirebaseError(
      "Invalid codebase name. Codebase must be less than 64 characters and " +
        "can contain only lowercase letters, numeric characters, underscores, and dashes.",
    );
  }
}

/**
 * Check that the kit name is 40 characters or less and only contains allowed characters.
 */
export function validateKit(kit: string): void {
  if (kit.length === 0 || kit.length > 40 || !/^[a-z0-9_-]+$/.test(kit)) {
    throw new FirebaseError(
      "Invalid kit name. Kit name must be 40 characters or less and " +
        "can contain only lowercase letters, numeric characters, underscores, and dashes.",
    );
  }
}

function validateSingle(config: FunctionConfig): ValidatedSingle {
  const raw = config as Record<string, unknown>;
  if (raw.remoteSource !== undefined) {
    throw new FirebaseError(
      "'remoteSource' is not supported in firebase.json functions configuration.",
    );
  }
  if (raw.configDir !== undefined) {
    throw new FirebaseError(
      "'configDir' is not supported in firebase.json functions configuration.",
    );
  }
  if (raw.prefix !== undefined) {
    throw new FirebaseError("'prefix' is not supported in firebase.json functions configuration.");
  }

  if ("kit" in config) {
    experiments.assertEnabled("kits", "use functions kits");
    if (!config.kit) {
      throw new FirebaseError("Must specify 'kit' name in a functions kit config.");
    }
    validateKit(config.kit);
    if (config.codebase) {
      throw new FirebaseError(
        "Cannot specify both 'kit' and 'codebase' in a single functions config.",
      );
    }
    if (!config.source) {
      throw new FirebaseError("Must specify 'source' in a functions kit config.");
    }
    if (
      !config.instances ||
      typeof config.instances !== "object" ||
      Array.isArray(config.instances)
    ) {
      throw new FirebaseError(
        "Must specify 'instances' as an object mapping instance IDs to configuration paths in a functions kit config.",
      );
    }
    return config as ValidatedKitSingle;
  }

  const { source, runtime, codebase: providedCodebase, ...rest } = config;

  if (!source) {
    throw new FirebaseError("codebase source must be specified");
  }

  const codebase = providedCodebase ?? DEFAULT_CODEBASE;
  validateCodebase(codebase);
  return {
    codebase,
    ...rest,
    source,
    ...(runtime ? { runtime } : {}),
  } as ValidatedLocalSingle;
}

/**
 * Check that the property is unique in the given config.
 */
export function assertUnique(
  config: ValidatedConfig,
  property: keyof ValidatedSingle,
  propval?: string,
): void {
  const values = new Set();
  if (propval) {
    values.add(propval);
  }
  for (const single of config) {
    const value = single[property];
    if (value !== undefined) {
      if (values.has(value)) {
        throw new FirebaseError(
          `functions.${String(property)} must be unique but '${String(value)}' was used more than once.`,
        );
      }
      values.add(value);
    }
  }
}

function assertUniqueSourcePrefixPair(config: ValidatedConfig): void {
  const sourcePrefixPairs = new Set<string>();
  for (const c of config) {
    const sourceIdentifier = c.source;
    const sourceDescription = `source directory ('${c.source}')`;

    const prefixes = isKitConfig(c)
      ? Object.keys(c.instances).map((instanceId) => addKitPrefix(instanceId))
      : [""];

    for (const prefix of prefixes) {
      const key = JSON.stringify({ source: sourceIdentifier, prefix });
      if (sourcePrefixPairs.has(key)) {
        throw new FirebaseError(
          `More than one functions config specifies the same ${sourceDescription} and prefix ('${prefix}'). Please use kits with a unique instance ID to resolve this conflict.`,
        );
      }
      sourcePrefixPairs.add(key);
    }
  }
}

/**
 * Check that the kit instance ID is 40 characters or less and only contains allowed characters.
 */
export function validateKitInstanceId(instanceId: string): void {
  if (
    instanceId.length === 0 ||
    instanceId.length > 40 ||
    !/^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/.test(instanceId)
  ) {
    throw new FirebaseError(
      `Invalid kit instance ID '${instanceId}'. Instance ID must be 40 characters or less, ` +
        "can contain only lowercase letters, numeric characters, underscores, and dashes, and cannot start or end with a dash.",
    );
  }
}

/**
 * Validate each instance ID format and ensure instance IDs are unique across all kit stanzas in the project.
 * Adds each validated instance ID to `allProjectInstanceIds`.
 * @param instanceIds An iterable collection of instance IDs to validate.
 * @param allProjectInstanceIds The set of all instance IDs across the project to check against and update.
 */
export function validateAndAddKitInstances(
  instanceIds: Iterable<string>,
  allProjectInstanceIds: Set<string>,
): void {
  const seenInBatch = new Set<string>();
  for (const instanceId of instanceIds) {
    validateKitInstanceId(instanceId);
    if (seenInBatch.has(instanceId) || allProjectInstanceIds.has(instanceId)) {
      throw new FirebaseError(
        `functions kit instance ID must be unique across all kits, but '${instanceId}' was used more than once.`,
      );
    }
    seenInBatch.add(instanceId);
  }
  for (const instanceId of seenInBatch) {
    allProjectInstanceIds.add(instanceId);
  }
}

function assertUniqueKitInstancesAndCodebases(config: ValidatedConfig): void {
  const codebases = new Set<string>();
  const instanceIds = new Set<string>();

  for (const c of config) {
    if ("codebase" in c && c.codebase) {
      codebases.add(c.codebase);
    }
    if ("instances" in c && c.instances) {
      validateAndAddKitInstances(Object.keys(c.instances), instanceIds);
    }
  }

  for (const instanceId of instanceIds) {
    if (codebases.has(instanceId)) {
      throw new FirebaseError(
        `functions codebase name and kit instance ID must be mutually exclusive, but '${instanceId}' was used as both a codebase name and a kit instance ID.`,
      );
    }
  }
}

/**
 * Validate functions config.
 */
export function validate(config: NormalizedConfig): ValidatedConfig {
  const validated = config.map((cfg) => validateSingle(cfg)) as ValidatedConfig;
  assertUnique(validated, "codebase");
  assertUnique(validated, "kit");
  assertUniqueKitInstancesAndCodebases(validated);
  assertUniqueSourcePrefixPair(validated);
  return validated;
}

/**
 * Normalize and validate functions config.
 *
 * Valid functions config has exactly one config and has all required fields set.
 */
export function normalizeAndValidate(config?: FunctionsConfig): ValidatedConfig {
  return validate(normalize(config));
}

/**
 * Return functions config for given codebase or kit instance.
 */
export function configForCodebase(
  config: ValidatedConfig,
  codebaseOrInstance: string,
): ValidatedSingle {
  const codebaseCfg = config.find((c) => {
    if (isKitConfig(c)) {
      return c.instances && codebaseOrInstance in c.instances;
    }
    return c.codebase === codebaseOrInstance;
  });
  if (!codebaseCfg) {
    throw new FirebaseError(
      `No functions config found for codebase or kit instance ${codebaseOrInstance}`,
    );
  }
  return codebaseCfg;
}

/** Returns true if the codebase uses a local source. */
export function isLocalConfig(c: ValidatedSingle): c is ValidatedLocalSingle {
  return "source" in c && !("kit" in c);
}

/** Returns true if the config uses a functions kit. */
export function isKitConfig(c: ValidatedSingle): c is ValidatedKitSingle {
  return "kit" in c;
}

/** Prefix added to function names for Functions Kit instances. */
export const KIT_PREFIX = "kit-";

/** Format the function prefix for a kit instance. */
export function addKitPrefix(instanceId: string): string {
  return `${KIT_PREFIX}${instanceId}`;
}

/**
 * Resolve the directory used for .env files.
 * - Kit: returns `instances[instanceId]` if instanceId provided and present, otherwise `undefined`.
 * - Local: returns `source`.
 */
export function resolveConfigDir(c: ValidatedSingle, instanceId?: string): string | undefined {
  if (isKitConfig(c)) {
    return instanceId ? c.instances[instanceId] : undefined;
  }
  return c.source;
}

/**
 * Determines if a codebase should use runtime config.
 *
 * Only local sources that haven't opted out via disallowLegacyRuntimeConfig use runtime config.
 *
 * @param cfg The codebase configuration to check
 * @returns true if this codebase should use runtime config, false otherwise
 */
export function shouldUseRuntimeConfig(cfg: ValidatedSingle): boolean {
  return isLocalConfig(cfg) && cfg.disallowLegacyRuntimeConfig !== true;
}
