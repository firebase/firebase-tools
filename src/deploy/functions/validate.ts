import * as path from "path";
import * as clc from "colorette";

import { FirebaseError } from "../../error";
import { getSecretVersion, SecretVersion } from "../../gcp/secretManager";
import * as cloudtasks from "../../gcp/cloudtasks";
import { logger } from "../../logger";
import {
  EndpointFilter,
  endpointMatchesFilter,
  generationDowngradeMessage,
  getFunctionLabel,
} from "./functionsDeployHelper";
import { serviceForEndpoint } from "./services";
import * as fsutils from "../../fsutils";
import * as backend from "./backend";
import * as utils from "../../utils";
import * as secrets from "../../functions/secrets";
import { DEFAULT_CODEBASE } from "../../functions/projectConfig";
import { assertExhaustive } from "../../functional";
import { FIRESTORE_EVENTS } from "../../functions/events/v2";

/**
 * GCF Gen 1 has a max timeout of 540s.
 */
const MAX_V1_TIMEOUT_SECONDS = 540;

/**
 * Eventarc triggers are implicitly limited by Pub/Sub's ack deadline (600s).
 * However, GCFv2 API prevents creation of functions with timeout > 540s.
 * See https://cloud.google.com/pubsub/docs/subscription-properties#ack_deadline
 */
const MAX_V2_EVENTS_TIMEOUT_SECONDS = 540;

/**
 * Cloud Scheduler has a max attempt deadline of 30 minutes.
 * See https://cloud.google.com/scheduler/docs/reference/rest/v1/projects.locations.jobs#Job.FIELDS.attempt_deadline
 */
const MAX_V2_SCHEDULE_TIMEOUT_SECONDS = 1800;

/**
 * Cloud Tasks has a max dispatch deadline of 30 minutes.
 * See https://cloud.google.com/tasks/docs/reference/rest/v2/projects.locations.queues.tasks#Task.FIELDS.dispatch_deadline
 */
const MAX_V2_TASK_QUEUE_TIMEOUT_SECONDS = 1800;

/**
 * HTTP and Callable functions have a max timeout of 60 minutes.
 * See https://cloud.google.com/run/docs/configuring/request-timeout
 */
const MAX_V2_HTTP_TIMEOUT_SECONDS = 3600;

/**
 * Cloud Scheduler requires attempt deadline in range [15s, 30min] with default of 3min.
 * See https://cloud.google.com/scheduler/docs/reference/rest/v1/projects.locations.jobs#Job.FIELDS.attempt_deadline
 */
export const DEFAULT_V2_SCHEDULE_ATTEMPT_DEADLINE_SECONDS = 180;
export const MAX_V2_SCHEDULE_ATTEMPT_DEADLINE_SECONDS = 1800;

function matchingIds(
  endpoints: backend.Endpoint[],
  filter: (endpoint: backend.Endpoint) => boolean,
): string {
  return endpoints
    .filter(filter)
    .map((endpoint) => endpoint.id)
    .join(",");
}

const mem = (endpoint: backend.Endpoint): backend.MemoryOptions =>
  endpoint.availableMemoryMb || backend.DEFAULT_MEMORY;
const cpu = (endpoint: backend.Endpoint): number => {
  return endpoint.cpu === "gcf_gen1"
    ? backend.memoryToGen1Cpu(mem(endpoint))
    : endpoint.cpu ?? backend.memoryToGen2Cpu(mem(endpoint));
};

function validateScheduledTimeout(ep: backend.Endpoint): void {
  if (
    backend.isScheduleTriggered(ep) &&
    ep.timeoutSeconds &&
    ep.timeoutSeconds > MAX_V2_SCHEDULE_ATTEMPT_DEADLINE_SECONDS
  ) {
    utils.logLabeledWarning(
      "functions",
      `Scheduled function ${ep.id} has a timeout of ${ep.timeoutSeconds} seconds, ` +
        `which exceeds the maximum attempt deadline of ${MAX_V2_SCHEDULE_ATTEMPT_DEADLINE_SECONDS} seconds for Cloud Scheduler. ` +
        "This is probably not what you want! Having a timeout longer than the attempt deadline may lead to unexpected retries and multiple function executions. " +
        `The attempt deadline will be capped at ${MAX_V2_SCHEDULE_ATTEMPT_DEADLINE_SECONDS} seconds.`,
    );
  }
}

/** Validate that the configuration for endpoints are valid. */
export function endpointsAreValid(wantBackend: backend.Backend, codebase = DEFAULT_CODEBASE): void {
  validateLifecycleHooks(wantBackend, codebase);
  const endpoints = backend.allEndpoints(wantBackend);
  functionIdsAreValid(endpoints);
  taskQueueFunctionNamesAreValid(endpoints);
  validateTimeoutConfig(endpoints);
  for (const ep of endpoints) {
    validateScheduledTimeout(ep);
    if (ep.platform === "run" && backend.isEventTriggered(ep)) {
      if (!FIRESTORE_EVENTS.some((eventType) => eventType === ep.eventTrigger.eventType)) {
        throw new FirebaseError(
          `Event type ${ep.eventTrigger.eventType} is not supported for Cloud Run functions yet.`,
        );
      }
      if (ep.eventTrigger.retry) {
        throw new FirebaseError(
          `Retry policies are not supported for Cloud Run event function ${ep.id} yet.`,
        );
      }
    }
    const service = serviceForEndpoint(ep);
    if (backend.isBlockingTriggered(ep)) {
      if (service.name === "noop") {
        throw new FirebaseError(
          `Unrecognized blocking trigger type: ${ep.blockingTrigger.eventType}. Please update your CLI with ${clc.bold("npm install -g firebase-tools@latest")}.`,
          { exit: 1 },
        );
      }
    }
    service.validateTrigger(ep, wantBackend);
  }

  // Our SDK doesn't let people articulate this, but it's theoretically possible in the manifest syntax.
  const gcfV1WithConcurrency = matchingIds(
    endpoints,
    (endpoint) => (endpoint.concurrency || 1) !== 1 && endpoint.platform === "gcfv1",
  );
  if (gcfV1WithConcurrency.length) {
    const msg = `Cannot set concurrency on the functions ${gcfV1WithConcurrency} because they are GCF gen 1`;
    throw new FirebaseError(msg);
  }

  const tooSmallForConcurrency = matchingIds(endpoints, (endpoint) => {
    if ((endpoint.concurrency || 1) === 1) {
      return false;
    }
    return cpu(endpoint) < backend.MIN_CPU_FOR_CONCURRENCY;
  });
  if (tooSmallForConcurrency.length) {
    const msg =
      "The following functions are configured to allow concurrent " +
      "execution and less than one full CPU. This is not supported: " +
      tooSmallForConcurrency;
    throw new FirebaseError(msg);
  }
  cpuConfigIsValid(endpoints);
}

/**
 * Rejects an existing gcfv2 function or Cloud Run service being redeployed as gcfv1. Runs
 * before the source is prepared, and before inferDetailsFromExisting copies settings that
 * are only legal on the existing generation onto the gcfv1 endpoint.
 */
export function noGenerationDowngrades(
  wantBackends: Record<string, backend.Backend>,
  existingBackend: backend.Backend,
): void {
  const msgs: string[] = [];
  for (const wantBackend of Object.values(wantBackends)) {
    for (const want of backend.allEndpoints(wantBackend).sort(backend.compareFunctions)) {
      const have = existingBackend.endpoints[want.region]?.[want.id];
      const msg = have && generationDowngradeMessage(want, have);
      if (msg) {
        msgs.push(msg);
      }
    }
  }
  if (msgs.length) {
    throw new FirebaseError(msgs.join("\n"));
  }
}

/**
 *  Validate that endpoints have valid CPU configuration.
 *  Enforces https://cloud.google.com/run/docs/configuring/cpu.
 */
export function cpuConfigIsValid(endpoints: backend.Endpoint[]): void {
  const gcfV1WithCPU = matchingIds(
    endpoints,
    (endpoint) => endpoint.platform === "gcfv1" && typeof endpoint["cpu"] !== "undefined",
  );
  if (gcfV1WithCPU.length) {
    const msg = `Cannot set CPU on the functions ${gcfV1WithCPU} because they are GCF gen 1`;
    throw new FirebaseError(msg);
  }

  const invalidCPU = matchingIds(endpoints, (endpoint) => {
    const c: number = cpu(endpoint);
    if (c < 0.08) {
      return true;
    }
    if (c < 1) {
      return false;
    }
    // But whole CPU is limited to fixed sizes
    return ![1, 2, 4, 6, 8].includes(c);
  });
  if (invalidCPU.length) {
    const msg = `The following functions have invalid CPU settings ${invalidCPU}. Valid CPU options are (0.08, 1], 2, 4, 6, 8, or "gcf_gen1"`;
    throw new FirebaseError(msg);
  }

  const smallCPURegions = ["australia-southeast2", "asia-northeast3", "asia-south2"];
  const tooBigCPUForRegion = matchingIds(
    endpoints,
    (endpoint) => smallCPURegions.includes(endpoint.region) && cpu(endpoint) > 4,
  );
  if (tooBigCPUForRegion) {
    const msg = `The functions ${tooBigCPUForRegion} have > 4 CPU in a region that supports a maximum 4 CPU`;
    throw new FirebaseError(msg);
  }

  const tooSmallCPUSmall = matchingIds(
    endpoints,
    (endpoint) => mem(endpoint) > 512 && cpu(endpoint) < 0.5,
  );
  if (tooSmallCPUSmall) {
    const msg = `The functions ${tooSmallCPUSmall} have too little CPU for their memory allocation. A minimum of 0.5 CPU is needed to set a memory limit greater than 512MiB`;
    throw new FirebaseError(msg);
  }

  const tooSmallCPUBig = matchingIds(
    endpoints,
    (endpoint) => mem(endpoint) > 1024 && cpu(endpoint) < 1,
  );
  if (tooSmallCPUBig) {
    const msg = `The functions ${tooSmallCPUSmall} have too little CPU for their memory allocation. A minimum of 1 CPU is needed to set a memory limit greater than 1GiB`;
    throw new FirebaseError(msg);
  }
  const tooSmallMemory4CPU = matchingIds(
    endpoints,
    (endpoint) => cpu(endpoint) === 4 && mem(endpoint) < 2 << 10,
  );
  if (tooSmallMemory4CPU) {
    const msg = `The functions ${tooSmallMemory4CPU} have too little memory for their CPU. Functions with 4 CPU require at least 2GiB`;
    throw new FirebaseError(msg);
  }
  const tooSmallMemory6CPU = matchingIds(
    endpoints,
    (endpoint) => cpu(endpoint) === 6 && mem(endpoint) < 3 << 10,
  );
  if (tooSmallMemory6CPU) {
    const msg = `The functions ${tooSmallMemory6CPU} have too little memory for their CPU. Functions with 6 CPU require at least 3GiB`;
    throw new FirebaseError(msg);
  }
  const tooSmallMemory8CPU = matchingIds(
    endpoints,
    (endpoint) => cpu(endpoint) === 8 && mem(endpoint) < 4 << 10,
  );
  if (tooSmallMemory8CPU) {
    const msg = `The functions ${tooSmallMemory8CPU} have too little memory for their CPU. Functions with 8 CPU require at least 4GiB`;
    throw new FirebaseError(msg);
  }
}

/**
 * Validates that the timeout for each endpoint is within acceptable limits.
 * This is a breaking change to prevent dangerous infinite retry loops and confusing timeouts.
 */
export function validateTimeoutConfig(endpoints: backend.Endpoint[]): void {
  const invalidEndpoints: { ep: backend.Endpoint; limit: number }[] = [];
  for (const ep of endpoints) {
    const timeout = ep.timeoutSeconds;
    if (!timeout) {
      continue;
    }

    let limit: number | undefined;
    if (ep.platform === "gcfv1") {
      limit = MAX_V1_TIMEOUT_SECONDS;
    } else if (backend.isEventTriggered(ep)) {
      limit = MAX_V2_EVENTS_TIMEOUT_SECONDS;
    } else if (backend.isScheduleTriggered(ep)) {
      limit = MAX_V2_SCHEDULE_TIMEOUT_SECONDS;
    } else if (backend.isTaskQueueTriggered(ep)) {
      limit = MAX_V2_TASK_QUEUE_TIMEOUT_SECONDS;
    } else if (
      backend.isHttpsTriggered(ep) ||
      backend.isCallableTriggered(ep) ||
      backend.isDataConnectGraphqlTriggered(ep)
    ) {
      limit = MAX_V2_HTTP_TIMEOUT_SECONDS;
    }

    if (limit !== undefined && timeout > limit) {
      invalidEndpoints.push({ ep, limit });
    }
  }

  if (invalidEndpoints.length === 0) {
    return;
  }

  const invalidList = invalidEndpoints
    .sort((a, b) => backend.compareFunctions(a.ep, b.ep))
    .map(({ ep, limit }) => `\t${getFunctionLabel(ep)}: ${ep.timeoutSeconds}s (limit: ${limit}s)`)
    .join("\n");

  const msg =
    "The following functions have timeouts that exceed the maximum allowed for their trigger type:\n\n" +
    invalidList +
    "\n\nFor more information, see https://firebase.google.com/docs/functions/quotas#time_limits";
  throw new FirebaseError(msg);
}

/** Validate that all endpoints in the given set of backends are unique */
export function endpointsAreUnique(backends: Record<string, backend.Backend>): void {
  const endpointToCodebases: Record<string, Set<string>> = {}; // function name -> codebases

  for (const [codebase, b] of Object.entries(backends)) {
    for (const endpoint of backend.allEndpoints(b)) {
      const key = backend.functionName(endpoint);
      const cs = endpointToCodebases[key] || new Set();
      cs.add(codebase);
      endpointToCodebases[key] = cs;
    }
  }

  const conflicts: Record<string, string[]> = {};
  for (const [fn, codebases] of Object.entries(endpointToCodebases)) {
    if (codebases.size > 1) {
      conflicts[fn] = Array.from(codebases);
    }
  }

  if (Object.keys(conflicts).length === 0) {
    return;
  }

  const msgs = Object.entries(conflicts).map(([fn, codebases]) => `${fn}: ${codebases.join(",")}`);
  throw new FirebaseError(
    "More than one codebase claims following functions:\n\t" + `${msgs.join("\n\t")}`,
  );
}

/**
 * Check that functions directory exists.
 * @param sourceDir Absolute path to source directory.
 * @param projectDir Absolute path to project directory.
 * @throws { FirebaseError } Functions directory must exist.
 */
export function functionsDirectoryExists(sourceDir: string, projectDir: string): void {
  if (!fsutils.dirExistsSync(sourceDir)) {
    const sourceDirName = path.relative(projectDir, sourceDir);
    const msg =
      `could not deploy functions because the ${clc.bold('"' + sourceDirName + '"')} ` +
      `directory was not found. Please create it or specify a different source directory in firebase.json`;
    throw new FirebaseError(msg);
  }
}

/**
 * Validate function names only contain letters, numbers, underscores, and hyphens
 * and not exceed 63 characters in length.
 * @param functionNames Object containing function names as keys.
 * @throws { FirebaseError } Function names must be valid.
 */
export function functionIdsAreValid(functions: { id: string; platform: string }[]): void {
  // TODO: cannot end with a _ or -
  const functionName = /^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/;
  const invalidIds = functions.filter((fn) => !functionName.test(fn.id));
  if (invalidIds.length !== 0) {
    const msg =
      `${invalidIds.map((f) => f.id).join(", ")} function name(s) can only contain letters, ` +
      `numbers, underscores, hyphens, and not exceed 63 characters in length`;
    throw new FirebaseError(msg);
  }
}

/**
 * Validate that task queue function names conform to Cloud Tasks queue ID naming rules.
 * Unlike Cloud Functions, Cloud Tasks queue IDs (which we derive from the function name)
 * cannot contain underscores. See
 * https://cloud.google.com/tasks/docs/reference/rest/v2/projects.locations.queues#Queue
 * @throws { FirebaseError } Task queue function names must be valid Cloud Tasks queue IDs.
 */
export function taskQueueFunctionNamesAreValid(endpoints: backend.Endpoint[]): void {
  const invalidIds = [
    ...new Set(
      endpoints
        .filter(backend.isTaskQueueTriggered)
        .filter((ep) => !cloudtasks.isValidQueueId(ep.id))
        .map((ep) => ep.id),
    ),
  ];
  if (invalidIds.length !== 0) {
    const msg =
      `Task queue function name(s) ${invalidIds.join(", ")} cannot be used as ` +
      `Cloud Tasks queue IDs. Rename each function to use only letters, numbers, and hyphens. ` +
      `In Python, use camelCase (for example, myTaskFunction) or a single word. ` +
      `Previously deployed functions with invalid names can be removed via firebase deploy or firebase functions:delete.`;
    throw new FirebaseError(msg);
  }
}

/**
 * Validate secret environment variables setting, if any.
 * A bad secret configuration can lead to a significant delay in function deploys.
 *
 * If validation fails for any secret config, throws a FirebaseError.
 */
export async function secretsAreValid(projectId: string, wantBackend: backend.Backend) {
  const endpoints = backend
    .allEndpoints(wantBackend)
    .filter((e) => e.secretEnvironmentVariables && e.secretEnvironmentVariables.length > 0);
  validatePlatformTargets(endpoints);
  await validateSecretVersions(projectId, endpoints);
}

const secretsSupportedPlatforms: readonly backend.FunctionsPlatform[] =
  backend.AllFunctionsPlatforms;
/**
 * Ensures that all endpoints specifying secret environment variables target platform that supports the feature.
 */
function validatePlatformTargets(endpoints: backend.Endpoint[]) {
  const unsupported = endpoints.filter((e) => !secretsSupportedPlatforms.includes(e.platform));
  if (unsupported.length > 0) {
    const errs = unsupported.map((e) => `${e.id}[platform=${e.platform}]`);
    throw new FirebaseError(
      `Tried to set secret environment variables on ${errs.join(", ")}. ` +
        `Only ${secretsSupportedPlatforms.join(", ")} support secret environments.`,
    );
  }
}

/**
 * Validate each secret version referenced in target endpoints.
 *
 * A secret version is valid if:
 *   1) It exists.
 *   2) It's in state "enabled".
 *
 * By default, secrets versions are overriden to be the latest version at
 * deploy time. This is distinct from being set to the string "latest"
 * which would not have any pinning at all.
 *
 * We currently allow users to pin a specific, non-latest version only if
 * the secret's binding came from a .env reference that specifies that version.
 */
async function validateSecretVersions(projectId: string, endpoints: backend.Endpoint[]) {
  const toResolve: Set<string> = new Set();
  for (const s of secrets.of(endpoints)) {
    toResolve.add(s.secret);
  }

  const results = await utils.allSettled(
    Array.from(toResolve).map(async (secret): Promise<SecretVersion> => {
      // We resolve the secret to its latest version - we usually do not allow CF3 customers to pin secret versions.
      const sv = await getSecretVersion(projectId, secret, "latest");
      logger.debug(
        `Resolved latest secret version of ${clc.bold(secret)} to ${clc.bold(sv.versionId)}.`,
      );
      return sv;
    }),
  );

  const secretVersions: Record<string, SecretVersion> = {};
  const errs: FirebaseError[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") {
      const sv = result.value;
      if (sv.state !== "ENABLED") {
        errs.push(
          new FirebaseError(
            `Expected secret ${sv.secret.name}@${sv.versionId} to be in state ENABLED not ${sv.state}.`,
          ),
        );
      }
      secretVersions[sv.secret.name] = sv;
    } else {
      errs.push(new FirebaseError((result.reason as { message: string }).message));
    }
  }

  if (errs.length) {
    throw new FirebaseError("Failed to validate secret versions", { children: errs });
  }

  // Fill in versions.
  for (const s of secrets.of(endpoints)) {
    if (!s.version || !s.allowVersionPinning) {
      s.version = secretVersions[s.secret].versionId;
    }
    // This is a sentinel field that should not be exposed to Cloud Run.
    delete s.allowVersionPinning;
    if (!s.version) {
      throw new FirebaseError(
        "Secret version is unexpectedly undefined. This should never happen.",
      );
    }
  }
}

/**
 * Check that all filters match at least one endpoint.
 */
export function checkFiltersIntegrity(
  wantBackends: Record<string, backend.Backend>,
  filters?: EndpointFilter[],
): void {
  if (!filters) {
    return;
  }
  for (const filter of filters) {
    let matched = false;
    for (const b of Object.values(wantBackends)) {
      if (backend.someEndpoint(b, (e) => endpointMatchesFilter(e, filter))) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      const parts = [];
      if (filter.codebase) {
        parts.push(filter.codebase);
      }
      if (filter.idChunks) {
        parts.push(filter.idChunks.join("-"));
      }
      throw new FirebaseError(`No function matches the filter: ${parts.join(":")}`);
    }
  }
}

/** Validate that the lifecycle hooks target valid endpoints in the backend. */
export function validateLifecycleHooks(
  wantBackend: backend.Backend,
  codebase = DEFAULT_CODEBASE,
): void {
  if (!wantBackend.lifecycleHooks) {
    return;
  }
  const endpoints = backend.allEndpoints(wantBackend);
  for (const [eventType, hook] of Object.entries(wantBackend.lifecycleHooks)) {
    const keys = Object.keys(hook).filter((k) => ["task", "call", "http"].includes(k));
    if (keys.length !== 1) {
      throw new FirebaseError(
        `Lifecycle hook "${eventType}" must specify exactly one action (task, call, or http).`,
      );
    }

    if ("task" in hook) {
      const targetEndpoint = findAndValidateTargetEndpoint({
        endpoints,
        functionName: hook.task.function,
        eventType,
        codebase,
      });
      if (!backend.isTaskQueueTriggered(targetEndpoint)) {
        throw new FirebaseError(`Lifecycle hook "${eventType}" expects a task queue function.`);
      }
    } else if ("call" in hook) {
      throw new FirebaseError(`Lifecycle hook action type "call" is not supported in the CLI yet.`);
    } else if ("http" in hook) {
      throw new FirebaseError(`Lifecycle hook action type "http" is not supported in the CLI yet.`);
    } else {
      assertExhaustive(hook);
    }
  }
}

function findAndValidateTargetEndpoint({
  endpoints,
  functionName,
  eventType,
  codebase,
}: {
  endpoints: backend.Endpoint[];
  functionName: string;
  eventType: string;
  codebase: string;
}): backend.Endpoint {
  const targetEndpoint = endpoints.find((e) => e.id === functionName);
  if (!targetEndpoint) {
    throw new FirebaseError(
      `Target endpoint "${functionName}" not found in codebase "${codebase}" for lifecycle hook "${eventType}".`,
    );
  }
  if (targetEndpoint.platform === "gcfv1") {
    throw new FirebaseError(
      `Target endpoint "${functionName}" is a GCF Gen 1 function. Lifecycle hooks are only supported for GCF Gen 2 functions.`,
    );
  }
  return targetEndpoint;
}
