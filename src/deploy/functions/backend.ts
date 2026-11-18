import * as gcf from "../../gcp/cloudfunctions";
import * as gcfV2 from "../../gcp/cloudfunctionsv2";
import * as run from "../../gcp/runv2";
import * as utils from "../../utils";
import { Runtime } from "./runtimes/supported";
import { FirebaseError } from "../../error";
import { Context } from "./args";
import { assertExhaustive, flattenArray } from "../../functional";
import { logger } from "../../logger";
import * as experiments from "../../experiments";
import * as crypto from "crypto";

/** Retry settings for a ScheduleSpec. */
export interface ScheduleRetryConfig {
  retryCount?: number | null;
  maxRetrySeconds?: number | null;
  minBackoffSeconds?: number | null;
  maxBackoffSeconds?: number | null;
  maxDoublings?: number | null;
}

export interface ScheduleTrigger {
  // Note: schedule is missing in the existingBackend because we
  // don't actually spend the API call looking up the schedule;
  // we just infer identifiers from function labels. OTOH, schedule cannot
  // be null, because there is no default to set it to.
  schedule?: string;
  timeZone?: string | null;
  retryConfig?: ScheduleRetryConfig | null;
}

/** Something that has a ScheduleTrigger */
export interface ScheduleTriggered {
  scheduleTrigger: ScheduleTrigger;
}

/** API agnostic version of a Cloud Function's HTTPs trigger. */
export interface HttpsTrigger {
  invoker?: string[] | null;
}

/** Something that has an HTTPS trigger */
export interface HttpsTriggered {
  httpsTrigger: HttpsTrigger;
}

/** API agnostic version of a Firebase SQL Connect HTTPS trigger. */
export interface DataConnectGraphqlTrigger {
  invoker?: string[] | null;
  schemaFilePath?: string;
}

/** Something that has a SQL Connect HTTPS trigger */
export interface DataConnectGraphqlTriggered {
  dataConnectGraphqlTrigger: DataConnectGraphqlTrigger;
}

/** API agnostic version of a Firebase callable function. */
export type CallableTrigger = {
  genkitAction?: string;
};

/** Something that has a callable trigger */
export interface CallableTriggered {
  callableTrigger: CallableTrigger;
}

type EventFilterKey = "resource" | "topic" | "bucket" | "alerttype" | "appid" | string;

/** API agnostic version of a Cloud Function's event trigger. */
export interface EventTrigger {
  /**
   * Primary filter for events. Must be specified for all triggers.
   * Event sources introduced during the GCFv1 alpha will have a
   * eventType that looks like providers/firebase.database/eventTypes/ref.create
   * Event sources from GCF beta+ have event types that look like
   * google.firebase.database.ref.create.
   * Event sources from EventArc are versioned and have names that
   * look like google.cloud.pubsub.topic.v1.messagePublished
   */
  eventType: string;

  /**
   * Additional exact-match filters for narrowing down which events to receive.
   *
   * While not required by the GCF API, this is always provided in
   * the Cloud Console, and we are likely to always require it as well.
   * V1 functions will always (and only) have the "resource" filter.
   * V2 will have arbitrary filters and some EventArc filters will be
   * top-level keys in the GCF API (e.g. "pubsubTopic").
   */
  eventFilters?: Record<EventFilterKey, string>;

  /**
   * Additional path-pattern filters for narrowing down which events to receive.
   */
  eventFilterPathPatterns?: Record<string, string>;

  /** Should failures in a function execution cause an event to be retried. */
  retry: boolean;

  /**
   * The region of a trigger, which may not be the same region as the function.
   * Cross-regional triggers are not permitted, i.e. triggers that are in a
   * single-region location that is different from the function's region.
   * When omitted, the region defaults to the function's region.
   */
  region?: string;

  /**
   * Which service account EventArc should use to emit a function.
   * This field is ignored for v1 and defaults to the
   */
  serviceAccount?: string | null;

  /**
   * The name of the channel where the function receive events.
   * Must be provided to receive custom events.
   */
  channel?: string;
}

/** Something that has an EventTrigger */
export interface EventTriggered {
  eventTrigger: EventTrigger;
}

export interface TaskQueueRateLimits {
  maxConcurrentDispatches?: number | null;
  maxDispatchesPerSecond?: number | null;
}

export interface TaskQueueRetryConfig {
  maxAttempts?: number | null;
  maxRetrySeconds?: number | null;
  maxBackoffSeconds?: number | null;
  maxDoublings?: number | null;
  minBackoffSeconds?: number | null;
}

export interface TaskQueueTrigger {
  rateLimits?: TaskQueueRateLimits | null;
  retryConfig?: TaskQueueRetryConfig | null;
  invoker?: string[] | null;
}

export interface TaskQueueTriggered {
  taskQueueTrigger: TaskQueueTrigger;
}

export interface BlockingTrigger {
  eventType: string;
  options?: Record<string, unknown>;
}

export interface BlockingTriggered {
  blockingTrigger: BlockingTrigger;
}

/** A user-friendly string for the kind of trigger of an endpoint. */
export function endpointTriggerType(endpoint: Endpoint): string {
  if (isScheduleTriggered(endpoint)) {
    return "scheduled";
  } else if (isHttpsTriggered(endpoint)) {
    return "https";
  } else if (isDataConnectGraphqlTriggered(endpoint)) {
    return "dataConnectGraphql";
  } else if (isCallableTriggered(endpoint)) {
    return "callable";
  } else if (isEventTriggered(endpoint)) {
    return endpoint.eventTrigger.eventType;
  } else if (isTaskQueueTriggered(endpoint)) {
    return "taskQueue";
  } else if (isBlockingTriggered(endpoint)) {
    return endpoint.blockingTrigger.eventType;
  }
  assertExhaustive(endpoint);
}

// TODO(inlined): Enum types should be singularly named
export type VpcEgressSettings = "PRIVATE_RANGES_ONLY" | "ALL_TRAFFIC";
export const AllVpcEgressSettings: VpcEgressSettings[] = ["PRIVATE_RANGES_ONLY", "ALL_TRAFFIC"];
export type IngressSettings = "ALLOW_ALL" | "ALLOW_INTERNAL_ONLY" | "ALLOW_INTERNAL_AND_GCLB";
export const AllIngressSettings: IngressSettings[] = [
  "ALLOW_ALL",
  "ALLOW_INTERNAL_ONLY",
  "ALLOW_INTERNAL_AND_GCLB",
];
export type MemoryOptions = 128 | 256 | 512 | 1024 | 2048 | 4096 | 8192 | 16384 | 32768;
const allMemoryOptions: MemoryOptions[] = [128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768];

/**
 * Is a given number a valid MemoryOption?
 */
export function isValidMemoryOption(mem: unknown): mem is MemoryOptions {
  return allMemoryOptions.includes(mem as MemoryOptions);
}

export function isValidEgressSetting(egress: unknown): egress is VpcEgressSettings {
  return egress === "PRIVATE_RANGES_ONLY" || egress === "ALL_TRAFFIC";
}

/** Returns a human-readable name with MB or GB suffix for a MemoryOption (MB). */
export function memoryOptionDisplayName(option: MemoryOptions): string {
  return {
    128: "128MB",
    256: "256MB",
    512: "512MB",
    1024: "1GB",
    2048: "2GB",
    4096: "4GB",
    8192: "8GB",
    16384: "16GB",
    32768: "32GB",
  }[option];
}

/**
 * Returns the gen 1 mapping of CPU for RAM. Used whenever a customer sets cpu to "gcf_gen1".
 * Note that these values must be the right number of decimal places and include
 * rounding errors (e.g. 0.1666 instead of 0.1667) so that we match GCF's
 * behavior and don't unnecessarily create a new Run revision because our target
 * CPU doesn't exactly match their CPU.
 */
export function memoryToGen1Cpu(memory: MemoryOptions): number {
  return {
    128: 0.0833, // ~1/12
    256: 0.1666, // ~1/6
    512: 0.3333, // ~1/3
    1024: 0.5833, // ~5/7
    2048: 1,
    4096: 2,
    8192: 2,
    16384: 4,
    32768: 8,
  }[memory];
}

/**
 * The amount of CPU we allocate in V2.
 * Where these don't match with memoryToGen1Cpu we must manually configure these
 * at the run service.
 */
export function memoryToGen2Cpu(memory: MemoryOptions): number {
  return {
    128: 1,
    256: 1,
    512: 1,
    1024: 1,
    2048: 1,
    4096: 2,
    8192: 2,
    16384: 4,
    32768: 8,
  }[memory];
}

export const DEFAULT_CONCURRENCY = 80;
export const DEFAULT_MEMORY: MemoryOptions = 256;
export const DEFAULT_TIMEOUT_SECONDS = 60;
export const MIN_CPU_FOR_CONCURRENCY = 1;
export const SCHEDULED_FUNCTION_LABEL = Object.freeze({ deployment: "firebase-schedule" });

/**
 * IDs used to identify a regional resource.
 * This type exists so we can have lightweight references from a Pub/Sub topic
 * or Cloud Scheduler job to a function it invokes. Methods that operate on
 * a function name should take a TargetIds instead of a FunctionSpec
 * (e.g. functionName or functionLabel)
 *
 * It's possible that this type will need to become more complex when we support
 * a Cloud Run revision. We'll cross that bridge when we get to it.
 */
export interface TargetIds {
  id: string;
  region: string;
  project: string;
}

/**
 * Represents a Secret or Secret Version resource.
 * Based on https://cloud.google.com/functions/docs/reference/rest/v1/projects.locations.functions#secretenvvar
 */
export interface SecretEnvVar {
  key: string; // The environment variable this secret is accessible at
  secret: string; // The id of the SecretVersion - ie for projects/myproject/secrets/mysecret, this is 'mysecret'
  projectId: string; // The project containing the Secret

  // Internal use only. Version pinning is currently only supported for .env-bound secrets.
  allowVersionPinning?: boolean;
  version?: string;
}

/**
 * Returns full resource name of a secret version.
 */
export function secretVersionName(s: SecretEnvVar): string {
  return `projects/${s.projectId}/secrets/${s.secret}/versions/${s.version ?? "latest"}`;
}

export interface ServiceConfiguration {
  concurrency?: number | null;
  labels?: Record<string, string> | null;
  environmentVariables?: Record<string, string> | null;
  secretEnvironmentVariables?: SecretEnvVar[] | null;
  availableMemoryMb?: MemoryOptions | null;
  cpu?: number | "gcf_gen1" | null;
  timeoutSeconds?: number | null;
  maxInstances?: number | null;
  minInstances?: number | null;
  vpc?: {
    connector?: string;
    egressSettings?: VpcEgressSettings | null;
    networkInterfaces?: Array<{
      network?: string;
      subnetwork?: string;
      tags?: string[];
    }> | null;
  } | null;
  ingressSettings?: IngressSettings | null;
  serviceAccount?: string | null;
}

export const AllFunctionsPlatforms = ["gcfv1", "gcfv2", "run"] as const;
export type FunctionsPlatform = (typeof AllFunctionsPlatforms)[number];

export type Triggered =
  | HttpsTriggered
  | DataConnectGraphqlTriggered
  | CallableTriggered
  | EventTriggered
  | ScheduleTriggered
  | TaskQueueTriggered
  | BlockingTriggered;

/** Whether something has an HttpsTrigger */
export function isHttpsTriggered(triggered: Triggered): triggered is HttpsTriggered {
  return {}.hasOwnProperty.call(triggered, "httpsTrigger");
}

/** Whether something has a DataConnectGraphqlTrigger */
export function isDataConnectGraphqlTriggered(
  triggered: Triggered,
): triggered is DataConnectGraphqlTriggered {
  return {}.hasOwnProperty.call(triggered, "dataConnectGraphqlTrigger");
}

/** Whether something has a CallableTrigger */
export function isCallableTriggered(triggered: Triggered): triggered is CallableTriggered {
  return {}.hasOwnProperty.call(triggered, "callableTrigger");
}

/** Whether something has an EventTrigger */
export function isEventTriggered(triggered: Triggered): triggered is EventTriggered {
  return {}.hasOwnProperty.call(triggered, "eventTrigger");
}

/** Whether something has a ScheduleTrigger */
export function isScheduleTriggered(triggered: Triggered): triggered is ScheduleTriggered {
  return {}.hasOwnProperty.call(triggered, "scheduleTrigger");
}

/** Whether something has a TaskQueueTrigger */
export function isTaskQueueTriggered(triggered: Triggered): triggered is TaskQueueTriggered {
  return {}.hasOwnProperty.call(triggered, "taskQueueTrigger");
}

/** Whether something has a BlockingTrigger */
export function isBlockingTriggered(triggered: Triggered): triggered is BlockingTriggered {
  return {}.hasOwnProperty.call(triggered, "blockingTrigger");
}

export type EndpointState = "ACTIVE" | "FAILED" | "DEPLOYING" | "DELETING" | "UNKONWN";

/**
 * An endpoint that serves traffic to a stack of services.
 * For now, this is always a Cloud Function. Future iterations may use complex
 * type unions to enforce that _either_ the Stack is all Functions or the
 * stack is all Services.
 */
export type Endpoint = TargetIds &
  ServiceConfiguration &
  Triggered & {
    entryPoint: string;
    platform: FunctionsPlatform;
    runtime?: Runtime;

    // Output only
    // "Codebase" is not part of the container contract. Instead, it's value is provided by firebase.json or derived
    // from function labels.
    codebase?: string;
    // URI is available on GCFv1 for HTTPS triggers and on GCFv2 always
    uri?: string;
    // sourceUploadUrl is available on GCFv1 only
    sourceUploadUrl?: string;
    // source is available on GCFv2 only
    source?: gcfV2.Source;
    // TODO(colerogers): yank this field and set securityLevel to SECURE_ALWAYS
    // in functionFromEndpoint during a breaking change release.
    // This is a temporary fix to address https://github.com/firebase/firebase-tools/issues/4171
    // GCFv1 can be http or https and GCFv2 is always https
    securityLevel?: gcf.SecurityLevel;

    // "Hash" is a value derived from function labels that is used to check if there are any changes
    // between the serverside and local copies of the function.
    hash?: string;

    // Marked as true if a user specifically called this function or codebase with the --only flag.
    targetedByOnly?: boolean;

    // Output only. For v2 functions, this is the run service ID.
    // This may eventually be different than id because GCF is going to start
    // doing name translations
    runServiceId?: string;

    // State of the endpoint.
    state?: EndpointState;

    // Fields for Cloud Run platform (for no-build path)
    baseImageUri?: string;
    command?: string[];
    args?: string[];
  };

export interface RequiredAPI {
  reason?: string;
  api: string;
}

export type LifecycleEvent = "afterFirstDeploy" | "afterRedeploy";

export type LifecycleHook =
  | {
      task: {
        function: string;
        body?: Record<string, unknown>;
      };
    }
  | {
      call: {
        function: string;
        params?: Record<string, unknown>;
      };
    }
  | {
      http: {
        function: string;
        method?: string;
        headers?: Record<string, string>;
        body?: unknown;
      };
    };

/** An API agnostic definition of an entire deployment a customer has or wants. */
export interface Backend {
  /**
   * requiredAPIs will be enabled when a Backend is deployed.
   */
  requiredAPIs: RequiredAPI[];
  environmentVariables: EnvironmentVariables;
  // region -> id -> Endpoint
  endpoints: Record<string, Record<string, Endpoint>>;
  requiredRoles?: string[];
  lifecycleHooks?: Partial<Record<LifecycleEvent, LifecycleHook>>;
}

/**

 * A helper utility to create an empty backend.
 * Tests that verify the behavior of one possible resource in a Backend can use
 * this method to avoid compiler errors when new fields are added to Backend.
 */
export function empty(): Backend {
  return {
    requiredAPIs: [],
    endpoints: {},
    environmentVariables: {},
  };
}

/**
 * A helper utility to create a backend from a list of endpoints.
 * Useful in unit tests.
 */
export function of(...endpoints: Endpoint[]): Backend {
  const bkend = { ...empty() };
  for (const endpoint of endpoints) {
    bkend.endpoints[endpoint.region] = bkend.endpoints[endpoint.region] || {};
    if (bkend.endpoints[endpoint.region][endpoint.id]) {
      throw new Error("Trying to create a backend with the same endpoint twice");
    }
    bkend.endpoints[endpoint.region][endpoint.id] = endpoint;
  }
  return bkend;
}

/**
 * A helper utility to merge backends.
 */
export function merge(...backends: Backend[]): Backend {
  // Merge all endpoints
  const merged = of(...flattenArray(backends.map((b) => allEndpoints(b))));

  // Merge all APIs
  const apiToReasons: Record<string, Set<string>> = {};
  const requiredRoles = new Set<string>();
  for (const b of backends) {
    for (const { api, reason } of b.requiredAPIs) {
      const reasons = apiToReasons[api] || new Set();
      if (reason) {
        reasons.add(reason);
      }
      apiToReasons[api] = reasons;
    }
    // Merge all environment variables.
    merged.environmentVariables = { ...merged.environmentVariables, ...b.environmentVariables };

    // Merge requiredRoles
    if (b.requiredRoles) {
      for (const role of b.requiredRoles) {
        requiredRoles.add(role);
      }
    }
    if (b.lifecycleHooks) {
      merged.lifecycleHooks = { ...(merged.lifecycleHooks || {}), ...b.lifecycleHooks };
    }
  }
  for (const [api, reasons] of Object.entries(apiToReasons)) {
    merged.requiredAPIs.push({ api, reason: Array.from(reasons).join(" ") });
  }
  if (requiredRoles.size > 0) {
    merged.requiredRoles = Array.from(requiredRoles);
  }
  return merged;
}

/**
 * Deprecated fields for Runtime Config.
 * RuntimeConfig will not be available in production for GCFv2 functions.
 * Future refactors of this code should move this type deeper into the codebase.
 */
export type RuntimeConfigValues = Record<string, unknown>;

/**
 * Environment variables to be applied to backend instances.
 * Applies to both GCFv1 and GCFv2 backends.
 */
export type EnvironmentVariables = Record<string, string>;

/**
 * Gets the formal resource name for a Cloud Function.
 */
export function functionName(cloudFunction: TargetIds): string {
  return `projects/${cloudFunction.project}/locations/${cloudFunction.region}/functions/${cloudFunction.id}`;
}

/**
 * The naming pattern used to create a Pub/Sub Topic or Scheduler Job ID for a given scheduled function.
 * This pattern is hard-coded and assumed throughout tooling, both in the Firebase Console and in the CLI.
 * For e.g., we automatically assume a schedule and topic with this name exists when we list functions and
 * see a label that it has an attached schedule. This saves us from making extra API calls.
 * DANGER: We use the pattern defined here to deploy and delete schedules,
 * and to display scheduled functions in the Firebase console
 * If you change this pattern, Firebase console will stop displaying schedule descriptions
 * and schedules created under the old pattern will no longer be cleaned up correctly
 */
export function scheduleIdForFunction(cloudFunction: TargetIds): string {
  return `firebase-schedule-${cloudFunction.id}-${cloudFunction.region}`;
}

/** Returns a region-qualified Eventarc trigger ID within the 63-character API limit. */
export function eventarcTriggerIdForFunction(cloudFunction: TargetIds): string {
  const normalizedId = cloudFunction.id.toLowerCase().replace(/_/g, "-");
  const fullId = `firebase-${normalizedId}-${cloudFunction.region}`;
  if (fullId.length <= 63) {
    return fullId;
  }
  const hash = crypto.createHash("sha256").update(fullId).digest("hex").slice(0, 8);
  return `${fullId.slice(0, 54).replace(/-+$/, "")}-${hash}`;
}

/**
 * A caching accessor of the existing backend.
 * The method explicitly loads Cloud Functions from their API but implicitly deduces
 * functions' schedules and topics based on function labels. Functions that are not
 * deployed with the Firebase CLI are included so that we can support customers moving
 * a function that was managed with GCloud to managed by Firebase as an update operation.
 * To determine whether a function was already managed by firebase-tools use
 * deploymentTool.isFirebaseManaged(function.labels)
 * @param context A context object, passed from the Command library and used for caching.
 * @param forceRefresh If true, ignores and overwrites the cache. These cases should eventually go away.
 * @return The backend
 */
export function existingBackend(context: Context, forceRefresh?: boolean): Promise<Backend> {
  if (!context.existingBackendPromise || forceRefresh) {
    context.existingBackendPromise = loadExistingBackend(context);
  }
  return context.existingBackendPromise;
}

async function loadExistingBackend(ctx: Context): Promise<Backend> {
  // Note: is it worth deducing the APIs that must have been enabled for this backend to work?
  // it could reduce redundant API calls for enabling the APIs.
  const existingBackend = {
    ...empty(),
  };
  const unreachableRegions = {
    gcfV1: [] as string[],
    gcfV2: [] as string[],
    run: [] as string[],
  };
  const gcfV1Results = await gcf.listAllFunctions(ctx.projectId);
  for (const apiFunction of gcfV1Results.functions) {
    const endpoint = gcf.endpointFromFunction(apiFunction);
    existingBackend.endpoints[endpoint.region] = existingBackend.endpoints[endpoint.region] || {};
    existingBackend.endpoints[endpoint.region][endpoint.id] = endpoint;
  }
  unreachableRegions.gcfV1 = gcfV1Results.unreachable;

  const addEndpoint = (endpoint: Endpoint): void => {
    existingBackend.endpoints[endpoint.region] = existingBackend.endpoints[endpoint.region] || {};
    existingBackend.endpoints[endpoint.region][endpoint.id] = endpoint;
  };

  if (experiments.isEnabled("functionsrunapionly")) {
    await loadCloudRunServices(ctx, existingBackend, unreachableRegions, false);
  } else {
    const gcfV2Results = await gcfV2.listAllFunctions(ctx.projectId);
    for (const apiFunction of gcfV2Results.functions) {
      addEndpoint(gcfV2.endpointFromFunction(apiFunction));
    }
    unreachableRegions.gcfV2 = gcfV2Results.unreachable;

    if (experiments.isEnabled("dartfunctions")) {
      await loadCloudRunServices(ctx, existingBackend, unreachableRegions, true);
    }
  }

  ctx.existingBackend = existingBackend;
  ctx.unreachableRegions = unreachableRegions;
  return ctx.existingBackend;
}

/**
 * Loads Cloud Run services into the existing backend.
 * @param ctx Context from the Command library, used for caching.
 * @param existingBackend The existing backend to load Cloud Run services into.
 * @param unreachableRegions Object to track unreachable regions.
 * @param unreachableRegions.run Array of unreachable regions.
 * @param onlyMissing If true, only loads missing Cloud Run services.
 */
async function loadCloudRunServices(
  ctx: Context,
  existingBackend: Backend,
  unreachableRegions: { run: string[] },
  onlyMissing: boolean,
): Promise<void> {
  try {
    const runServiceIdsByRegion: Record<string, Set<string>> = {};
    for (const [region, endpoints] of Object.entries(existingBackend.endpoints)) {
      const ids = Object.values(endpoints)
        .map((e) => e.runServiceId)
        .filter((id): id is string => !!id);
      runServiceIdsByRegion[region] = new Set(ids);
    }

    const runServices = await run.listServices(ctx.projectId);
    for (const service of runServices) {
      const endpoint = run.endpointFromService(service);

      // We check both ID and runServiceId because:
      // 1. GCF v1 functions don't have runServiceId, so we must match by ID (prevents overwrites).
      // 2. GCF v2 functions (like kits) might have different IDs depending on the API source
      //    (prefixed vs unprefixed), so we must match by their underlying Cloud Run service ID (prevents duplicates).
      const hasMatchingId = !!existingBackend.endpoints[endpoint.region]?.[endpoint.id];
      const hasMatchingServiceId = !!(
        endpoint.runServiceId && runServiceIdsByRegion[endpoint.region]?.has(endpoint.runServiceId)
      );
      const alreadyLoaded = hasMatchingId || hasMatchingServiceId;

      if (!onlyMissing || !alreadyLoaded) {
        existingBackend.endpoints[endpoint.region] =
          existingBackend.endpoints[endpoint.region] || {};
        existingBackend.endpoints[endpoint.region][endpoint.id] = endpoint;
      }
    }
  } catch (err: any) {
    logger.debug(`Error loading Cloud Run services: ${err.message}`);
    unreachableRegions.run = ["unknown"];
  }
}

/**
 * Returns every region that was unreachable when the existing backend was last loaded.
 * @param context A context object from the Command library, after existingBackend has run.
 */
export function unreachableRegions(context: Context): string[] {
  return [
    ...(context.unreachableRegions?.gcfV1 || []),
    ...(context.unreachableRegions?.gcfV2 || []),
    ...(context.unreachableRegions?.run || []),
  ];
}

/**
 * Throws if any region was unreachable when the existing backend was loaded. For callers that
 * act on the absence of a function, such as destroying secret versions nothing appears to use,
 * where a missing region must not read as "not in use".
 * @param context A context object from the Command library, after existingBackend has run.
 */
export function assertAllRegionsReachable(context: Context): void {
  const unreachable = unreachableRegions(context);
  if (unreachable.length) {
    throw new FirebaseError(
      "The following Cloud Functions regions are currently unreachable:\n\t" +
        unreachable.join("\n\t") +
        "\nFunctions in those regions could not be checked. Please try again in a few minutes.",
    );
  }
}

/**
 * A helper function that guards against unavailable regions affecting a backend deployment.
 * If the desired backend uses a region that is unavailable, a FirebaseError is thrown.
 * If a region is unavailable but the desired backend does not use it, a warning is logged
 * that the standard cleanup process won't happen in that region.
 * @param context A context object from the Command library. Used for caching.
 * @param want The desired backend. Can be backend.empty() to only warn about unavailability.
 */
export async function checkAvailability(context: Context, want: Backend): Promise<void> {
  await existingBackend(context);
  const gcfV1Regions = new Set();
  const gcfV2Regions = new Set();
  let hasRunEndpoints = false;
  for (const ep of allEndpoints(want)) {
    if (ep.platform === "gcfv1") {
      gcfV1Regions.add(ep.region);
    } else if (ep.platform === "run") {
      hasRunEndpoints = true;
    } else {
      gcfV2Regions.add(ep.region);
    }
  }

  const neededUnreachableV1 = context.unreachableRegions?.gcfV1.filter((region) =>
    gcfV1Regions.has(region),
  );
  const neededUnreachableV2 = context.unreachableRegions?.gcfV2.filter((region) =>
    gcfV2Regions.has(region),
  );
  if (neededUnreachableV1?.length) {
    throw new FirebaseError(
      "The following Cloud Functions regions are currently unreachable:\n\t" +
        neededUnreachableV1.join("\n\t") +
        "\nThis deployment contains functions in those regions. Please try again in a few minutes, or exclude these regions from your deployment.",
    );
  }

  if (neededUnreachableV2?.length) {
    throw new FirebaseError(
      "The following Cloud Functions V2 regions are currently unreachable:\n\t" +
        neededUnreachableV2.join("\n\t") +
        "\nThis deployment contains functions in those regions. Please try again in a few minutes, or exclude these regions from your deployment.",
    );
  }

  if (hasRunEndpoints && context.unreachableRegions?.run.length) {
    throw new FirebaseError(
      "Cloud Run services could not be listed for this project. " +
        "Existing Dart functions cannot be reconciled safely. Ensure the Cloud Run API is enabled and that you have permission to list services, then try again.",
    );
  }

  if (context.unreachableRegions?.gcfV1.length) {
    utils.logLabeledWarning(
      "functions",
      "The following Cloud Functions regions are currently unreachable:\n" +
        context.unreachableRegions.gcfV1.join("\n") +
        "\nCloud Functions in these regions won't be deleted.",
    );
  }

  if (context.unreachableRegions?.gcfV2.length) {
    utils.logLabeledWarning(
      "functions",
      "The following Cloud Functions V2 regions are currently unreachable:\n" +
        context.unreachableRegions.gcfV2.join("\n") +
        "\nCloud Functions in these regions won't be deleted.",
    );
  }

  if (context.unreachableRegions?.run.length) {
    utils.logLabeledWarning(
      "functions",
      "The following Cloud Run regions are currently unreachable:\n" +
        context.unreachableRegions.run.join("\n") +
        "\nCloud Run services in these regions won't be deleted.",
    );
  }
}

/**
 * Returns true if both endpoints have a runtime and the runtimes differ. The endpoint hash
 * covers the source, env vars and secrets but not the runtime, which can be changed in
 * firebase.json alone, so a matching hash does not mean the runtime is unchanged.
 */
export function runtimeChanged(want: Endpoint, have: Endpoint): boolean {
  return want.runtime !== undefined && have.runtime !== undefined && want.runtime !== have.runtime;
}

/**
 * Returns true if the deployed endpoint is ACTIVE and matches the wanted one, so the deploy
 * can skip it. Endpoints match when their hashes are equal and, if compareRuntime is set, their
 * runtimes are equal too. Set compareRuntime only when firebase.json sets the runtime: without
 * it, some runtimes (such as Python) default to the latest version, and a CLI release that
 * moves that default must not redeploy unchanged functions.
 */
export function isUnchanged(want: Endpoint, have: Endpoint, compareRuntime: boolean): boolean {
  return (
    have.state === "ACTIVE" &&
    have.hash !== undefined &&
    have.hash !== "" &&
    have.hash === want.hash &&
    !(compareRuntime && runtimeChanged(want, have))
  );
}

/** A helper utility for flattening all endpoints in a backend since typing is a bit wonky. */
export function allEndpoints(backend: Backend): Endpoint[] {
  return Object.values(backend.endpoints).reduce((accum, perRegion) => {
    return [...accum, ...Object.values(perRegion)];
  }, [] as Endpoint[]);
}

/** A helper utility for checking whether an endpoint matches a predicate. */
export function someEndpoint(
  backend: Backend,
  predicate: (endpoint: Endpoint) => boolean,
): boolean {
  for (const endpoints of Object.values(backend.endpoints)) {
    if (Object.values<Endpoint>(endpoints).some(predicate)) {
      return true;
    }
  }
  return false;
}

/** A helper utility for finding an endpoint that matches the predicate. */
export function findEndpoint(
  backend: Backend,
  predicate: (endpoint: Endpoint) => boolean,
): Endpoint | undefined {
  for (const endpoints of Object.values(backend.endpoints)) {
    const endpoint = Object.values<Endpoint>(endpoints).find(predicate);
    if (endpoint) return endpoint;
  }
}

/** A helper utility function that returns a subset of the backend that includes only matching endpoints */
export function matchingBackend(
  backend: Backend,
  predicate: (endpoint: Endpoint) => boolean,
): Backend {
  const filtered: Backend = {
    ...backend,
    endpoints: {},
  };
  for (const endpoint of allEndpoints(backend)) {
    if (!predicate(endpoint)) {
      continue;
    }
    filtered.endpoints[endpoint.region] = filtered.endpoints[endpoint.region] || {};
    filtered.endpoints[endpoint.region][endpoint.id] = endpoint;
  }
  return filtered;
}

/** A curried function used for filters, returns a matcher for functions in a backend. */
export const hasEndpoint =
  (backend: Backend) =>
  (endpoint: Endpoint): boolean => {
    return (
      !!backend.endpoints[endpoint.region] && !!backend.endpoints[endpoint.region][endpoint.id]
    );
  };

/** A curried function that is the opposite of hasEndpoint */
export const missingEndpoint =
  (backend: Backend) =>
  (endpoint: Endpoint): boolean => {
    return !hasEndpoint(backend)(endpoint);
  };

/**
 * A standard method for sorting endpoints for display.
 * Future versions might consider sorting region by pricing tier before
 * alphabetically
 */
export function compareFunctions(
  left: TargetIds & { platform: FunctionsPlatform },
  right: TargetIds & { platform: FunctionsPlatform },
): number {
  if (left.platform !== right.platform) {
    return right.platform < left.platform ? -1 : 1;
  }
  if (left.region < right.region) {
    return -1;
  }
  if (left.region > right.region) {
    return 1;
  }
  if (left.id < right.id) {
    return -1;
  }
  if (left.id > right.id) {
    return 1;
  }
  return 0;
}

/**
 * Returns the deterministic Cloud Run URI for a given HTTPS function and project number if available based on the DNS segment length.
 * If the function name is too long to have a deterministic URI, this method returns the non-deterministic URI from the backend instead.
 * See https://docs.cloud.google.com/run/docs/triggering/https-request#deterministic for more details.
 */
export function maybeDeterministicCloudRunUri(httpsFunc: Endpoint, projectNumber: string): string {
  const serviceName = httpsFunc.id.toLowerCase().replaceAll("_", "-");
  const dnsSegment = `${serviceName}-${projectNumber}`;
  // TODO: Add deploy-time validation to prevent service names that would exceed this.
  if (dnsSegment.length > 63) {
    logger.info(
      `Function name ${httpsFunc.id} is too long to have a deterministic Cloud Run URI. Printing the non-deterministic URI instead.`,
    );
    return httpsFunc.uri!;
  }
  return `https://${serviceName}-${projectNumber}.${httpsFunc.region}.run.app`;
}
