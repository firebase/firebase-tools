import * as backend from "./backend";
import * as proto from "../../gcp/proto";
import * as params from "./params";
import { logger } from "../../logger";
import { FirebaseError } from "../../error";
import { assertExhaustive, mapObject, nullsafeVisitor } from "../../functional";
import { FirebaseConfig } from "./args";
import { Runtime } from "./runtimes/supported";
import { ExprParseError } from "./cel";
import { defineSecret } from "firebase-functions/params";
import * as projects from "../../management/projects";
import { addKitPrefix } from "../../functions/projectConfig";

export const REGION_TBD = "REGION_TBD";
export const SECRET_REF_PREFIX = "FIREBASE_SECRET_REF_";
// prettier-ignore
const GCP_PROJECT_ID_OR_NUM_PATTERN = "((?:\\d+)|(?:[a-z][-a-z0-9]{4,28}[a-z0-9]))";
export const GCP_SECRET_ID_PATTERN = "([a-zA-Z0-9-_]+)";
export const SECRET_REF_SHORT_RE = new RegExp(
  "^" + // start of string
    GCP_SECRET_ID_PATTERN + // capture secret ID
    "(?:[:#@]" + // capture an optional label beginning with :, or capture #/@ to warn the user
    "([a-z0-9-_]+)" + // allow letters, numbers, hyphen, underscore in version label.
    ")?$", // end of optional version group end of string
);
export const SECRET_REF_LONG_RE = new RegExp(
  "^" + // start of string
    "projects/" + // projects/
    GCP_PROJECT_ID_OR_NUM_PATTERN + // capture project ID or number
    "/secrets/" + // /secrets/
    GCP_SECRET_ID_PATTERN + // capture secret ID
    "(?:(?:/versions/|:|#|@)" + // optionally: a group starting with ":", "/versions/", or a mistake (#/@) to warn for
    "([a-z0-9-_]+)" + // allow letters, numbers, hyphen, underscore in version label.
    ")?$", // end of optional version group, end of string
);

export type LifecycleHook = backend.LifecycleHook;

/* The union of a customer-controlled deployment and potentially deploy-time defined parameters */
export interface Build {
  requiredAPIs: RequiredApi[];
  endpoints: Record<string, Endpoint>;
  params: params.Param[];
  runtime?: Runtime;
  extensions?: Record<string, DynamicExtension>;
  requiredRoles?: string[];
  lifecycleHooks?: Record<string, LifecycleHook>;
}

/**
 *  A utility function that returns an empty Build.
 */
export function empty(): Build {
  return {
    requiredAPIs: [],
    endpoints: {},
    params: [],
  };
}

/**
 * A utility function that creates a Build containing a map of IDs to Endpoints
 */
export function of(endpoints: Record<string, Endpoint>): Build {
  const build = empty();
  build.endpoints = endpoints;
  return build;
}

export interface RequiredApi {
  // The API that should be enabled. For Google APIs, this should be a googleapis.com subdomain
  // (e.g. vision.googleapis.com)
  api: string;

  // A reason why this codebase requires this API.
  // Will be considered required for all Extensions codebases. Considered optional for Functions
  // codebases.
  reason?: string;
}

// Defining a StringParam with { param: "FOO" } declares that "{{ params.FOO }}" is a valid
// Expression<string> elsewhere.
// Expression<number> is always an int. Float Params, list params, and secret params cannot be used in
// expressions.
// `Expression<Foo> == Expression<Foo>` is an Expression<boolean>
// `Expression<boolean> ? Expression<T> : Expression<T>` is an Expression<T>
export type Expression<T extends string | number | boolean | string[]> = string; // eslint-disable-line
export type Field<T extends string | number | boolean> = T | Expression<T> | null;
export type ListField = Expression<string[]> | (string | Expression<string>)[] | null;

// A service account must either:
// 1. Be a project-relative email that ends with "@" (e.g. database-users@)
// 2. Be a well-known shorthand (e..g "public" and "private")
type ServiceAccount = string;

// Trigger definition for arbitrary HTTPS endpoints
export interface HttpsTrigger {
  // Which service account should be able to trigger this function. No value means "make public
  // on create and don't do anything on update." For more, see go/cf3-http-access-control
  invoker?: Array<ServiceAccount | Expression<string>> | null;
}

export interface DataConnectGraphqlTrigger {
  // Which service account should be able to trigger this function in addition to the Firebase SQL Connect P4SA.
  // No value means that only the Firebase SQL Connect P4SA can trigger this function.
  // For more context, see go/cf3-http-access-control
  invoker?: Array<ServiceAccount | Expression<string>> | null;
  // The file path relative to the Firebase project directory where the GraphQL schema is stored.
  schemaFilePath?: string;
}

// Trigger definitions for RPCs servers using the HTTP protocol defined at
// https://firebase.google.com/docs/functions/callable-reference
interface CallableTrigger {
  genkitAction?: string;
}

// Trigger definitions for endpoints that should be called as a delegate for other operations.
// For example, before user login.
export interface BlockingTrigger {
  eventType: string;
  options?: Record<string, unknown>;
}

// Trigger definitions for endpoints that listen to CloudEvents emitted by other systems (or legacy
// Google events for GCF gen 1)
export interface EventTrigger {
  eventType: string;
  eventFilters?: Record<string, string | Expression<string>>;
  eventFilterPathPatterns?: Record<string, string | Expression<string>>;

  // whether failed function executions should retry the event execution.
  // Retries are indefinite, so developers should be sure to add some end condition (e.g. event
  // age)
  retry: Field<boolean>;

  // Region of the EventArc trigger. Must be the same region or multi-region as the event
  // trigger or be us-central1. All first party triggers (all triggers as of Jan 2022) need not
  // specify this field because tooling determines the correct value automatically.
  // N.B. This is an Expression<string> not Field<string> because it cannot be reset
  // by setting to null
  region?: string | Expression<string>;

  // The service account that EventArc should use to invoke this function. Setting this field
  // requires the EventArc P4SA to be granted the "ActAs" permission to this service account and
  // will cause the "invoker" role to be granted to this service account on the endpoint
  // (Function or Route)
  serviceAccount?: ServiceAccount | Expression<string> | null;

  // The name of the channel where the function receives events.
  // Must be provided to receive CF3v2 custom events.
  channel?: string;
}

export interface TaskQueueRateLimits {
  maxConcurrentDispatches?: Field<number>;
  maxDispatchesPerSecond?: Field<number>;
}

export interface TaskQueueRetryConfig {
  maxAttempts?: Field<number>;
  maxRetrySeconds?: Field<number>;
  minBackoffSeconds?: Field<number>;
  maxBackoffSeconds?: Field<number>;
  maxDoublings?: Field<number>;
}

export interface TaskQueueTrigger {
  rateLimits?: TaskQueueRateLimits | null;
  retryConfig?: TaskQueueRetryConfig | null;

  // empty array means private
  invoker?: Array<ServiceAccount | Expression<ServiceAccount>> | null;
}

export interface ScheduleRetryConfig {
  retryCount?: Field<number>;
  maxRetrySeconds?: Field<number>;
  minBackoffSeconds?: Field<number>;
  maxBackoffSeconds?: Field<number>;
  maxDoublings?: Field<number>;
}

export interface ScheduleTrigger {
  schedule: string | Expression<string>;
  timeZone?: Field<string>;
  retryConfig?: ScheduleRetryConfig | null;
}

export type HttpsTriggered = { httpsTrigger: HttpsTrigger };
export type DataConnectGraphqlTriggered = { dataConnectGraphqlTrigger: DataConnectGraphqlTrigger };
export type CallableTriggered = { callableTrigger: CallableTrigger };
export type BlockingTriggered = { blockingTrigger: BlockingTrigger };
export type EventTriggered = { eventTrigger: EventTrigger };
export type ScheduleTriggered = { scheduleTrigger: ScheduleTrigger };
export type TaskQueueTriggered = { taskQueueTrigger: TaskQueueTrigger };
export type Triggered =
  | HttpsTriggered
  | DataConnectGraphqlTriggered
  | CallableTriggered
  | BlockingTriggered
  | EventTriggered
  | ScheduleTriggered
  | TaskQueueTriggered;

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

export interface VpcSettings {
  connector?: string | Expression<string> | null;
  egressSettings?: "PRIVATE_RANGES_ONLY" | "ALL_TRAFFIC" | Expression<string> | null;
  networkInterfaces?: Array<{
    network?: string | Expression<string> | null;
    subnetwork?: string | Expression<string> | null;
    tags?: Array<string | Expression<string>> | null;
  }> | null;
}

export interface SecretEnvVar {
  key: string; // The environment variable this secret is accessible at
  secret: string; // The id of the SecretVersion - ie for projects/myproject/secrets/mysecret, this is 'mysecret'
  projectId: string; // The project containing the Secret
  allowVersionPinning?: boolean;
  version?: string;
}

export type MemoryOption = 128 | 256 | 512 | 1024 | 2048 | 4096 | 8192 | 16384 | 32768;
const allMemoryOptions: MemoryOption[] = [128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768];

export type FunctionsPlatform = backend.FunctionsPlatform;
export const AllFunctionsPlatforms: FunctionsPlatform[] = ["gcfv1", "gcfv2", "run"];
export type VpcEgressSetting = backend.VpcEgressSettings;
export const AllVpcEgressSettings: VpcEgressSetting[] = ["PRIVATE_RANGES_ONLY", "ALL_TRAFFIC"];
export type IngressSetting = backend.IngressSettings;
export const AllIngressSettings: IngressSetting[] = [
  "ALLOW_ALL",
  "ALLOW_INTERNAL_ONLY",
  "ALLOW_INTERNAL_AND_GCLB",
];

export type Endpoint = Triggered & {
  // Defaults to false. If true, the function will be ignored during the deploy process.
  omit?: Field<boolean>;

  // Defaults to "gcfv2".
  platform?: "gcfv1" | "gcfv2" | "run";

  // Necessary for the GCF API to determine what code to load with the Functions Framework.
  entryPoint: string;

  // The services account that this function should run as.
  // defaults to the GAE service account when a function is first created as a GCF gen 1 function.
  // Defaults to the compute service account when a function is first created as a GCF gen 2 function.
  serviceAccount?: ServiceAccount | Expression<string> | null;

  // Defaults to REGION_TBD. The deployment region is resolved dynamically at deploy-time
  // based on event trigger sources or matching existing functions, falling back to "us-central1".
  region?: ListField;

  // The Cloud project associated with this endpoint.
  project: string;

  // The runtime being deployed to this endpoint. Currently targeting "nodejs16."
  runtime: Runtime;

  // Firebase default of 80. Cloud default of 1
  concurrency?: Field<number>;

  // Default of 256
  availableMemoryMb?: Field<number>;

  // Default of 1 for GCF 2nd gen;
  cpu?: Field<number>;

  // Default of 60
  timeoutSeconds?: Field<number>;

  // Default of 1000
  maxInstances?: Field<number>;

  // Default of 0
  minInstances?: Field<number>;

  vpc?: VpcSettings | null;
  ingressSettings?: "ALLOW_ALL" | "ALLOW_INTERNAL_ONLY" | "ALLOW_INTERNAL_AND_GCLB" | null;

  environmentVariables?: Record<string, string | Expression<string>> | null;
  secretEnvironmentVariables?: SecretEnvVar[] | null;
  labels?: Record<string, string | Expression<string>> | null;

  // Fields for Cloud Run platform (for no-build path)
  baseImageUri?: string;
  command?: string[];
  args?: string[];
};

type SecretParam = ReturnType<typeof defineSecret>;
export type DynamicExtension = {
  params: Record<string, string | SecretParam>;
  ref?: string;
  localPath?: string;
  events: string[];
  labels?: Record<string, string>;
};

export interface ResolveBackendOpts {
  build: Build;
  firebaseConfig: FirebaseConfig;
  userEnvs: Record<string, string>;
  codebase: string;
  nonInteractive?: boolean;
  isEmulator?: boolean;
  resolveRegions?: (build: Build, paramValues: Record<string, params.ParamValue>) => Promise<void>;
  // Only resolve secret params that are bound to an endpoint being deployed.
  secretParamFilter?: (param: params.SecretParam) => boolean;
}

/**
 * Resolves user-defined parameters inside a Build and generates a Backend.
 * Callers are responsible for persisting resolved env vars.
 */
export async function resolveBackend(opts: ResolveBackendOpts): Promise<{
  backend: backend.Backend;
  envs: Record<string, params.ParamValue>;
  secretRefs: Record<string, string>;
}> {
  const { secretParamFilter } = opts;
  const paramsToResolve = secretParamFilter
    ? opts.build.params.filter(
        (param) => !params.isSecretParam(param) || secretParamFilter(param),
      )
    : opts.build.params;

  const { paramValues: paramValues, secretRefs: secretRefs } = await params.resolveParams({
    params: paramsToResolve,
    firebaseConfig: opts.firebaseConfig,
    userEnvs: envWithTypes(opts.build.params, opts.userEnvs),
    codebase: opts.codebase,
    nonInteractive: opts.nonInteractive,
    isEmulator: opts.isEmulator,
  });

  if (opts.resolveRegions) {
    await opts.resolveRegions(opts.build, paramValues);
  }

  return { backend: toBackend(opts.build, paramValues), envs: paramValues, secretRefs: secretRefs };
}

/**
 * Exported for testing
 */
export function envWithTypes(
  definedParams: params.Param[],
  rawEnvs: Record<string, string>,
): Record<string, params.ParamValue> {
  const out: Record<string, params.ParamValue> = {};
  for (const envName of Object.keys(rawEnvs)) {
    const value = rawEnvs[envName];
    let providedType = {
      string: true,
      boolean: true,
      number: true,
      list: true,
    };
    for (const param of definedParams) {
      if (param.name === envName) {
        if (param.type === "string") {
          providedType = {
            string: true,
            boolean: false,
            number: false,
            list: false,
          };
        } else if (param.type === "int") {
          providedType = {
            string: false,
            boolean: false,
            number: true,
            list: false,
          };
        } else if (param.type === "boolean") {
          providedType = {
            string: false,
            boolean: true,
            number: false,
            list: false,
          };
        } else if (param.type === "list") {
          providedType = {
            string: false,
            boolean: false,
            number: false,
            list: true,
          };
        } else if (param.type === "secret") {
          // NOTE(danielylee): Secret values are not supposed to be
          // provided in the env files. However, users may do it anyway.
          // Secret values will be provided as strings in those cases.
          providedType = {
            string: true,
            boolean: false,
            number: false,
            list: false,
          };
        }
      }
    }
    out[envName] = new params.ParamValue(value, false, providedType);
  }
  return out;
}

// Utility class to make it more fluent to use proto.convertIfPresent
// The class usese const lambdas so it doesn't loose the this context when
// passing Resolver.resolveFoo as a proto.convertIfPresent arg.
// The class also recognizes that if the input is not null the output cannot be
// null.
class Resolver {
  constructor(private readonly paramValues: Record<string, params.ParamValue>) {}

  // NB: The (Extract<T, null> | number) says "If T can be null, the return value"
  // can be null. If we know input is not null, the return type is known to not
  // be null.
  readonly resolveInt = <T extends Field<number>>(i: T): Extract<T, null> | number => {
    if (i === null) {
      return i as Extract<T, null>;
    }
    return params.resolveInt(i, this.paramValues);
  };

  readonly resolveBoolean = <T extends Field<boolean>>(i: T): Extract<T, null> | boolean => {
    if (i === null) {
      return i as Extract<T, null>;
    }
    return params.resolveBoolean(i, this.paramValues);
  };

  readonly resolveString = <T extends Field<string>>(i: T): Extract<T, null> | string => {
    if (i === null) {
      return i as Extract<T, null>;
    }
    return params.resolveString(i, this.paramValues);
  };

  resolveStrings<Key extends string>(
    dest: { [K in Key]?: string | null },
    src: { [K in Key]?: Field<string> },
    ...keys: Key[]
  ): void {
    for (const key of keys) {
      const orig = src[key];
      if (typeof orig === "undefined") {
        continue;
      }
      dest[key] = orig === null ? null : params.resolveString(orig, this.paramValues);
    }
  }

  resolveInts<Key extends string>(
    dest: { [K in Key]?: number | null },
    src: { [K in Key]?: Field<number> },
    ...keys: Key[]
  ): void {
    for (const key of keys) {
      const orig = src[key];
      if (typeof orig === "undefined") {
        continue;
      }
      dest[key] = orig === null ? null : params.resolveInt(orig, this.paramValues);
    }
  }
}

/** Converts a build specification into a Backend representation, with all Params resolved and interpolated */
export function toBackend(
  build: Build,
  paramValues: Record<string, params.ParamValue>,
): backend.Backend {
  const r = new Resolver(paramValues);
  const bkEndpoints: Array<backend.Endpoint> = [];
  for (const endpointId of Object.keys(build.endpoints)) {
    const bdEndpoint = build.endpoints[endpointId];
    if (r.resolveBoolean(bdEndpoint.omit || false)) {
      continue;
    }

    let regions: string[] = [];
    if (!bdEndpoint.region) {
      regions = [REGION_TBD];
    } else if (Array.isArray(bdEndpoint.region)) {
      regions = params.resolveList(bdEndpoint.region, paramValues);
    } else {
      // N.B. setting region via GlobalOptions only accepts a String param.
      // Therefore if we raise an exception by attempting to resolve a
      // List param, we try resolving a String param instead.
      try {
        regions = params.resolveList(bdEndpoint.region, paramValues);
      } catch (err: any) {
        if (err instanceof ExprParseError) {
          regions = [params.resolveString(bdEndpoint.region, paramValues)];
        } else {
          throw err;
        }
      }
    }
    for (const region of regions) {
      const trigger = discoverTrigger(bdEndpoint, region, r);

      if (typeof bdEndpoint.platform === "undefined") {
        throw new FirebaseError("platform can't be undefined");
      }
      const bkEndpoint: backend.Endpoint = {
        id: endpointId,
        project: bdEndpoint.project,
        region: region,
        entryPoint: bdEndpoint.entryPoint,
        platform: bdEndpoint.platform,
        runtime: bdEndpoint.runtime,
        ...trigger,
      };
      proto.copyIfPresent(
        bkEndpoint,
        bdEndpoint,
        "environmentVariables",
        "labels",
        "secretEnvironmentVariables",
        "baseImageUri",
        "command",
        "args",
      );
      r.resolveStrings(bkEndpoint, bdEndpoint, "serviceAccount");

      proto.convertIfPresent(bkEndpoint, bdEndpoint, "ingressSettings", (from) => {
        if (from !== null && !backend.AllIngressSettings.includes(from)) {
          throw new FirebaseError(`Cannot set ingress settings to invalid value ${from}`);
        }
        return from;
      });
      proto.convertIfPresent(bkEndpoint, bdEndpoint, "availableMemoryMb", (from) => {
        const mem = r.resolveInt(from);
        if (mem !== null && !backend.isValidMemoryOption(mem)) {
          throw new FirebaseError(
            `Function memory (${mem}) must resolve to a supported value, if present: ${JSON.stringify(
              allMemoryOptions,
            )}`,
          );
        }
        return (mem as backend.MemoryOptions) || null;
      });

      r.resolveStrings(bkEndpoint, bdEndpoint, "serviceAccount");
      r.resolveInts(
        bkEndpoint,
        bdEndpoint,
        "timeoutSeconds",
        "maxInstances",
        "minInstances",
        "concurrency",
      );
      proto.convertIfPresent(
        bkEndpoint,
        bdEndpoint,
        "cpu",
        nullsafeVisitor((cpu) => (cpu === "gcf_gen1" ? cpu : r.resolveInt(cpu))),
      );
      if (bdEndpoint.vpc) {
        bkEndpoint.vpc = {};
        if (typeof bdEndpoint.vpc.connector !== "undefined" && bdEndpoint.vpc.connector !== null) {
          const connector = params.resolveString(bdEndpoint.vpc.connector, paramValues);
          bkEndpoint.vpc.connector =
            connector.includes("/") || connector === ""
              ? connector
              : `projects/${bdEndpoint.project}/locations/${region}/connectors/${connector}`;
        }
        if (bdEndpoint.vpc.egressSettings) {
          const egress = params.resolveString(bdEndpoint.vpc.egressSettings, paramValues);
          if (!backend.AllVpcEgressSettings.includes(egress as backend.VpcEgressSettings)) {
            throw new FirebaseError(`Value "${egress}" is an invalid egress setting.`);
          }
          bkEndpoint.vpc.egressSettings = egress as backend.VpcEgressSettings;
        }
        if (bdEndpoint.vpc.networkInterfaces) {
          bkEndpoint.vpc.networkInterfaces = bdEndpoint.vpc.networkInterfaces.map((ni) => {
            const resolved: { network?: string; subnetwork?: string; tags?: string[] } = {};
            if (ni.network) resolved.network = params.resolveString(ni.network, paramValues);
            if (ni.subnetwork)
              resolved.subnetwork = params.resolveString(ni.subnetwork, paramValues);
            if (ni.tags) {
              resolved.tags = ni.tags.map((tag) => params.resolveString(tag, paramValues));
            }
            return resolved;
          });
        }
      } else if (bdEndpoint.vpc === null) {
        bkEndpoint.vpc = null;
      }
      bkEndpoints.push(bkEndpoint);
    }
  }

  const bkend = backend.of(...bkEndpoints);
  bkend.requiredAPIs = build.requiredAPIs;
  if (build.requiredRoles) {
    bkend.requiredRoles = build.requiredRoles;
  }
  if (build.lifecycleHooks) {
    bkend.lifecycleHooks = build.lifecycleHooks;
  }
  return bkend;
}

function discoverTrigger(endpoint: Endpoint, region: string, r: Resolver): backend.Triggered {
  if (isHttpsTriggered(endpoint)) {
    const httpsTrigger: backend.HttpsTrigger = {};
    if (endpoint.httpsTrigger.invoker === null) {
      httpsTrigger.invoker = null;
    } else if (typeof endpoint.httpsTrigger.invoker !== "undefined") {
      httpsTrigger.invoker = endpoint.httpsTrigger.invoker.map(r.resolveString);
    }
    return { httpsTrigger };
  } else if (isDataConnectGraphqlTriggered(endpoint)) {
    const dataConnectGraphqlTrigger: backend.DataConnectGraphqlTrigger = {};
    if (endpoint.dataConnectGraphqlTrigger.invoker === null) {
      dataConnectGraphqlTrigger.invoker = null;
    } else if (typeof endpoint.dataConnectGraphqlTrigger.invoker !== "undefined") {
      dataConnectGraphqlTrigger.invoker = endpoint.dataConnectGraphqlTrigger.invoker.map(
        r.resolveString,
      );
    }
    proto.copyIfPresent(
      dataConnectGraphqlTrigger,
      endpoint.dataConnectGraphqlTrigger,
      "schemaFilePath",
    );
    return { dataConnectGraphqlTrigger };
  } else if (isCallableTriggered(endpoint)) {
    const trigger: CallableTriggered = { callableTrigger: {} };
    proto.copyIfPresent(trigger.callableTrigger, endpoint.callableTrigger, "genkitAction");
    return trigger;
  } else if (isBlockingTriggered(endpoint)) {
    return { blockingTrigger: endpoint.blockingTrigger };
  } else if (isEventTriggered(endpoint)) {
    const eventTrigger: backend.EventTrigger = {
      eventType: endpoint.eventTrigger.eventType,
      retry: r.resolveBoolean(endpoint.eventTrigger.retry) || false,
    };
    if (endpoint.eventTrigger.eventFilters) {
      eventTrigger.eventFilters = mapObject(endpoint.eventTrigger.eventFilters, r.resolveString);
    }
    if (endpoint.eventTrigger.eventFilterPathPatterns) {
      eventTrigger.eventFilterPathPatterns = mapObject(
        endpoint.eventTrigger.eventFilterPathPatterns,
        r.resolveString,
      );
    }
    r.resolveStrings(eventTrigger, endpoint.eventTrigger, "serviceAccount", "region", "channel");
    return { eventTrigger };
  } else if (isScheduleTriggered(endpoint)) {
    const bkSchedule: backend.ScheduleTrigger = {
      schedule: r.resolveString(endpoint.scheduleTrigger.schedule),
    };
    if (endpoint.scheduleTrigger.timeZone !== undefined) {
      bkSchedule.timeZone = r.resolveString(endpoint.scheduleTrigger.timeZone);
    }
    if (endpoint.scheduleTrigger.retryConfig) {
      const bkRetry: backend.ScheduleRetryConfig = {};
      r.resolveInts(
        bkRetry,
        endpoint.scheduleTrigger.retryConfig,
        "maxBackoffSeconds",
        "minBackoffSeconds",
        "maxRetrySeconds",
        "retryCount",
        "maxDoublings",
      );
      bkSchedule.retryConfig = bkRetry;
    } else if (endpoint.scheduleTrigger.retryConfig === null) {
      bkSchedule.retryConfig = null;
    }
    return { scheduleTrigger: bkSchedule };
  } else if ("taskQueueTrigger" in endpoint) {
    const taskQueueTrigger: backend.TaskQueueTrigger = {};
    if (endpoint.taskQueueTrigger.rateLimits) {
      taskQueueTrigger.rateLimits = {};
      r.resolveInts(
        taskQueueTrigger.rateLimits,
        endpoint.taskQueueTrigger.rateLimits,
        "maxConcurrentDispatches",
        "maxDispatchesPerSecond",
      );
    } else if (endpoint.taskQueueTrigger.rateLimits === null) {
      taskQueueTrigger.rateLimits = null;
    }
    if (endpoint.taskQueueTrigger.retryConfig) {
      taskQueueTrigger.retryConfig = {};
      r.resolveInts(
        taskQueueTrigger.retryConfig,
        endpoint.taskQueueTrigger.retryConfig,
        "maxAttempts",
        "maxBackoffSeconds",
        "minBackoffSeconds",
        "maxRetrySeconds",
        "maxDoublings",
      );
    } else if (endpoint.taskQueueTrigger.retryConfig === null) {
      taskQueueTrigger.retryConfig = null;
    }
    if (endpoint.taskQueueTrigger.invoker) {
      taskQueueTrigger.invoker = endpoint.taskQueueTrigger.invoker.map(r.resolveString);
    } else if (endpoint.taskQueueTrigger.invoker === null) {
      taskQueueTrigger.invoker = null;
    }
    return { taskQueueTrigger };
  }
  assertExhaustive(endpoint);
}

/**
 * Prefixes the resource IDs of any secret params in a build with the provided
 * instance id of the kits instance being deployed. This ensures that secrets
 * associated with different instances of the same kit don't collide unless
 * explicitly configured to via .env file.
 *
 * These will be overwritten if the secret is defined in .envs, since
 * applyEnvSecretBindings will get run later in deploy prepare.
 */
export function applyKitSecretRefPrefix(build: Build, instanceId: string): void {
  const kitPrefix = addKitPrefix(instanceId);
  for (const secretParam of build.params.filter((p): p is params.SecretParam =>
    params.isSecretParam(p),
  )) {
    secretParam.resourceId = `${kitPrefix}-${secretParam.name}`;
  }

  for (const endpoint of Object.values(build.endpoints)) {
    for (const envVar of endpoint.secretEnvironmentVariables ?? []) {
      envVar.secret = `${kitPrefix}-${envVar.secret}`;
    }
  }
}

/**
 * Prefixes all endpoint IDs in a build with a given prefix.
 * This ensures that functions from different codebases or kits instances
 * don't conflict when deployed to the same project.
 */
export function applyEndpointPrefix(build: Build, prefix: string): void {
  if (!prefix) {
    return;
  }
  const newEndpoints: Record<string, Endpoint> = {};
  for (const [id, endpoint] of Object.entries(build.endpoints)) {
    const newId = `${prefix}-${id}`;

    // Enforce function id constraints early for clearer errors.
    if (newId.length > 63) {
      throw new FirebaseError(
        `Function id '${newId}' exceeds 63 characters after applying prefix '${prefix}'. Please shorten the prefix or function name.`,
      );
    }
    const fnIdRegex = /^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/;
    if (!fnIdRegex.test(newId)) {
      throw new FirebaseError(
        `Function id '${newId}' is invalid after applying prefix '${prefix}'. Function names must start with a letter and can contain letters, numbers, underscores, and hyphens, with a maximum length of 63 characters.`,
      );
    }

    newEndpoints[newId] = endpoint;
  }
  build.endpoints = newEndpoints;

  if (build.lifecycleHooks) {
    for (const hook of Object.values(build.lifecycleHooks)) {
      if ("task" in hook) {
        if (hook.task?.function) {
          hook.task.function = `${prefix}-${hook.task.function}`;
        }
      } else if ("call" in hook) {
        if (hook.call?.function) {
          hook.call.function = `${prefix}-${hook.call.function}`;
        }
      } else if ("http" in hook) {
        if (hook.http?.function) {
          hook.http.function = `${prefix}-${hook.http.function}`;
        }
      } else {
        assertExhaustive(hook);
      }
    }
  }
}

export interface ParsedSecretRef {
  projectId?: string;
  secretId: string;
  version?: string;
}

/**
 * Merges parsed secret references from .env files into declared SecretParams.
 *
 * For each binding, if a SecretParam with the matching name exists (matched case-insensitively),
 * overrides its resourceId, version, and sets inLocalEnvironment to true so that downstream
 * parameter resolution and prompting flows check the backing Secret in Secret Manager instead
 * of prompting for a new value.
 * @param params Array of declared parameters to update.
 * @param envSecrets Map of environment variable names to their parsed secret references.
 */
export function applyEnvSecretBindingsToParams(
  params: params.Param[],
  envSecrets: Record<string, ParsedSecretRef>,
): void {
  for (const key of Object.keys(envSecrets)) {
    const { secretId, version } = envSecrets[key];
    for (const param of params) {
      if (param.type === "secret" && param.name.toUpperCase() === key.toUpperCase()) {
        param.resourceId = secretId;
        param.version = version;
        param.inLocalEnvironment = true;
      }
    }
  }
}

/**
 * Applies overrides from the .env file binding Secrets to a different Cloud Secret Manager resource.
 * Secrets references are of the form csm://secretName/version, referencing a Secret in the same project as the Endpoint.
 * /version can be omitted and will cause the secret to resolve to whatever the latest version was at time of deploy.
 *
 * For each binding imported from the .env file,
 * 1) Check if a conflicting SecretParam with the same name exists. If so, override the param so that the prompting flow will look in the right place when deciding whether or not to create a new Secret.
 * 2) Upsert the binding directly into the Build's SecretEnvVars, which will cause it to be actually available in process.ENV
 */
export async function applyEnvSecretBindingsToBuild(
  build: Build,
  envSecrets: Record<string, ParsedSecretRef>,
): Promise<void> {
  if (envSecrets.empty) {
    return;
  }
  logger.debug(
    `Attempting to merge .env secret bindings ${JSON.stringify(envSecrets)} into declared secrets...)}`,
  );
  for (const endpointName of Object.keys(build.endpoints)) {
    logger.debug(
      `${endpointName} declared secrets: ${JSON.stringify(build.endpoints[endpointName].secretEnvironmentVariables)}`,
    );
  }

  applyEnvSecretBindingsToParams(build.params, envSecrets);

  const projectNumberToId = new Map<string, string>();
  for (const key of Object.keys(envSecrets)) {
    const secretRef = envSecrets[key];
    let { projectId } = secretRef;
    const { secretId, version } = secretRef;
    if (projectId && /^\d+$/.test(projectId)) {
      let resolvedId = projectNumberToId.get(projectId);
      if (!resolvedId) {
        const project = await projects.getProject(projectId);
        resolvedId = project.projectId;
        projectNumberToId.set(projectId, resolvedId);
      }
      projectId = resolvedId;
    }

    for (const endpointName of Object.keys(build.endpoints)) {
      const endpoint = build.endpoints[endpointName];
      if (projectId && projectId !== endpoint.project) {
        throw new FirebaseError(
          `Secret binding ${key} referenced unsupported cross-project secret in '${projectId}'`,
        );
      }
      let notFound = true;
      for (const envVar of endpoint.secretEnvironmentVariables ?? []) {
        if (envVar.key === key) {
          notFound = false;
          envVar.secret = secretId;
          if (typeof secretRef.version !== "undefined") {
            envVar.version = version;
            envVar.allowVersionPinning = true;
          }
          logger.debug(`Merged secret: ${JSON.stringify(envVar)}`);
        }
      }
      if (notFound) {
        logger.warn(
          `.env files contain a secret binding ${key} which has not been configured as a secret param via defineSecret().`,
        );
      }
    }
  }
}

/**
 * Parses any of the supported formats used to refer to a Secret in .env:
 * API_KEY=<secret-id>
 * API_KEY=<secret-id>:<version>
 * API_KEY=projects/<project-id>/secrets/<secret-id>
 * API_KEY=projects/<project-id>/secrets/<secret-id>:<version>
 * API_KEY=projects/<project-id>/secrets/<secret-id>/versions/<version>
 * @return An object populated with project id, secret id, and version, with a field undefined if not provided.
 */
export function parseSecretRef(ref: string): ParsedSecretRef {
  const shortMatch = SECRET_REF_SHORT_RE.exec(ref);
  if (shortMatch) {
    const output: ParsedSecretRef = {
      secretId: shortMatch[1],
    };
    if (shortMatch[2] !== undefined) {
      output.version = shortMatch[2];
      if (ref.includes("#") || ref.includes("@")) {
        throw new FirebaseError(
          `Malformed secret binding '${ref}'; secret versions are specified with ':'`,
        );
      }
    }
    return output;
  }
  const longMatch = SECRET_REF_LONG_RE.exec(ref);
  if (longMatch) {
    const output: ParsedSecretRef = {
      projectId: longMatch[1],
      secretId: longMatch[2],
    };
    if (longMatch[3] !== undefined) {
      output.version = longMatch[3];
      if (ref.includes("#") || ref.includes("@")) {
        throw new FirebaseError(
          `Malformed secret binding '${ref}'; secret versions are specified with ':'`,
        );
      }
    }
    return output;
  }
  throw new FirebaseError(`Unknown format for secret binding '${ref}'`);
}
