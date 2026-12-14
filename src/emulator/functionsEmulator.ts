import * as fs from "fs";
import * as path from "path";
import * as express from "express";
import * as clc from "colorette";
import * as http from "http";
import * as cors from "cors";
import * as semver from "semver";
import { URL } from "url";
import { EventEmitter } from "events";

import { Account } from "../types/auth";
import { logger } from "../logger";
import { trackEmulator } from "../track";
import { Constants } from "./constants";
import { IPV4_LOOPBACK, IPV4_UNSPECIFIED, IPV6_LOOPBACK, IPV6_UNSPECIFIED } from "./dns";
import {
  EmulatorInfo,
  EmulatorInstance,
  Emulators,
  FunctionsExecutionMode,
  ListenSpec,
} from "./types";
import * as chokidar from "chokidar";
import * as portfinder from "portfinder";

import * as spawn from "cross-spawn";
import { ChildProcess } from "child_process";
import {
  EmulatedTriggerDefinition,
  SignatureType,
  EventSchedule,
  EventTrigger,
  formatHost,
  FunctionsRuntimeFeatures,
  getFunctionService,
  getSignatureType,
  ParsedTriggerDefinition,
  emulatedFunctionsFromEndpoints,
  emulatedFunctionsByRegion,
  getSecretLocalPath,
  toBackendInfo,
  prepareEndpoints,
  BlockingTrigger,
  getTemporarySocketPath,
  getEventTenantId,
} from "./functionsEmulatorShared";
import { EmulatorRegistry } from "./registry";
import { EmulatorLogger, Verbosity } from "./emulatorLogger";
import { RuntimeWorker, RuntimeWorkerPool } from "./functionsRuntimeWorker";
import { PubsubEmulator } from "./pubsubEmulator";
import { FirebaseError, getErrMsg } from "../error";
import { WorkQueue, Work } from "./workQueue";
import {
  allSettled,
  connectableHostname,
  createDestroyer,
  debounce,
  IS_WINDOWS,
  randomInt,
} from "../utils";
import {
  AdminSdkConfig,
  constructDefaultAdminSdkConfig,
  getProjectAdminSdkConfigOrCached,
} from "./adminSdkConfig";
import { functionIdsAreValid } from "../deploy/functions/validate";
import { Extension, ExtensionSpec, ExtensionVersion } from "../extensions/types";
import { accessSecretVersion } from "../gcp/secretManager";
import * as backend from "../deploy/functions/backend";
import * as build from "../deploy/functions/build";
import * as runtimes from "../deploy/functions/runtimes";
import * as functionsEnv from "../functions/env";
import { AUTH_BLOCKING_EVENTS, BEFORE_CREATE_EVENT } from "../functions/events/v1";
import { BlockingFunctionsConfig } from "../gcp/identityPlatform";
import { resolveBackend } from "../deploy/functions/build";
import { getCredentialsEnvironment, setEnvVarsForEmulators } from "./env";
import { killProcessTree, runWithVirtualEnv } from "../functions/python";
import { runtimeIsLanguage, Runtime } from "../deploy/functions/runtimes/supported";
import { DART_ENTRY_POINT } from "../deploy/functions/runtimes/dart";
import { createIgnoreMatcher } from "../fsAsync";
import {
  isDartEndpoint,
  classifyNonProductionEndpoints,
  groupByTriggerLabel,
} from "../deploy/functions/runtimes/dart/triggerSupport";
import { ExtensionsEmulator } from "./extensionsEmulator";

const EVENT_INVOKE_GA4 = "functions_invoke"; // event name GA4 (alphanumertic)

/*
 * The Realtime Database emulator expects the `path` field in its trigger
 * definition to be relative to the database root. This regex is used to extract
 * that path from the `resource` member in the trigger definition used by the
 * functions emulator.
 *
 * Groups:
 *   1 - instance
 *   2 - path
 */
const DATABASE_PATH_PATTERN = new RegExp("^projects/[^/]+/instances/([^/]+)/refs(/.*)$");

/**
 * EmulatableBackend represents a group of functions to be emulated.
 * This can be a CF3 module, or an Extension.
 */
export interface EmulatableBackend {
  functionsDir: string;
  configDir?: string;
  env: Record<string, string>;
  secretEnv: backend.SecretEnvVar[];
  codebase: string;
  prefix?: string;
  predefinedTriggers?: ParsedTriggerDefinition[];
  runtime?: Runtime;
  bin?: string;
  extensionInstanceId?: string;
  extension?: Extension; // Only present for published extensions
  extensionVersion?: ExtensionVersion; // Only present for published extensions
  extensionSpec?: ExtensionSpec; // Only present for local extensions
  ignore?: string[];
}

/**
 * BackendInfo is an API type used by the Emulator UI containing info about an Extension or CF3 module.
 */
export interface BackendInfo {
  directory: string;
  env: Record<string, string>; // TODO: Consider exposing more information about where param values come from & if they are locally overwritten.
  functionTriggers: ParsedTriggerDefinition[];
  extensionInstanceId?: string;
  extension?: Extension; // Only present for published extensions
  extensionVersion?: ExtensionVersion; // Only present for published extensions
  extensionSpec?: ExtensionSpec; // Only present for local extensions
  labels?: Record<string, string>;
}

export interface FunctionsEmulatorArgs {
  projectId: string;
  projectDir: string;
  emulatableBackends: EmulatableBackend[];
  debugPort: number | boolean;
  account?: Account;
  port?: number;
  host?: string;
  verbosity?: "SILENT" | "QUIET" | "INFO" | "DEBUG";
  disabledRuntimeFeatures?: FunctionsRuntimeFeatures;
  remoteEmulators?: Record<string, EmulatorInfo>;
  adminSdkConfig?: AdminSdkConfig;
  projectAlias?: string;
  extensionsEmulator?: ExtensionsEmulator;
}

/**
 * IPC connection info of a Function Runtime.
 */
export class IPCConn {
  constructor(readonly socketPath: string) {}

  httpReqOpts(): http.RequestOptions {
    return {
      socketPath: this.socketPath,
    };
  }
}

/**
 * TCP/IP connection info of a Function Runtime.
 */
export class TCPConn {
  constructor(
    readonly host: string,
    readonly port: number,
  ) {}

  httpReqOpts(): http.RequestOptions {
    return {
      host: this.host,
      port: this.port,
    };
  }
}

function killPythonRuntime(childProcess: ChildProcess): void {
  // An exited child's pid may already belong to an unrelated process group.
  if (childProcess.pid && childProcess.exitCode === null && childProcess.signalCode === null) {
    killProcessTree(childProcess.pid);
  }
}

const livePythonRuntimes = new Set<ChildProcess>();

function killLivePythonRuntimes(): void {
  livePythonRuntimes.forEach(killPythonRuntime);
}

/**
 * Kills the runtime if the CLI exits without stopping it. Signals go through the
 * emulator's own coordinated shutdown, which drains in-flight requests first, so
 * this only covers an exit that skips it. One shared listener keeps any number of
 * runtimes under process's MaxListeners limit.
 */
export function killPythonRuntimeOnExit(childProcess: ChildProcess): void {
  if (!livePythonRuntimes.size) {
    process.on("exit", killLivePythonRuntimes);
  }
  livePythonRuntimes.add(childProcess);
  childProcess.once("exit", () => {
    livePythonRuntimes.delete(childProcess);
    if (!livePythonRuntimes.size) {
      process.removeListener("exit", killLivePythonRuntimes);
    }
  });
}

export interface FunctionsRuntimeInstance {
  process: ChildProcess;
  // An emitter which sends our EmulatorLog events from the runtime.
  events: EventEmitter;
  // A cwd of the process
  cwd: string;
  // Communication info for the runtime
  conn: IPCConn | TCPConn;
  // Stops the runtime. Defaults to process.kill() when unset.
  kill?: () => void;
}

interface RequestWithRawBody extends express.Request {
  rawBody: Buffer;
}

interface EmulatedTriggerRecord {
  backend: EmulatableBackend;
  def: EmulatedTriggerDefinition;
  enabled: boolean;
  ignored: boolean;

  url?: string;
}

export function createIgnoredFilter(functionsDir: string, ignore?: string[]): chokidar.Matcher[] {
  const ignored: chokidar.Matcher[] = [
    /(^|[/\\])\../, // Ignore hidden files/dirs (covers .dart_tool, .git, etc.)
    /.+\.log/, // Ignore log files
    /.+?[\\/]node_modules[\\/].+?/, // Ignore node_modules
    /.+?[\\/]venv[\\/].+?/, // Ignore venv
  ];
  if (ignore) {
    ignored.push(createIgnoreMatcher(functionsDir, ignore));
  }
  return ignored;
}

const LOOPBACK_AND_WILDCARD_HOSTS: readonly string[] = [
  "localhost",
  IPV4_LOOPBACK.address,
  IPV6_LOOPBACK.address,
  IPV4_UNSPECIFIED.address,
  IPV6_UNSPECIFIED.address,
];

function addOrigin(
  origins: Set<string>,
  options: { protocol: "http" | "https"; host: string; port?: number },
): void {
  const { protocol, host, port } = options;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const portSuffix = port !== undefined ? `:${port}` : "";
  try {
    origins.add(new URL(`${protocol}://${formattedHost}${portSuffix}`).origin);
  } catch {
    // Ignore malformed hostnames from environment configuration.
  }
}

/**
 * Returns the browser origins allowed to make cross-origin requests to
 * Emulator UI-only endpoints (such as GET /backends).
 */
export function getAllowedEmulatorUIOrigins(): string[] {
  const uiInfo = EmulatorRegistry.getInfo(Emulators.UI);
  if (!uiInfo) {
    return [];
  }

  const origins = new Set<string>();
  const specs: readonly ListenSpec[] = uiInfo.listen?.length
    ? uiInfo.listen
    : [
        {
          address: uiInfo.host,
          port: uiInfo.port,
          family: uiInfo.host.includes(":") ? "IPv6" : "IPv4",
        },
      ];

  for (const spec of specs) {
    const { address, port } = spec;
    if (LOOPBACK_AND_WILDCARD_HOSTS.includes(address)) {
      addOrigin(origins, { protocol: "http", host: "localhost", port });
      addOrigin(origins, { protocol: "http", host: IPV4_LOOPBACK.address, port });
      addOrigin(origins, { protocol: "http", host: IPV6_LOOPBACK.address, port });
    } else {
      addOrigin(origins, { protocol: "http", host: address, port });
    }

    if (process.env.WEB_HOST) {
      addOrigin(origins, { protocol: "https", host: `${port}-${process.env.WEB_HOST}` });
    }
    if (process.env.CODESPACE_NAME && process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN) {
      addOrigin(origins, {
        protocol: "https",
        host: `${process.env.CODESPACE_NAME}-${port}.${process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}`,
      });
    }
  }

  return Array.from(origins);
}

export class FunctionsEmulator implements EmulatorInstance {
  static getHttpFunctionUrl(
    projectId: string,
    name: string,
    region: string,
    info?: { host: string; port: number },
  ): string {
    let url: URL;
    if (info) {
      url = new URL("http://" + formatHost(info));
    } else {
      url = EmulatorRegistry.url(Emulators.FUNCTIONS);
    }
    url.pathname = `/${projectId}/${region}/${name}`;
    return url.toString();
  }

  private destroyServer?: () => Promise<void>;
  private triggers: Record<string, EmulatedTriggerRecord> = {};

  // Keep a "generation number" for triggers so that we can disable functions
  // and reload them with a new name.
  private triggerGeneration = 0;
  private workerPools: Record<string, RuntimeWorkerPool>;
  private workQueue: WorkQueue;
  private logger = EmulatorLogger.forEmulator(Emulators.FUNCTIONS);
  private multicastTriggers: { [s: string]: string[] } = {};

  private adminSdkConfig: AdminSdkConfig;

  private blockingFunctionsConfig: BlockingFunctionsConfig = {};

  private staticBackends: EmulatableBackend[] = [];
  private dynamicBackends: EmulatableBackend[] = [];
  private watchers: chokidar.FSWatcher[] = [];
  private watchCleanups: Array<() => Promise<void>> = [];

  debugMode = false;

  constructor(private args: FunctionsEmulatorArgs) {
    this.staticBackends = args.emulatableBackends;

    // TODO: Would prefer not to have static state but here we are!
    EmulatorLogger.setVerbosity(
      this.args.verbosity ? Verbosity[this.args.verbosity] : Verbosity["DEBUG"],
    );
    // When debugging is enabled, the "timeout" feature needs to be disabled so that
    // functions don't timeout while a breakpoint is active.
    if (this.args.debugPort) {
      // N.B. Technically this will create false positives where there is a Node
      // and a Python codebase, but there is no good place to check the runtime
      // because that may not be present until discovery (e.g. node codebases
      // return their runtime based on package.json if not specified in
      // firebase.json)
      const maybeNodeCodebases = this.staticBackends.filter(
        (b) => !b.runtime || b.runtime.startsWith("node"),
      );
      if (maybeNodeCodebases.length > 1 && typeof this.args.debugPort === "number") {
        throw new FirebaseError(
          "Cannot debug on a single port with multiple codebases. " +
            "Use --inspect-functions=true to assign dynamic ports to each codebase",
        );
      }
      this.args.disabledRuntimeFeatures = this.args.disabledRuntimeFeatures || {};
      this.args.disabledRuntimeFeatures.timeout = true;
      this.debugMode = true;
    }

    this.adminSdkConfig = { ...this.args.adminSdkConfig, projectId: this.args.projectId };

    const mode = this.debugMode ? FunctionsExecutionMode.SEQUENTIAL : FunctionsExecutionMode.AUTO;
    this.workerPools = {};
    for (const backend of this.staticBackends) {
      const pool = new RuntimeWorkerPool(mode);
      this.workerPools[backend.codebase] = pool;
    }
    this.workQueue = new WorkQueue(mode);
  }

  private async loadDynamicExtensionBackends(): Promise<void> {
    // New extensions defined in functions codebase create new backends
    if (this.args.extensionsEmulator) {
      const unfilteredBackends = this.args.extensionsEmulator.getDynamicExtensionBackends();
      this.dynamicBackends =
        this.args.extensionsEmulator.filterUnemulatedTriggers(unfilteredBackends);
      const mode = this.debugMode ? FunctionsExecutionMode.SEQUENTIAL : FunctionsExecutionMode.AUTO;
      const credentialEnv = await getCredentialsEnvironment(
        this.args.account,
        this.logger,
        "functions",
      );
      for (const backend of this.dynamicBackends) {
        backend.env = { ...credentialEnv, ...backend.env };
        if (this.workerPools[backend.codebase]) {
          // Make sure we don't have stale workers.
          if (this.debugMode) {
            this.workerPools[backend.codebase].exit();
          } else {
            this.workerPools[backend.codebase].refresh();
          }
        } else {
          const pool = new RuntimeWorkerPool(mode);
          this.workerPools[backend.codebase] = pool;
        }
        // They need to be force loaded because otherwise
        // changes in parameters that don't otherwise affect the
        // trigger might be missed.
        await this.loadTriggers(backend, /* force */ true);
      }
    }
  }

  createHubServer(): express.Application {
    // TODO(samstern): Should not need this here but some tests are directly calling this method
    // because FunctionsEmulator.start() used to not be test safe.
    // start() loops until stop() is called and catches errors from each job.
    void this.workQueue.start();

    const hub = express();

    const dataMiddleware: express.RequestHandler = (req, res, next) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on("end", () => {
        (req as RequestWithRawBody).rawBody = Buffer.concat(chunks);
        next();
      });
    };

    // The URL for the function that the other emulators (Firestore, etc) use.
    // TODO(abehaskins): Make the other emulators use the route below and remove this.
    const backgroundFunctionRoute = `/functions/projects/:project_id/triggers/:trigger_name(*)`;

    // The URL that the developer sees, this is the same URL that the legacy emulator used.
    const httpsFunctionRoute = `/${this.args.projectId}/:region/:trigger_name`;

    // The URL for events meant to trigger multiple functions
    const multicastFunctionRoute = `/functions/projects/:project_id/trigger_multicast`;

    // A trigger named "foo" needs to respond at "foo" as well as "foo/*" but not "fooBar".
    const httpsFunctionRoutes = [httpsFunctionRoute, `${httpsFunctionRoute}/*`];

    // The URL for the listBackends endpoint, which is used by the Emulator UI.
    const listBackendsRoute = `/backends`;

    const httpsHandler: express.RequestHandler = (req, res) => {
      const work: Work = () => {
        return this.handleHttpsTrigger(req, res);
      };
      work.type = `${req.path}-${new Date().toISOString()}`;
      this.workQueue.submit(work);
    };

    const multicastHandler: express.RequestHandler = (req: express.Request, res) => {
      const projectId = req.params.project_id;
      const rawBody = (req as RequestWithRawBody).rawBody;
      const event = JSON.parse(rawBody.toString());
      let triggerKey: string;
      if (req.headers["content-type"]?.includes("cloudevent")) {
        triggerKey = `${this.args.projectId}:${event.type}`;
      } else {
        triggerKey = `${this.args.projectId}:${event.eventType}`;
      }
      if (event.data?.bucket) {
        triggerKey += `:${event.data.bucket}`;
      }
      const triggers = this.multicastTriggers[triggerKey] || [];

      const { host, port } = this.getInfo();
      const eventTenantId = getEventTenantId(event);
      for (const triggerId of triggers) {
        const record = this.getTriggerRecordByKey(triggerId);

        // If the trigger has a tenant filter ({ tenantId: "..." }),
        // ensure the event matches the expected tenant.
        const filterTenantId = record?.def?.eventTrigger?.eventFilters?.tenantid;
        if (filterTenantId && filterTenantId !== eventTenantId) {
          continue;
        }
        const work: Work = () => {
          return new Promise<void>((resolve, reject) => {
            const trigReq = http.request({
              host: connectableHostname(host),
              port,
              method: req.method,
              path: `/functions/projects/${projectId}/triggers/${triggerId}`,
              headers: req.headers,
            });
            trigReq.on("error", reject);
            trigReq.write(rawBody);
            trigReq.end();
            resolve();
          });
        };
        work.type = `${triggerId}-${new Date().toISOString()}`;
        this.workQueue.submit(work);
      }
      res.json({ status: "multicast_acknowledged" });
    };

    const rejectDisallowedBackendsOrigin: express.RequestHandler = (req, res, next) => {
      const origin = req.headers.origin;
      if (origin && !getAllowedEmulatorUIOrigins().includes(origin)) {
        res.status(403).json({
          message: `/backends cannot be accessed by external callers.`,
        });
        return;
      }
      next();
    };

    const listBackendsCors = cors({
      origin: (origin, callback) => {
        // Non-browser callers omit Origin; allowed Origins already passed rejectDisallowedBackendsOrigin.
        callback(null, Boolean(origin));
      },
    });

    const listBackendsHandler: express.RequestHandler = (req, res) => {
      res.json({ backends: this.getBackendInfo() });
    };

    // The ordering here is important. The longer routes (background)
    // need to be registered first otherwise the HTTP functions consume
    // all events.
    hub.options(listBackendsRoute, rejectDisallowedBackendsOrigin, listBackendsCors);
    hub.get(
      listBackendsRoute,
      rejectDisallowedBackendsOrigin,
      listBackendsCors,
      listBackendsHandler,
    ); // This route needs CORS so the Emulator UI can call it.
    hub.post(backgroundFunctionRoute, dataMiddleware, httpsHandler);
    hub.post(multicastFunctionRoute, dataMiddleware, multicastHandler);
    hub.all(httpsFunctionRoutes, dataMiddleware, httpsHandler);
    hub.all("*", dataMiddleware, (req, res) => {
      logger.debug(`Functions emulator received unknown request at path ${req.path}`);
      res.sendStatus(404);
    });
    return hub;
  }

  async sendRequest(trigger: EmulatedTriggerDefinition, body?: any) {
    const record = this.getTriggerRecordByKey(this.getTriggerKey(trigger));
    const pool = this.workerPools[record.backend.codebase];
    if (!pool.readyForWork(trigger.id, record.backend.runtime)) {
      try {
        await this.startRuntime(record.backend, trigger);
      } catch (e: any) {
        this.logger.logLabeled("ERROR", `Failed to start runtime for ${trigger.id}: ${e}`);
        return;
      }
    }
    const worker = pool.getIdleWorker(trigger.id, record.backend.runtime)!;
    if (this.debugMode) {
      await worker.sendDebugMsg({
        functionTarget: trigger.entryPoint,
        functionSignature: getSignatureType(trigger),
      });
    }
    const reqBody = JSON.stringify(body);
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": `${reqBody.length}`,
    };

    // For Dart, include the function name in the path so the server can route
    // For other runtimes, use / as they use FUNCTION_TARGET env var
    const isDart = runtimeIsLanguage(record.backend.runtime, "dart");
    const path = isDart ? `/${trigger.entryPoint}` : `/`;

    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          ...worker.runtime.conn.httpReqOpts(),
          method: "POST",
          path: path,
          headers: headers,
        },
        resolve,
      );
      req.on("error", reject);
      req.write(reqBody);
      req.end();
    });
  }

  async start(): Promise<void> {
    const credentialEnv = await getCredentialsEnvironment(
      this.args.account,
      this.logger,
      "functions",
    );
    for (const e of this.staticBackends) {
      e.env = { ...credentialEnv, ...e.env };
    }

    if (Object.keys(this.adminSdkConfig || {}).length <= 1) {
      const adminSdkConfig = await getProjectAdminSdkConfigOrCached(this.args.projectId);
      if (adminSdkConfig) {
        this.adminSdkConfig = adminSdkConfig;
      } else {
        this.logger.logLabeled(
          "WARN",
          "functions",
          "Unable to fetch project Admin SDK configuration, Admin SDK behavior in Cloud Functions emulator may be incorrect.",
        );
        this.adminSdkConfig = constructDefaultAdminSdkConfig(this.args.projectId);
      }
    }

    const { host, port } = this.getInfo();
    // start() loops until stop() is called and catches errors from each job.
    void this.workQueue.start();
    const server = this.createHubServer().listen(port, host);
    this.destroyServer = createDestroyer(server);
    return Promise.resolve();
  }

  async connect(): Promise<void> {
    for (const backend of this.staticBackends) {
      this.logger.logLabeled(
        "BULLET",
        "functions",
        `Watching "${backend.functionsDir}" for Cloud Functions...`,
      );

      // First load triggers to discover the runtime type
      await this.loadTriggers(backend, /* force= */ true);

      const isDart = runtimeIsLanguage(backend.runtime, "dart");

      if (isDart) {
        // For Dart, build_runner watch handles source file watching and rebuilds
        // functions.yaml automatically. We use its onRebuild callback to reload
        // triggers, avoiding chokidar entirely (which would cause infinite loops
        // since loadTriggers runs build_runner build which rewrites functions.yaml).
        const runtimeDelegateContext: runtimes.DelegateContext = {
          projectId: this.args.projectId,
          projectDir: this.args.projectDir,
          sourceDir: backend.functionsDir,
          runtime: backend.runtime,
        };
        const delegate = await runtimes.getRuntimeDelegate(runtimeDelegateContext);
        this.logger.logLabeled(
          "BULLET",
          "functions",
          `Starting build_runner watch for Dart functions...`,
        );
        const debouncedLoadTriggers = debounce(() => {
          this.loadTriggers(backend).catch((err: unknown) =>
            this.logger.logLabeled(
              "WARN",
              "functions",
              `Failed to reload triggers: ${getErrMsg(err)}`,
            ),
          );
        }, 1000);
        const cleanup = await delegate.watch(() => {
          this.logger.log("DEBUG", "build_runner rebuilt, reloading triggers");
          debouncedLoadTriggers();
        });
        this.watchCleanups.push(cleanup);
        this.logger.logLabeled("SUCCESS", "functions", `build_runner initial build completed`);
      } else {
        const watcher = chokidar.watch(backend.functionsDir, {
          ignored: createIgnoredFilter(backend.functionsDir, backend.ignore),
          persistent: true,
        });

        this.watchers.push(watcher);

        const debouncedLoadTriggers = debounce(() => {
          this.loadTriggers(backend).catch((err: unknown) =>
            this.logger.logLabeled(
              "WARN",
              "functions",
              `Failed to reload triggers: ${getErrMsg(err)}`,
            ),
          );
        }, 1000);
        watcher.on("change", (filePath) => {
          this.logger.log("DEBUG", `File ${filePath} changed, reloading triggers`);
          debouncedLoadTriggers();
        });
      }
    }
    await this.performPostLoadOperations();
    return;
  }

  async stop(): Promise<void> {
    try {
      await this.workQueue.flush();
    } catch (e: any) {
      this.logger.logLabeled(
        "WARN",
        "functions",
        "Functions emulator work queue did not empty before stopping",
      );
    }

    this.workQueue.stop();
    for (const pool of Object.values(this.workerPools)) {
      pool.exit();
    }

    for (const watcher of this.watchers) {
      await watcher.close();
    }
    this.watchers = [];

    // Stop delegate watch processes (e.g., build_runner for Dart)
    for (const cleanup of this.watchCleanups) {
      await cleanup();
    }
    this.watchCleanups = [];

    if (this.destroyServer) {
      await this.destroyServer();
    }
  }

  async discoverTriggers(
    emulatableBackend: EmulatableBackend,
  ): Promise<EmulatedTriggerDefinition[]> {
    if (emulatableBackend.predefinedTriggers) {
      return emulatedFunctionsByRegion(
        emulatableBackend.predefinedTriggers,
        emulatableBackend.secretEnv,
      );
    } else {
      const runtimeConfig = this.getRuntimeConfig(emulatableBackend);
      const runtimeDelegateContext: runtimes.DelegateContext = {
        projectId: this.args.projectId,
        projectDir: this.args.projectDir,
        sourceDir: emulatableBackend.functionsDir,
        runtime: emulatableBackend.runtime,
      };
      const runtimeDelegate = await runtimes.getRuntimeDelegate(runtimeDelegateContext);
      logger.debug(`Validating ${runtimeDelegate.language} source`);
      await runtimeDelegate.validate();
      logger.debug(`Building ${runtimeDelegate.language} source`);
      await runtimeDelegate.build();

      // Retrieve information from the runtime delegate.
      emulatableBackend.runtime = runtimeDelegate.runtime;
      emulatableBackend.bin = runtimeDelegate.bin;

      const firebaseConfig = this.getFirebaseConfig();
      const environment = {
        ...this.getSystemEnvs(),
        ...this.getEmulatorEnvs(),
        FIREBASE_CONFIG: firebaseConfig,
        ...emulatableBackend.env,
      };
      const userEnvOpt: functionsEnv.UserEnvsOpts = {
        functionsSource: emulatableBackend.functionsDir,
        projectId: this.args.projectId,
        projectAlias: this.args.projectAlias,
        isEmulator: true,
        configDir: emulatableBackend.configDir,
        projectDir: this.args.projectDir,
      };
      const userEnvs = functionsEnv.loadUserEnvs(userEnvOpt);
      const discoveredBuild = await runtimeDelegate.discoverBuild(runtimeConfig, {
        ...userEnvs,
        ...environment,
      });
      if (discoveredBuild.extensions && this.args.extensionsEmulator) {
        await this.args.extensionsEmulator.addDynamicExtensions(
          emulatableBackend.codebase,
          discoveredBuild,
        );
        await this.loadDynamicExtensionBackends();
      }
      build.applyEndpointPrefix(discoveredBuild, emulatableBackend.prefix || "");
      if (emulatableBackend.env?.FIREBASE_KIT_INSTANCE_ID) {
        build.applyKitSecretRefPrefix(
          discoveredBuild,
          emulatableBackend.env.FIREBASE_KIT_INSTANCE_ID,
        );
      }
      const resolution = await resolveBackend({
        build: discoveredBuild,
        firebaseConfig: JSON.parse(firebaseConfig),
        userEnvs,
        codebase: emulatableBackend.codebase,
        nonInteractive: false,
        isEmulator: true,
      });

      functionsEnv.writeResolvedParams(resolution.envs, userEnvs, userEnvOpt);
      const discoveredBackend = resolution.backend;
      const endpoints = backend.allEndpoints(discoveredBackend);
      prepareEndpoints(endpoints);
      for (const e of endpoints) {
        e.codebase = emulatableBackend.codebase;
      }

      // Warn about Dart triggers with limited support.
      this.logDartTriggerSupportWarnings(endpoints);

      return emulatedFunctionsFromEndpoints(endpoints);
    }
  }

  /**
   * When a user changes their code, we need to look for triggers defined in their updates sources.
   *
   * TODO(b/216167890): Gracefully handle removal of deleted function definitions
   */
  async loadTriggers(emulatableBackend: EmulatableBackend, force = false): Promise<void> {
    let triggerDefinitions: EmulatedTriggerDefinition[] = [];
    try {
      triggerDefinitions = await this.discoverTriggers(emulatableBackend);
      this.logger.logLabeled(
        "SUCCESS",
        "functions",
        `Loaded functions definitions from source: ${triggerDefinitions
          .map((t) => t.entryPoint)
          .join(", ")}.`,
      );
    } catch (e) {
      this.logger.logLabeled(
        "ERROR",
        "functions",
        `Failed to load function definition from source: ${e}`,
      );
      return;
    }
    // Before loading any triggers we need to make sure there are no 'stale' workers
    // in the pool that would cause us to run old code.
    if (this.debugMode) {
      // Kill the workerPool. This should clean up all inspectors connected to the debug port.
      this.workerPools[emulatableBackend.codebase].exit();
    } else {
      this.workerPools[emulatableBackend.codebase].refresh();
    }

    // Remove any old trigger definitions
    const toRemove = Object.keys(this.triggers).filter((recordKey) => {
      const record = this.getTriggerRecordByKey(recordKey);
      if (record.backend.codebase !== emulatableBackend.codebase) {
        // Order is important here. This needs to go before any other checks.
        // We are only loading one codebase, don't delete triggers from another.
        return false;
      }
      if (force) {
        return true; // We are going to load all of the triggers anyway, so we can remove everything
      }
      return !triggerDefinitions.some(
        (def) =>
          record.def.entryPoint === def.entryPoint &&
          JSON.stringify(record.def.eventTrigger) === JSON.stringify(def.eventTrigger),
      );
    });
    await this.removeTriggers(toRemove);

    // When force is true we set up all triggers, otherwise we only set up
    // triggers which have a unique function name
    const toSetup = triggerDefinitions.filter((definition) => {
      if (force) {
        return true;
      }
      // We want to add a trigger if we don't already have an enabled trigger
      // with the same entryPoint / trigger.
      const anyEnabledMatch = Object.values(this.triggers).some((record) => {
        const sameEntryPoint = record.def.entryPoint === definition.entryPoint;

        // If they both have event triggers, make sure they match
        const sameEventTrigger =
          JSON.stringify(record.def.eventTrigger) === JSON.stringify(definition.eventTrigger);

        if (sameEntryPoint && !sameEventTrigger) {
          this.logger.log(
            "DEBUG",
            `Definition for trigger ${definition.entryPoint} changed from ${JSON.stringify(
              record.def.eventTrigger,
            )} to ${JSON.stringify(definition.eventTrigger)}`,
          );
        }

        return record.enabled && sameEntryPoint && sameEventTrigger;
      });
      return !anyEnabledMatch;
    });

    for (const definition of toSetup) {
      // Skip function with invalid id.
      try {
        // Note - in the emulator, functionId = {region}-{functionName}, but in prod, functionId=functionName.
        // To match prod behavior, only validate functionName
        functionIdsAreValid([{ ...definition, id: definition.name }]);
      } catch (e: any) {
        throw new FirebaseError(`functions[${definition.id}]: Invalid function id: ${e.message}`);
      }

      let added = false;
      let url: string | undefined = undefined;

      if (definition.httpsTrigger) {
        added = true;
        url = FunctionsEmulator.getHttpFunctionUrl(
          this.args.projectId,
          definition.name,
          definition.region,
        );
        if (definition.taskQueueTrigger) {
          added = await this.addTaskQueueTrigger(
            this.args.projectId,
            definition.region,
            definition.name,
            url,
            definition.taskQueueTrigger,
          );
        }
      } else if (definition.eventTrigger) {
        const service: string = getFunctionService(definition);
        const key = this.getTriggerKey(definition);
        const signature = getSignatureType(definition);

        switch (service) {
          case Constants.SERVICE_FIRESTORE:
            added = await this.addFirestoreTrigger(
              this.args.projectId,
              key,
              definition.eventTrigger,
              signature,
            );
            break;
          case Constants.SERVICE_REALTIME_DATABASE:
            added = await this.addRealtimeDatabaseTrigger(
              this.args.projectId,
              definition.id,
              key,
              definition.eventTrigger,
              signature,
              definition.region,
            );
            break;
          case Constants.SERVICE_PUBSUB:
            added = await this.addPubsubTrigger(
              definition.name,
              key,
              definition.eventTrigger,
              signature,
              definition.schedule,
            );
            break;
          case Constants.SERVICE_EVENTARC:
            added = await this.addEventarcTrigger(
              this.args.projectId,
              key,
              definition.eventTrigger,
            );
            break;
          case Constants.SERVICE_AUTH:
            added = this.addAuthTrigger(this.args.projectId, key, definition.eventTrigger);
            break;
          case Constants.SERVICE_STORAGE:
            added = this.addStorageTrigger(this.args.projectId, key, definition.eventTrigger);
            break;
          case Constants.SERVICE_FIREALERTS:
            added = await this.addFirealertsTrigger(
              this.args.projectId,
              key,
              definition.eventTrigger,
            );
            break;
          default:
            this.logger.log("DEBUG", `Unsupported trigger: ${JSON.stringify(definition)}`);
            break;
        }
      } else if (definition.blockingTrigger) {
        url = FunctionsEmulator.getHttpFunctionUrl(
          this.args.projectId,
          definition.name,
          definition.region,
        );
        added = this.addBlockingTrigger(url, definition.blockingTrigger);
      } else {
        this.logger.log(
          "WARN",
          `Unsupported function type on ${definition.name}. Expected either an httpsTrigger, eventTrigger, or blockingTrigger.`,
        );
      }

      const ignored = !added;
      this.addTriggerRecord(definition, { backend: emulatableBackend, ignored, url });

      const triggerType = definition.httpsTrigger
        ? "http"
        : Constants.getServiceName(getFunctionService(definition));

      if (ignored) {
        const msg = `function ignored because the ${triggerType} emulator does not exist or is not running.`;
        this.logger.logLabeled("BULLET", `functions[${definition.id}]`, msg);
      } else {
        const msg = url
          ? `${clc.bold(triggerType)} function initialized (${url}).`
          : `${clc.bold(triggerType)} function initialized.`;
        this.logger.logLabeled("SUCCESS", `functions[${definition.id}]`, msg);
      }
    }
    // In debug mode, we eagerly start the runtime processes to allow debuggers to attach
    // before invoking a function.
    if (this.debugMode) {
      if (!emulatableBackend.runtime?.startsWith("node")) {
        this.logger.log("WARN", "--inspect-functions only supported for Node.js runtimes.");
      } else {
        // Since we're about to start a runtime to be shared by all the functions in this codebase,
        // we need to make sure it has all the secrets used by any function in the codebase.
        emulatableBackend.secretEnv = Object.values(
          triggerDefinitions.reduce(
            (acc: Record<string, backend.SecretEnvVar>, curr: EmulatedTriggerDefinition) => {
              for (const secret of curr.secretEnvironmentVariables || []) {
                acc[secret.key] = secret;
              }
              return acc;
            },
            {},
          ),
        );
        try {
          await this.startRuntime(emulatableBackend);
        } catch (e: unknown) {
          const message = e instanceof Error ? e.message : String(e);
          this.logger.logLabeled(
            "ERROR",
            `Failed to start functions in ${emulatableBackend.functionsDir}: ${message}`,
          );
        }
      }
    }
  }

  /**
   * Logs warnings for Dart endpoints whose trigger types are not yet
   * production-ready.  Classification is owned by the shared
   * `dart/triggerSupport` module.
   */
  private logDartTriggerSupportWarnings(endpoints: backend.Endpoint[]): void {
    const dartEndpoints = endpoints.filter(isDartEndpoint);
    if (dartEndpoints.length === 0) {
      return;
    }

    const { emulatorOnly, experimental } = classifyNonProductionEndpoints(dartEndpoints);

    groupByTriggerLabel(emulatorOnly).forEach((ids, label) => {
      this.logger.logLabeled(
        "WARN",
        "functions",
        `Dart ${clc.bold(label)} triggers work in the emulator but cannot be deployed to production yet: ${ids.join(", ")}`,
      );
    });

    groupByTriggerLabel(experimental).forEach((ids, label) => {
      this.logger.logLabeled(
        "WARN",
        "functions",
        `Dart ${clc.bold(label)} triggers are experimental and not yet fully supported: ${ids.join(", ")}`,
      );
    });
  }

  // Currently only cleans up eventarc and firealerts triggers
  async removeTriggers(toRemove: string[]) {
    for (const triggerKey of toRemove) {
      const definition = this.triggers[triggerKey].def;
      const service = getFunctionService(definition);
      const key = this.getTriggerKey(definition);

      switch (service) {
        case Constants.SERVICE_EVENTARC:
          await this.removeEventarcTrigger(
            this.args.projectId,
            key,
            definition.eventTrigger as EventTrigger,
          );
          delete this.triggers[key];
          break;
        case Constants.SERVICE_FIREALERTS:
          await this.removeFirealertsTrigger(
            this.args.projectId,
            key,
            definition.eventTrigger as EventTrigger,
          );
          delete this.triggers[key];
          break;
        default:
          break;
      }
    }
  }

  async addEventarcTrigger(
    projectId: string,
    key: string,
    eventTrigger: EventTrigger,
  ): Promise<boolean> {
    if (!EmulatorRegistry.isRunning(Emulators.EVENTARC)) {
      return false;
    }
    const bundle = {
      eventTrigger: {
        ...eventTrigger,
        service: "eventarc.googleapis.com",
      },
    };
    logger.debug(`addEventarcTrigger`, JSON.stringify(bundle));

    try {
      await EmulatorRegistry.client(Emulators.EVENTARC).post(
        `/emulator/v1/projects/${projectId}/triggers/${key}`,
        bundle,
      );
      return true;
    } catch (err: unknown) {
      this.logger.log("WARN", "Error adding Eventarc function: " + err);
    }
    return false;
  }

  async removeEventarcTrigger(
    projectId: string,
    key: string,
    eventTrigger: EventTrigger,
  ): Promise<boolean> {
    if (!EmulatorRegistry.isRunning(Emulators.EVENTARC)) {
      return Promise.resolve(false);
    }
    const bundle = {
      eventTrigger: {
        ...eventTrigger,
        service: "eventarc.googleapis.com",
      },
    };
    logger.debug(`removeEventarcTrigger`, JSON.stringify(bundle));
    try {
      await EmulatorRegistry.client(Emulators.EVENTARC).post(
        `/emulator/v1/remove/projects/${projectId}/triggers/${key}`,
        bundle,
      );
      return true;
    } catch (err: unknown) {
      this.logger.log("WARN", "Error removing Eventarc function: " + err);
    }
    return false;
  }

  async addFirealertsTrigger(
    projectId: string,
    key: string,
    eventTrigger: EventTrigger,
  ): Promise<boolean> {
    if (!EmulatorRegistry.isRunning(Emulators.EVENTARC)) {
      return false;
    }
    const bundle = {
      eventTrigger: {
        ...eventTrigger,
        service: "firebasealerts.googleapis.com",
      },
    };
    logger.debug(`addFirealertsTrigger`, JSON.stringify(bundle));
    try {
      await EmulatorRegistry.client(Emulators.EVENTARC).post(
        `/emulator/v1/projects/${projectId}/triggers/${key}`,
        bundle,
      );
      return true;
    } catch (err: unknown) {
      this.logger.log("WARN", "Error adding FireAlerts function: " + err);
    }
    return false;
  }

  async removeFirealertsTrigger(
    projectId: string,
    key: string,
    eventTrigger: EventTrigger,
  ): Promise<boolean> {
    if (!EmulatorRegistry.isRunning(Emulators.EVENTARC)) {
      return false;
    }
    const bundle = {
      eventTrigger: {
        ...eventTrigger,
        service: "firebasealerts.googleapis.com",
      },
    };
    logger.debug(`removeFirealertsTrigger`, JSON.stringify(bundle));
    try {
      await EmulatorRegistry.client(Emulators.EVENTARC).post(
        `/emulator/v1/remove/projects/${projectId}/triggers/${key}`,
        bundle,
      );
      return true;
    } catch (err: unknown) {
      this.logger.log("WARN", "Error removing FireAlerts function: " + err);
    }
    return false;
  }

  async performPostLoadOperations(): Promise<void> {
    if (
      !this.blockingFunctionsConfig.triggers &&
      !this.blockingFunctionsConfig.forwardInboundCredentials
    ) {
      return;
    }

    if (!EmulatorRegistry.isRunning(Emulators.AUTH)) {
      return;
    }

    const path = `/identitytoolkit.googleapis.com/v2/projects/${this.getProjectId()}/config?updateMask=blockingFunctions`;

    try {
      const client = EmulatorRegistry.client(Emulators.AUTH);
      await client.patch(
        path,
        { blockingFunctions: this.blockingFunctionsConfig },
        {
          headers: { Authorization: "Bearer owner" },
        },
      );
    } catch (err) {
      this.logger.log(
        "WARN",
        "Error updating blocking functions config to the auth emulator: " + err,
      );
      throw err;
    }
  }

  private getV1DatabaseApiAttributes(projectId: string, key: string, eventTrigger: EventTrigger) {
    const result: string[] | null = DATABASE_PATH_PATTERN.exec(eventTrigger.resource!);
    if (result === null || result.length !== 3) {
      this.logger.log(
        "WARN",
        `Event function "${key}" has malformed "resource" member. ` + `${eventTrigger.resource!}`,
      );
      throw new FirebaseError(`Event function ${key} has malformed resource member`);
    }

    const instance = result[1];
    const bundle = JSON.stringify({
      name: `projects/${projectId}/locations/_/functions/${key}`,
      path: result[2], // path stored in the second capture group
      event: eventTrigger.eventType,
      topic: `projects/${projectId}/topics/${key}`,
    });

    let apiPath = "/.settings/functionTriggers.json";
    if (instance !== "") {
      apiPath += `?ns=${instance}`;
    } else {
      this.logger.log(
        "WARN",
        `No project in use. Registering function for sentinel namespace '${Constants.DEFAULT_DATABASE_EMULATOR_NAMESPACE}'`,
      );
    }

    return { bundle, apiPath, instance };
  }

  private getV2DatabaseApiAttributes(
    projectId: string,
    id: string,
    key: string,
    eventTrigger: EventTrigger,
    region: string,
  ) {
    const instance =
      eventTrigger.eventFilters?.instance || eventTrigger.eventFilterPathPatterns?.instance;
    if (!instance) {
      throw new FirebaseError("A database instance must be supplied.");
    }

    const ref = eventTrigger.eventFilterPathPatterns?.ref;
    if (!ref) {
      throw new FirebaseError("A database reference must be supplied.");
    }

    // TODO(colerogers): yank/change if RTDB emulator ever supports multiple regions
    if (region !== "us-central1") {
      this.logger.logLabeled(
        "WARN",
        `functions[${id}]`,
        `function region is defined outside the database region, will not trigger.`,
      );
    }

    // The 'namespacePattern' determines that we are using the v2 interface
    const bundle = JSON.stringify({
      name: `projects/${projectId}/locations/${region}/triggers/${key}`,
      path: ref,
      event: eventTrigger.eventType,
      topic: `projects/${projectId}/topics/${key}`,
      namespacePattern: instance,
    });

    // The query parameter '?ns=${instance}' is ignored in v2
    const apiPath = "/.settings/functionTriggers.json";

    return { bundle, apiPath, instance };
  }

  async addRealtimeDatabaseTrigger(
    projectId: string,
    id: string,
    key: string,
    eventTrigger: EventTrigger,
    signature: SignatureType,
    region: string,
  ): Promise<boolean> {
    if (!EmulatorRegistry.isRunning(Emulators.DATABASE)) {
      return false;
    }

    const { bundle, apiPath, instance } =
      signature === "cloudevent"
        ? this.getV2DatabaseApiAttributes(projectId, id, key, eventTrigger, region)
        : this.getV1DatabaseApiAttributes(projectId, key, eventTrigger);

    logger.debug(`addRealtimeDatabaseTrigger[${instance}]`, JSON.stringify(bundle));

    const client = EmulatorRegistry.client(Emulators.DATABASE);
    try {
      await client.post(apiPath, bundle, { headers: { Authorization: "Bearer owner" } });
    } catch (err: unknown) {
      this.logger.log("WARN", "Error adding Realtime Database function: " + String(err));
      throw err;
    }
    return true;
  }

  private getV1FirestoreAttributes(projectId: string, key: string, eventTrigger: EventTrigger) {
    const bundle = JSON.stringify({
      eventTrigger: {
        ...eventTrigger,
        service: "firestore.googleapis.com",
      },
    });
    const path = `/emulator/v1/projects/${projectId}/triggers/${key}`;
    return { bundle, path };
  }

  private getV2FirestoreAttributes(projectId: string, key: string, eventTrigger: EventTrigger) {
    logger.debug("Found a v2 firestore trigger.");
    const database = eventTrigger.eventFilters?.database;
    if (!database) {
      throw new FirebaseError(`A database must be supplied for event trigger ${key}`);
    }
    const namespace = eventTrigger.eventFilters?.namespace;
    if (!namespace) {
      throw new FirebaseError(`A namespace must be supplied for event trigger ${key}`);
    }
    let doc;
    let match;
    if (eventTrigger.eventFilters?.document) {
      doc = eventTrigger.eventFilters?.document;
      match = "EXACT";
    }
    if (eventTrigger.eventFilterPathPatterns?.document) {
      doc = eventTrigger.eventFilterPathPatterns?.document;
      match = "PATH_PATTERN";
    }
    if (!doc) {
      throw new FirebaseError("A document must be supplied.");
    }

    const bundle = JSON.stringify({
      eventType: eventTrigger.eventType,
      database,
      namespace,
      document: {
        value: doc,
        matchType: match,
      },
    });
    const path = `/emulator/v1/projects/${projectId}/eventarcTrigger?eventarcTriggerId=${key}`;
    return { bundle, path };
  }

  async addFirestoreTrigger(
    projectId: string,
    key: string,
    eventTrigger: EventTrigger,
    signature: SignatureType,
  ): Promise<boolean> {
    if (!EmulatorRegistry.isRunning(Emulators.FIRESTORE)) {
      return Promise.resolve(false);
    }
    const { bundle, path } =
      signature === "cloudevent"
        ? this.getV2FirestoreAttributes(projectId, key, eventTrigger)
        : this.getV1FirestoreAttributes(projectId, key, eventTrigger);

    logger.debug(`addFirestoreTrigger`, JSON.stringify(bundle));

    const client = EmulatorRegistry.client(Emulators.FIRESTORE);
    try {
      signature === "cloudevent" ? await client.post(path, bundle) : await client.put(path, bundle);
    } catch (err: unknown) {
      this.logger.log("WARN", "Error adding firestore function: " + String(err));
      throw err;
    }
    return true;
  }

  async addPubsubTrigger(
    triggerName: string,
    key: string,
    eventTrigger: EventTrigger,
    signatureType: SignatureType,
    schedule: EventSchedule | undefined,
  ): Promise<boolean> {
    const pubsubEmulator = EmulatorRegistry.get(Emulators.PUBSUB) as PubsubEmulator | undefined;
    if (!pubsubEmulator) {
      return false;
    }

    logger.debug(`addPubsubTrigger`, JSON.stringify({ eventTrigger }));

    // "resource":\"projects/{PROJECT_ID}/topics/{TOPIC_ID}";
    const resource = eventTrigger.resource!;
    let topic;
    if (schedule) {
      // In production this topic looks like
      // "firebase-schedule-{FUNCTION_NAME}-{DEPLOY-LOCATION}", we simply drop
      // the deploy location to match as closely as possible.
      topic = "firebase-schedule-" + triggerName;
    } else {
      const resourceParts = resource.split("/");
      topic = resourceParts[resourceParts.length - 1];
    }

    try {
      await pubsubEmulator.addTrigger(topic, key, signatureType);
      return true;
    } catch (e: any) {
      return false;
    }
  }

  addAuthTrigger(projectId: string, key: string, eventTrigger: EventTrigger): boolean {
    logger.debug(`addAuthTrigger`, JSON.stringify({ eventTrigger }));

    const eventTriggerId = `${projectId}:${eventTrigger.eventType}`;
    const triggers = this.multicastTriggers[eventTriggerId] || [];
    triggers.push(key);
    this.multicastTriggers[eventTriggerId] = triggers;
    return true;
  }

  addStorageTrigger(projectId: string, key: string, eventTrigger: EventTrigger): boolean {
    logger.debug(`addStorageTrigger`, JSON.stringify({ eventTrigger }));

    const bucket = eventTrigger.resource!.startsWith("projects/_/buckets/")
      ? eventTrigger.resource!.split("/")[3]
      : eventTrigger.resource;
    const eventTriggerId = `${projectId}:${eventTrigger.eventType}:${bucket}`;
    const triggers = this.multicastTriggers[eventTriggerId] || [];
    triggers.push(key);
    this.multicastTriggers[eventTriggerId] = triggers;
    return true;
  }

  addBlockingTrigger(url: string, blockingTrigger: BlockingTrigger): boolean {
    logger.debug(`addBlockingTrigger`, JSON.stringify({ blockingTrigger }));

    const eventType = blockingTrigger.eventType;
    if (!AUTH_BLOCKING_EVENTS.includes(eventType as any)) {
      return false;
    }

    if (blockingTrigger.eventType === BEFORE_CREATE_EVENT) {
      this.blockingFunctionsConfig.triggers = {
        ...this.blockingFunctionsConfig.triggers,
        beforeCreate: {
          functionUri: url,
        },
      };
    } else {
      this.blockingFunctionsConfig.triggers = {
        ...this.blockingFunctionsConfig.triggers,
        beforeSignIn: {
          functionUri: url,
        },
      };
    }

    this.blockingFunctionsConfig.forwardInboundCredentials = {
      accessToken: !!blockingTrigger.options!.accessToken,
      idToken: !!blockingTrigger.options!.idToken,
      refreshToken: !!blockingTrigger.options!.refreshToken,
    };

    return true;
  }

  async addTaskQueueTrigger(
    projectId: string,
    location: string,
    entryPoint: string,
    defaultUri: string,
    taskQueueTrigger: backend.TaskQueueTrigger,
  ): Promise<boolean> {
    logger.debug(`addTaskQueueTrigger`, JSON.stringify(taskQueueTrigger));
    if (!EmulatorRegistry.isRunning(Emulators.TASKS)) {
      logger.debug(`addTaskQueueTrigger`, "TQ not running");
      return Promise.resolve(false);
    }
    const bundle = {
      ...taskQueueTrigger,
      defaultUri,
    };

    try {
      await EmulatorRegistry.client(Emulators.TASKS).post(
        `/projects/${projectId}/locations/${location}/queues/${entryPoint}`,
        bundle,
      );
      return true;
    } catch (err) {
      this.logger.log("WARN", "Error adding Task Queue function: " + err);
      return false;
    }
  }

  getProjectId(): string {
    return this.args.projectId;
  }

  getInfo(): EmulatorInfo {
    const host = this.args.host || Constants.getDefaultHost();
    const port = this.args.port || Constants.getDefaultPort(Emulators.FUNCTIONS);

    return {
      name: this.getName(),
      host,
      port,
    };
  }

  getName(): Emulators {
    return Emulators.FUNCTIONS;
  }

  getTriggerDefinitions(): EmulatedTriggerDefinition[] {
    return Object.values(this.triggers).map((record) => record.def);
  }

  getTriggerRecordByKey(triggerKey: string): EmulatedTriggerRecord {
    const record = this.triggers[triggerKey];
    if (!record) {
      logger.debug(`Could not find key=${triggerKey} in ${JSON.stringify(this.triggers)}`);
      throw new FirebaseError(`No function with key ${triggerKey}`);
    }

    return record;
  }

  getTriggerKey(def: EmulatedTriggerDefinition): string {
    // For background triggers we attach the current generation as a suffix
    if (def.eventTrigger) {
      const triggerKey = `${def.id}-${this.triggerGeneration}`;
      return def.eventTrigger.channel ? `${triggerKey}-${def.eventTrigger.channel}` : triggerKey;
    } else {
      return def.id;
    }
  }

  getBackendInfo(): BackendInfo[] {
    const cf3Triggers = this.getCF3Triggers();
    const backendInfo = this.staticBackends.map((e: EmulatableBackend) => {
      return toBackendInfo(e, cf3Triggers);
    });
    const dynamicInfo = this.dynamicBackends.map((e: EmulatableBackend) => {
      return toBackendInfo(e, cf3Triggers, { createdBy: "SDK" });
    });
    backendInfo.push(...dynamicInfo);
    return backendInfo;
  }

  getCF3Triggers(): ParsedTriggerDefinition[] {
    return Object.values(this.triggers)
      .filter((t) => !t.backend.extensionInstanceId)
      .map((t) => t.def);
  }

  addTriggerRecord(
    def: EmulatedTriggerDefinition,
    opts: {
      ignored: boolean;
      backend: EmulatableBackend;
      url?: string;
    },
  ): void {
    const key = this.getTriggerKey(def);
    this.triggers[key] = {
      def,
      enabled: true,
      backend: opts.backend,
      ignored: opts.ignored,
      url: opts.url,
    };
  }

  setTriggersForTesting(triggers: EmulatedTriggerDefinition[], backend: EmulatableBackend) {
    this.triggers = {};
    triggers.forEach((def) => this.addTriggerRecord(def, { backend, ignored: false }));
  }

  getRuntimeConfig(backend: EmulatableBackend): Record<string, string> {
    const configPath = `${backend.functionsDir}/.runtimeconfig.json`;
    try {
      const configContent = fs.readFileSync(configPath, "utf8");
      return JSON.parse(configContent.toString());
    } catch (e) {
      // This is fine - runtime config is optional.
    }
    return {};
  }

  getUserEnvs(backend: EmulatableBackend): Record<string, string> {
    const projectInfo: functionsEnv.UserEnvsOpts = {
      functionsSource: backend.functionsDir,
      configDir: backend.configDir,
      projectId: this.args.projectId,
      projectAlias: this.args.projectAlias,
      isEmulator: true,
      projectDir: this.args.projectDir,
    };

    if (functionsEnv.hasUserEnvs(projectInfo)) {
      try {
        return functionsEnv.loadUserEnvs(projectInfo);
      } catch (e: unknown) {
        // Ignore - user envs are optional.
        logger.debug("Failed to load local environment variables", e);
      }
    }
    return {};
  }

  getSystemEnvs(trigger?: EmulatedTriggerDefinition): Record<string, string> {
    const envs: Record<string, string> = {};

    // Env vars guaranteed by GCF platform.
    //   https://cloud.google.com/functions/docs/env-var
    envs.GCLOUD_PROJECT = this.args.projectId;
    envs.K_REVISION = "1";
    envs.PORT = "80";
    // Quota project is required when using GCP's Client-based APIs.
    // Some GCP client SDKs, like Vertex AI, requires appropriate quota project setup.
    envs.GOOGLE_CLOUD_QUOTA_PROJECT = this.args.projectId;

    if (trigger) {
      const target = trigger.entryPoint;
      envs.FUNCTION_TARGET = target;
      envs.FUNCTION_SIGNATURE_TYPE = getSignatureType(trigger);
      envs.K_SERVICE = trigger.name;
    }
    return envs;
  }

  getEmulatorEnvs(): Record<string, string> {
    const envs: Record<string, string> = {};

    envs.FUNCTIONS_EMULATOR = "true";
    envs.TZ = "UTC"; // Fixes https://github.com/firebase/firebase-tools/issues/2253
    envs.FIREBASE_DEBUG_MODE = "true";
    envs.FIREBASE_DEBUG_FEATURES = JSON.stringify({
      skipTokenVerification: true,
      enableCors: true,
    });

    let emulatorInfos = EmulatorRegistry.listRunningWithInfo();
    if (this.args.remoteEmulators) {
      emulatorInfos = emulatorInfos.concat(Object.values(this.args.remoteEmulators));
    }
    setEnvVarsForEmulators(envs, emulatorInfos);

    if (this.debugMode) {
      // Start runtime in debug mode to allow triggers to share single runtime process.
      envs["FUNCTION_DEBUG_MODE"] = "true";
    }
    return envs;
  }

  getFirebaseConfig(): string {
    const databaseEmulator = this.getEmulatorInfo(Emulators.DATABASE);

    let emulatedDatabaseURL: string | undefined = undefined;
    if (databaseEmulator) {
      // Database URL will look like one of:
      //  - https://${namespace}.firebaseio.com
      //  - https://${namespace}.${location}.firebasedatabase.app
      let ns = this.args.projectId;
      if (this.adminSdkConfig.databaseURL) {
        const asUrl = new URL(this.adminSdkConfig.databaseURL);
        ns = asUrl.hostname.split(".")[0];
      }
      emulatedDatabaseURL = `http://${formatHost(databaseEmulator)}/?ns=${ns}`;
    }
    return JSON.stringify({
      storageBucket: this.adminSdkConfig.storageBucket,
      databaseURL: emulatedDatabaseURL || this.adminSdkConfig.databaseURL,
      projectId: this.args.projectId,
    });
  }

  getRuntimeEnvs(
    backend: EmulatableBackend,
    trigger?: EmulatedTriggerDefinition,
  ): Record<string, string> {
    return {
      ...this.getUserEnvs(backend),
      ...this.getSystemEnvs(trigger),
      ...this.getEmulatorEnvs(),
      FIREBASE_CONFIG: this.getFirebaseConfig(),
      ...backend.env,
    };
  }

  async resolveSecretEnvs(
    backend: EmulatableBackend,
    trigger?: EmulatedTriggerDefinition,
  ): Promise<Record<string, string>> {
    let secretEnvs: Record<string, string> = {};

    const secretPath = getSecretLocalPath(backend, this.args.projectDir);
    try {
      const data = fs.readFileSync(secretPath, "utf8");
      secretEnvs = functionsEnv.parseStrict(data);
    } catch (e: unknown) {
      if (typeof e === "object" && e !== null && "code" in e) {
        const code = (e as { code: unknown }).code;
        if (code !== "ENOENT") {
          const message = e instanceof Error ? e.message : String(e);
          this.logger.logLabeled(
            "ERROR",
            "functions",
            `Failed to read local secrets file ${secretPath}: ${message}`,
          );
        }
      }
    }
    // Note - if trigger is undefined, we are loading in 'sequential' mode.
    // In that case, we need to load all secrets for that codebase.
    const secrets: backend.SecretEnvVar[] =
      trigger?.secretEnvironmentVariables || backend.secretEnv;
    const accesses = secrets
      .filter((s) => !secretEnvs[s.key])
      .map(async (s) => {
        this.logger.logLabeled("INFO", "functions", `Trying to access secret ${s.secret}@latest`);
        const value = await accessSecretVersion(
          this.getProjectId(),
          s.secret,
          s.version ?? "latest",
        );
        return [s.key, value];
      });
    const accessResults = await allSettled(accesses);

    const errs: string[] = [];
    for (const result of accessResults) {
      if (result.status === "rejected") {
        errs.push(result.reason as string);
      } else {
        const [k, v] = result.value;
        secretEnvs[k] = v;
      }
    }

    if (errs.length > 0) {
      this.logger.logLabeled(
        "ERROR",
        "functions",
        "Unable to access secret environment variables from Google Cloud Secret Manager. " +
          "Make sure the credential used for the Functions Emulator have access " +
          `or provide override values in ${secretPath}:\n\t` +
          errs.join("\n\t"),
      );
    }

    return secretEnvs;
  }

  async startNode(
    backend: EmulatableBackend,
    envs: Record<string, string>,
  ): Promise<FunctionsRuntimeInstance> {
    const args = [path.join(__dirname, "functionsEmulatorRuntime")];
    if (this.debugMode) {
      if (process.env.FIREPIT_VERSION) {
        this.logger.log(
          "WARN",
          `To enable function inspection, please run "npm i node@${semver.coerce(
            backend.runtime || "18.0.0",
          )} --save-dev" in your functions directory`,
        );
      } else {
        let port: number;
        if (typeof this.args.debugPort === "number") {
          port = this.args.debugPort;
        } else {
          // Start the search at port 9229 because that is the default node
          // inspector port and Chrome et. al. will discover the process without
          // additional configuration. Other dynamic ports will need to be added
          // manually to the inspector.
          port = await portfinder.getPortPromise({ port: 9229 });
          if (port === 9229) {
            this.logger.logLabeled(
              "SUCCESS",
              "functions",
              `Using debug port 9229 for functions codebase ${backend.codebase}`,
            );
          } else {
            // Give a longer message to warn about non-default ports.
            this.logger.logLabeled(
              "SUCCESS",
              "functions",
              `Using debug port ${port} for functions codebase ${backend.codebase}. ` +
                "You may need to add manually add this port to your inspector.",
            );
          }
        }

        const { host } = this.getInfo();
        args.unshift(`--inspect=${connectableHostname(host)}:${port}`);
      }
    }

    // Yarn 2 has a new feature called PnP (Plug N Play) which aims to completely take over
    // module resolution. This feature is mostly incompatible with CF3 (prod or emulated) so
    // if we detect it we should warn the developer.
    // See: https://classic.yarnpkg.com/en/docs/pnp/
    const pnpPath = path.join(backend.functionsDir, ".pnp.js");
    if (fs.existsSync(pnpPath)) {
      EmulatorLogger.forEmulator(Emulators.FUNCTIONS).logLabeled(
        "WARN_ONCE",
        "functions",
        "Detected yarn@2 with PnP. " +
          "Cloud Functions for Firebase requires a node_modules folder to work correctly and is therefore incompatible with PnP. " +
          "See https://yarnpkg.com/getting-started/migration#step-by-step for more information.",
      );
    }

    const bin = backend.bin;
    if (!bin) {
      throw new Error(
        `No binary associated with ${backend.functionsDir}. ` +
          "Make sure function runtime is configured correctly in firebase.json.",
      );
    }

    const socketPath = getTemporarySocketPath();
    const childProcess = spawn(bin, args, {
      cwd: backend.functionsDir,
      env: {
        node: backend.bin,
        METADATA_SERVER_DETECTION: "none",
        ...process.env,
        ...envs,
        PORT: socketPath,
      },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    });

    return Promise.resolve({
      process: childProcess,
      events: new EventEmitter(),
      cwd: backend.functionsDir,
      conn: new IPCConn(socketPath),
    });
  }

  async startPython(
    backend: EmulatableBackend,
    envs: Record<string, string>,
  ): Promise<FunctionsRuntimeInstance> {
    const args = ["functions-framework"];

    if (this.debugMode) {
      this.logger.log("WARN", "--inspect-functions not supported for Python functions. Ignored.");
    }

    // No support generic socket interface for Unix Domain Socket/Named Pipe in the python.
    // Use TCP/IP stack instead.
    const port = await portfinder.getPortPromise({
      port: 8081 + randomInt(0, 1000), // Add a small jitter to avoid race condition.
    });
    // runWithVirtualEnv spawns through a shell, so process.kill() would only
    // stop the shell and orphan functions-framework. Detaching makes the shell
    // a process group leader that killProcessTree() can take down whole.
    const childProcess = runWithVirtualEnv(
      args,
      backend.functionsDir,
      {
        ...envs,
        // Required to flush stdout/stderr immediately to the piped channels.
        PYTHONUNBUFFERED: "1",
        // Required to prevent flask development server to reload on code changes.
        DEBUG: "False",
        HOST: "127.0.0.1",
        PORT: port.toString(),
      },
      { detached: !IS_WINDOWS },
    );
    killPythonRuntimeOnExit(childProcess);

    return {
      process: childProcess,
      events: new EventEmitter(),
      cwd: backend.functionsDir,
      conn: new TCPConn("127.0.0.1", port),
      kill: () => killPythonRuntime(childProcess),
    };
  }

  async startDart(
    backend: EmulatableBackend,
    envs: Record<string, string>,
  ): Promise<FunctionsRuntimeInstance> {
    if (this.debugMode) {
      this.logger.log("WARN", "--inspect-functions not supported for Dart functions. Ignored.");
    }

    // Use TCP/IP stack for Dart, similar to Python
    const port = await portfinder.getPortPromise({
      port: 8081 + randomInt(0, 1000), // Add a small jitter to avoid race condition.
    });

    const args = ["run", "--no-serve-devtools", DART_ENTRY_POINT];

    // For Dart, don't set FUNCTION_TARGET in environment - the server loads all functions
    // and routes based on the request path (similar to Python's functions-framework)
    const dartEnvs = { ...envs };
    delete dartEnvs.FUNCTION_TARGET;
    delete dartEnvs.FUNCTION_SIGNATURE_TYPE;

    const bin = backend.bin || "dart";
    logger.debug(`Starting Dart runtime with args: ${args.join(" ")} on port ${port}`);
    const childProcess = spawn(bin, args, {
      cwd: backend.functionsDir,
      env: {
        ...process.env,
        ...dartEnvs,
        HOST: "127.0.0.1",
        PORT: port.toString(),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    // Log stdout and stderr for debugging
    childProcess.stdout?.on("data", (chunk: Buffer) => {
      this.logger.log("DEBUG", `[dart] ${chunk.toString("utf8")}`);
    });

    childProcess.stderr?.on("data", (chunk: Buffer) => {
      this.logger.log("DEBUG", `[dart] ${chunk.toString("utf8")}`);
    });

    return {
      process: childProcess,
      events: new EventEmitter(),
      cwd: backend.functionsDir,
      conn: new TCPConn("127.0.0.1", port),
    };
  }

  async startRuntime(
    backend: EmulatableBackend,
    trigger?: EmulatedTriggerDefinition,
  ): Promise<RuntimeWorker> {
    const runtimeEnv = this.getRuntimeEnvs(backend, trigger);
    const secretEnvs = await this.resolveSecretEnvs(backend, trigger);

    let runtime;
    if (runtimeIsLanguage(backend.runtime, "python")) {
      runtime = await this.startPython(backend, { ...runtimeEnv, ...secretEnvs });
    } else if (runtimeIsLanguage(backend.runtime, "dart")) {
      runtime = await this.startDart(backend, { ...runtimeEnv, ...secretEnvs });
    } else {
      runtime = await this.startNode(backend, { ...runtimeEnv, ...secretEnvs });
    }
    const extensionLogInfo = {
      instanceId: backend.extensionInstanceId,
      ref: backend.extensionVersion?.ref,
    };

    const pool = this.workerPools[backend.codebase];
    const worker = pool.addWorker(trigger, runtime, extensionLogInfo, backend.runtime);
    await worker.waitForSocketReady();
    return worker;
  }

  async disableBackgroundTriggers() {
    Object.values(this.triggers).forEach((record) => {
      if (record.def.eventTrigger && record.enabled) {
        this.logger.logLabeled(
          "BULLET",
          `functions[${record.def.entryPoint}]`,
          "function temporarily disabled.",
        );
        record.enabled = false;
      }
    });

    await this.workQueue.flush();
  }

  async reloadTriggers() {
    this.triggerGeneration++;
    // reset blocking functions config for reloads
    this.blockingFunctionsConfig = {};
    for (const backend of this.staticBackends.concat(this.dynamicBackends)) {
      await this.loadTriggers(backend);
    }
    await this.performPostLoadOperations();
    return;
  }

  /**
   * Gets the address of a running emulator, either from explicit args or by
   * consulting the emulator registry.
   * @param emulator
   */
  private getEmulatorInfo(emulator: Emulators): EmulatorInfo | undefined {
    if (this.args.remoteEmulators?.[emulator]) {
      return this.args.remoteEmulators[emulator];
    }
    return EmulatorRegistry.getInfo(emulator);
  }

  private async handleHttpsTrigger(req: express.Request, res: express.Response) {
    const method = req.method;
    let triggerId: string = req.params.trigger_name;
    if (req.params.region) {
      triggerId = `${req.params.region}-${triggerId}`;
    }

    if (!this.triggers[triggerId]) {
      res
        .status(404)
        .send(
          `Function ${triggerId} does not exist, valid functions are: ${Object.keys(
            this.triggers,
          ).join(", ")}`,
        );
      return;
    }

    const record = this.getTriggerRecordByKey(triggerId);
    // If trigger is disabled, exit early
    if (!record.enabled) {
      res.status(204).send("Background triggers are currently disabled.");
      return;
    }
    const trigger = record.def;
    logger.debug(`Accepted request ${method} ${req.url} --> ${triggerId}`);

    let reqBody: Buffer | Uint8Array = (req as RequestWithRawBody).rawBody;
    // When the payload is a protobuf, EventArc converts a base64 encoded string into a byte array before sending the
    // request to the function. Let's mimic that behavior.
    if (getSignatureType(trigger) === "cloudevent") {
      if (req.headers["content-type"]?.includes("application/protobuf")) {
        reqBody = Uint8Array.from(atob(reqBody.toString()), (c) => c.charCodeAt(0));
        req.headers["content-length"] = reqBody.length.toString();
      }
    }

    // For analytics, track the invoked service
    void trackEmulator(EVENT_INVOKE_GA4, {
      function_service: getFunctionService(trigger),
    });

    this.logger.log("DEBUG", `[functions] Runtime ready! Sending request!`);

    // To match production behavior we need to drop the path prefix
    // req.url = /:projectId/:region/:trigger_name/*
    const url = new URL(`${req.protocol}://${req.hostname}${req.url}`);
    let path = `${url.pathname}${url.search}`.replace(
      new RegExp(`/${this.args.projectId}/[^/]*/${req.params.trigger_name}/?`),
      "/",
    );

    // For Dart, route via path since all functions share a single process.
    // The Dart server routes based on the first path segment (function name).
    // Use trigger.entryPoint (e.g. "helloworld") which is the actual function name
    // registered in the Dart server, not trigger_name which may include region prefix
    // (e.g. "us-central1-helloworld-0" from background function routes).
    if (runtimeIsLanguage(record.backend.runtime, "dart")) {
      // Background trigger routes (e.g., /functions/projects/.../triggers/...)
      // leave a path artifact (/functions/projects/) after regex replacement.
      // Only append remaining path for HTTP trigger routes where the user may
      // have sub-paths (e.g., /helloworld/extra/path).
      const isBackgroundRoute = req.url.startsWith("/functions/projects/");
      if (isBackgroundRoute || path === "/") {
        path = `/${trigger.entryPoint}`;
      } else {
        path = `/${trigger.entryPoint}${path}`;
      }
    }

    // We do this instead of just 302'ing because many HTTP clients don't respect 302s so it may
    // cause unexpected situations - not to mention CORS troubles and this enables us to use
    // a socketPath (IPC socket) instead of consuming yet another port which is probably faster as well.
    this.logger.log("DEBUG", `[functions] Got req.url=${req.url}, mapping to path=${path}`);

    const pool = this.workerPools[record.backend.codebase];
    if (!pool.readyForWork(trigger.id, record.backend.runtime)) {
      try {
        await this.startRuntime(record.backend, trigger);
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        this.logger.logLabeled("ERROR", `Failed to handle request for function ${trigger.id}`);
        this.logger.logLabeled(
          "ERROR",
          `Failed to start functions in ${record.backend.functionsDir}: ${message}`,
        );
        return;
      }
    }
    let debugBundle;
    if (this.debugMode) {
      debugBundle = {
        functionTarget: trigger.entryPoint,
        functionSignature: getSignatureType(trigger),
      };
    }
    await pool.submitRequest(
      trigger.id,
      {
        method,
        path,
        headers: req.headers,
      },
      res as http.ServerResponse,
      reqBody,
      debugBundle,
      record.backend.runtime,
    );
  }
}
