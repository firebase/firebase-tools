import * as utils from "../utils";
import * as poller from "../operation-poller";
import * as gcfV1 from "../gcp/cloudfunctions";
import * as gcfV2 from "../gcp/cloudfunctionsv2";
import * as backend from "../deploy/functions/backend";
import { functionsOrigin, functionsV2Origin } from "../api";
import {
  createSecret,
  destroySecretVersion,
  getSecret,
  getSecretVersion,
  isAppHostingManaged,
  listSecrets,
  listSecretVersions,
  parseSecretResourceName,
  patchSecret,
  Secret,
  SecretVersion,
} from "../gcp/secretManager";
import { Options } from "../options";
import { FirebaseError } from "../error";
import { logWarning } from "../utils";
import { confirm } from "../prompt";
import { validateKey } from "./env";
import { logger } from "../logger";
import { assertExhaustive } from "../functional";
import { isFunctionsManaged, FIREBASE_MANAGED } from "../gcp/secretManager";
import { labels } from "../gcp/secretManager";
import { needProjectId } from "../projectUtils";
import * as Table from "cli-table3";

// For mysterious reasons, importing the poller option in fabricator.ts leads to some
// value of the poller option to be undefined at runtime. I can't figure out what's going on,
// but don't have time to find out. Taking a shortcut and copying the values directly in
// violation of DRY. Sorry!
const gcfV1PollerOptions: Omit<poller.OperationPollerOptions, "operationResourceName"> = {
  apiOrigin: functionsOrigin(),
  apiVersion: "v1",
  masterTimeout: 25 * 60 * 1_000, // 25 minutes is the maximum build time for a function
  maxBackoff: 10_000,
};

const gcfV2PollerOptions: Omit<poller.OperationPollerOptions, "operationResourceName"> = {
  apiOrigin: functionsV2Origin(),
  apiVersion: "v2",
  masterTimeout: 25 * 60 * 1_000, // 25 minutes is the maximum build time for a function
  maxBackoff: 10_000,
};

type ProjectInfo = {
  projectId: string;
  projectNumber: string;
};

function toUpperSnakeCase(key: string): string {
  return key
    .replace(/[.-]/g, "_")
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toUpperCase();
}

/**
 * Validate and transform keys to match the convention recommended by Firebase.
 */
export async function ensureValidKey(key: string, options: Options): Promise<string> {
  const transformedKey = toUpperSnakeCase(key);
  if (transformedKey !== key) {
    if (options.force) {
      throw new FirebaseError("Secret key must be in UPPER_SNAKE_CASE.");
    }
    logWarning(`By convention, secret key must be in UPPER_SNAKE_CASE.`);
    const useTransformed = await confirm({
      default: true,
      message: `Would you like to use ${transformedKey} as key instead?`,
      nonInteractive: options.nonInteractive,
      force: options.force,
    });
    if (!useTransformed) {
      throw new FirebaseError("Secret key must be in UPPER_SNAKE_CASE.");
    }
  }
  try {
    validateKey(transformedKey);
  } catch (err: any) {
    throw new FirebaseError(`Invalid secret key ${transformedKey}`, { children: [err] });
  }
  return transformedKey;
}

/**
 * Validates that a secret value is valid JSON and throws a helpful error if not.
 * @param secretName The name of the secret being validated
 * @param secretValue The value to validate
 * @throws FirebaseError if the value is not valid JSON
 */
export function validateJsonSecret(secretName: string, secretValue: string): void {
  try {
    JSON.parse(secretValue);
  } catch (e: any) {
    throw new FirebaseError(
      `Provided value for ${secretName} is not valid JSON: ${e.message}\n\n` +
        `For complex JSON values, use:\n` +
        `  firebase functions:secrets:set ${secretName} --data-file <file.json>\n` +
        `Or pipe from stdin:\n` +
        `  cat <file.json> | firebase functions:secrets:set ${secretName} --format=json`,
    );
  }
}

/**
 * Ensure secret exists. Optionally prompt user to have non-Firebase managed keys be managed by Firebase.
 */
export async function ensureSecret(
  projectId: string,
  name: string,
  options: Options,
): Promise<Secret> {
  try {
    const secret = await getSecret(projectId, name);
    if (isAppHostingManaged(secret)) {
      logWarning(
        "Your secret is managed by Firebase App Hosting. Continuing will disable automatic deletion of old versions.",
      );
      const stopTracking = await confirm({
        message: "Do you wish to continue?",
        nonInteractive: options.nonInteractive,
        force: options.force,
      });
      if (stopTracking) {
        delete secret.labels[FIREBASE_MANAGED];
        await patchSecret(secret.projectId, secret.name, secret.labels);
      } else {
        throw new Error(
          "A secret cannot be managed by both Firebase App Hosting and Cloud Functions for Firebase",
        );
      }
    } else if (!isFunctionsManaged(secret)) {
      if (!options.force) {
        logWarning(
          "Your secret is not managed by Cloud Functions for Firebase. " +
            "Firebase managed secrets are automatically pruned to reduce your monthly cost for using Secret Manager. ",
        );
        const updateLabels = await confirm({
          default: true,
          message: `Would you like to have your secret ${secret.name} managed by Cloud Functions for Firebase?`,
          nonInteractive: options.nonInteractive,
          force: options.force,
        });
        if (updateLabels) {
          return patchSecret(projectId, secret.name, {
            ...secret.labels,
            ...labels(),
          });
        }
      }
    }
    return secret;
  } catch (err: any) {
    if (err.status !== 404) {
      throw err;
    }
  }
  return await createSecret(projectId, name, labels());
}

/**
 * Collects all secret environment variables of endpoints.
 */
export function of(endpoints: backend.Endpoint[]): backend.SecretEnvVar[] {
  return endpoints.reduce(
    (envs, endpoint) => [...envs, ...(endpoint.secretEnvironmentVariables || [])],
    [] as backend.SecretEnvVar[],
  );
}

/**
 * Generates an object mapping secret's with their versions.
 */
export function getSecretVersions(endpoint: backend.Endpoint): Record<string, string> {
  return (endpoint.secretEnvironmentVariables || []).reduce(
    (memo, { secret, version }) => {
      memo[secret] = version || "";
      return memo;
    },
    {} as Record<string, string>,
  );
}

/**
 * Checks whether a secret is in use by the given endpoint.
 */
export function inUse(projectInfo: ProjectInfo, secret: Secret, endpoint: backend.Endpoint) {
  const { projectId, projectNumber } = projectInfo;
  for (const sev of of([endpoint])) {
    if (
      (sev.projectId === projectId || sev.projectId === projectNumber) &&
      sev.secret === secret.name
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a secret version in use by the given endpoint.
 */
export function versionInUse(
  projectInfo: ProjectInfo,
  sv: SecretVersion,
  endpoint: backend.Endpoint,
): boolean {
  const { projectId, projectNumber } = projectInfo;
  for (const sev of of([endpoint])) {
    if (
      (sev.projectId === projectId || sev.projectId === projectNumber) &&
      sev.secret === sv.secret.name &&
      sev.version === sv.versionId
    ) {
      return true;
    }
  }
  return false;
}

// A SecretEnvVar without fields that are only populated during deploy prepare.
export type SecretForPruning = Required<Omit<backend.SecretEnvVar, "allowVersionPinning">>;

/**
 * Returns all secret versions from Firebase managed secrets unused in the given list of endpoints.
 */
export async function pruneSecrets(
  projectInfo: ProjectInfo,
  endpoints: backend.Endpoint[],
): Promise<SecretForPruning[]> {
  const { projectId, projectNumber } = projectInfo;
  const pruneKey = (name: string, version: string) => `${name}@${version}`;
  const prunedSecrets: Set<string> = new Set();

  // A server-side label filter matches one value; isFunctionsManaged accepts both managed values.
  const haveSecrets = (await listSecrets(projectId)).filter(isFunctionsManaged);
  const enabledVersions = new Map<string, string[]>();
  for (const secret of haveSecrets) {
    // Disabled versions are a user's recoverable safety net; only functions:secrets:destroy removes them.
    const versions = await listSecretVersions(projectId, secret.name, `state: ENABLED`);
    enabledVersions.set(
      secret.name,
      versions.map((v) => v.versionId),
    );
    for (const version of versions) {
      prunedSecrets.add(pruneKey(secret.name, version.versionId));
    }
  }

  for (const sev of of(endpoints)) {
    if (sev.projectId !== projectId && sev.projectId !== projectNumber) {
      continue;
    }
    const name = sev.secret.includes("/") ? parseSecretResourceName(sev.secret).name : sev.secret;
    // Only managed secrets have prunable versions. Skipping the rest also skips secrets
    // that were deleted or that the caller cannot read.
    const candidates = enabledVersions.get(name);
    if (!candidates) {
      continue;
    }
    if (!sev.version) {
      throw new FirebaseError(`Secret ${sev.secret} version is unexpectedly empty.`);
    }
    let version = sev.version;
    if (version === "latest") {
      // Version ids increase in creation order, so "latest" is the highest id. If "latest" is
      // disabled, this keeps the highest enabled version too, which errs toward keeping.
      if (!candidates.length) {
        continue;
      }
      version = String(Math.max(...candidates.map(Number)));
    }
    prunedSecrets.delete(pruneKey(name, version));
  }

  return Array.from(prunedSecrets)
    .map((key) => key.split("@"))
    .map(([secret, version]) => ({ projectId, version, secret, key: secret }));
}

/**
 * Returns the version id that "latest" currently resolves to, or undefined if it cannot be read.
 * Never throws: callers use it only to choose versions to clean up, which must not block a write.
 */
export async function resolveLatestVersion(
  projectId: string,
  name: string,
): Promise<string | undefined> {
  try {
    return (await getSecretVersion(projectId, name, "latest")).versionId;
  } catch (err: any) {
    if (err?.status !== 404) {
      logger.debug(`Could not resolve the latest version of secret ${name}: ${err?.message}`);
    }
    return undefined;
  }
}

export type PruneResult = {
  destroyed: backend.SecretEnvVar[];
  erred: { message: string }[];
};

/**
 * Destroys the given secret versions, continuing past individual failures so callers
 * can report exactly which versions were destroyed and which were not.
 */
export async function destroySecretVersions(versions: SecretForPruning[]): Promise<PruneResult> {
  const destroyed: PruneResult["destroyed"] = [];
  const erred: PruneResult["erred"] = [];
  const destroyResults = await utils.allSettled<backend.SecretEnvVar>(
    versions.map(async (sev) => {
      await destroySecretVersion(sev.projectId, sev.secret, sev.version);
      return sev;
    }),
  );

  for (const result of destroyResults) {
    if (result.status === "fulfilled") {
      destroyed.push(result.value);
    } else {
      erred.push(result.reason as { message: string });
    }
  }
  return { destroyed, erred };
}

/**
 * Prune and destroy all unused secret versions. Only Firebase managed secrets will be scanned.
 */
export async function pruneAndDestroySecrets(
  projectInfo: ProjectInfo,
  endpoints: backend.Endpoint[],
): Promise<PruneResult> {
  const { projectId, projectNumber } = projectInfo;

  logger.debug("Pruning secrets to find unused secret versions...");
  const unusedSecrets: SecretForPruning[] = await module.exports.pruneSecrets(
    { projectId, projectNumber },
    endpoints,
  );

  if (unusedSecrets.length === 0) {
    return { destroyed: [], erred: [] };
  }

  const msg = unusedSecrets.map((s) => `${s.secret}@${s.version}`);
  logger.debug(`Found unused secret versions: ${msg}. Destroying them...`);
  return destroySecretVersions(unusedSecrets);
}

/**
 * Updates given endpoint to use the given secret version.
 */
export async function updateEndpointSecret(
  projectInfo: ProjectInfo,
  secretVersion: SecretVersion,
  endpoint: backend.Endpoint,
): Promise<backend.Endpoint> {
  const { projectId, projectNumber } = projectInfo;

  if (!inUse(projectInfo, secretVersion.secret, endpoint)) {
    return endpoint;
  }

  const updatedSevs: Required<backend.SecretEnvVar>[] = [];
  for (const sev of of([endpoint])) {
    const updatedSev = { ...sev } as Required<backend.SecretEnvVar>;
    if (
      (updatedSev.projectId === projectId || updatedSev.projectId === projectNumber) &&
      updatedSev.secret === secretVersion.secret.name
    ) {
      updatedSev.version = secretVersion.versionId;
    }
    updatedSevs.push(updatedSev);
  }

  if (endpoint.platform === "gcfv1") {
    const fn = gcfV1.functionFromEndpoint(endpoint, "");
    const op = await gcfV1.updateFunction({
      name: fn.name,
      runtime: fn.runtime,
      entryPoint: fn.entryPoint,
      secretEnvironmentVariables: updatedSevs,
    });
    const cfn = await poller.pollOperation<gcfV1.CloudFunction>({
      ...gcfV1PollerOptions,
      operationResourceName: op.name,
    });
    return gcfV1.endpointFromFunction(cfn);
  } else if (endpoint.platform === "gcfv2") {
    const fn = gcfV2.functionFromEndpoint(endpoint);
    // Omit buildConfig.source on secret-only updates so patching secretEnvironmentVariables does
    // not trigger a rebuild or fail if the original source archive was deleted.
    delete fn.buildConfig.source;
    const op = await gcfV2.updateFunction({
      ...fn,
      serviceConfig: {
        ...fn.serviceConfig,
        secretEnvironmentVariables: updatedSevs,
      },
    });
    const cfn = await poller.pollOperation<gcfV2.OutputCloudFunction>({
      ...gcfV2PollerOptions,
      operationResourceName: op.name,
    });
    return gcfV2.endpointFromFunction(cfn);
  } else if (endpoint.platform === "run") {
    // This may be tricky because the image has been deleted. How does this work
    // with GCF?
    throw new FirebaseError("Updating Cloud Run functions is not yet implemented.");
  } else {
    assertExhaustive(endpoint.platform);
  }
}

/**
 * Describe the given secret.
 */
export async function describeSecret(key: string, options: Options): Promise<any> {
  const projectId = needProjectId(options);
  const versions = await listSecretVersions(projectId, key);

  const table = new Table({
    head: ["Version", "State"],
    style: { head: ["yellow"] },
  });
  for (const version of versions) {
    table.push([version.versionId, version.state]);
  }
  logger.info(table.toString());
  return { secrets: versions };
}
