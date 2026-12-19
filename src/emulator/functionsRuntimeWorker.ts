import * as http from "http";
import { randomUUID } from "crypto";

import { FunctionsRuntimeInstance } from "./functionsEmulator";
import { EmulatorLog, Emulators, FunctionsExecutionMode } from "./types";
import { EmulatedTriggerDefinition, FunctionsRuntimeBundle } from "./functionsEmulatorShared";
import { EventEmitter } from "events";
import { EmulatorLogger, ExtensionLogInfo } from "./emulatorLogger";
import { FirebaseError } from "../error";
import { Serializable } from "child_process";
import { getFunctionDiscoveryTimeout } from "../deploy/functions/runtimes/discovery";
import { Runtime, runtimeIsLanguage } from "../deploy/functions/runtimes/supported";

type LogListener = (el: EmulatorLog) => any;

export enum RuntimeWorkerState {
  // Worker has been created but is not ready to accept work
  CREATED = "CREATED",

  // Worker is ready to accept new work
  IDLE = "IDLE",

  // Worker is currently doing work
  BUSY = "BUSY",

  // Worker is BUSY and when done will be killed rather
  // than recycled.
  FINISHING = "FINISHING",

  // Worker has exited and cannot be re-used
  FINISHED = "FINISHED",
}

/**
 * Given no trigger key, worker is given this special key.
 *
 * This is useful when running the Functions Emulator in debug mode
 * where single process shared amongst all triggers.
 */
const FREE_WORKER_KEY = "~free~";

export class RuntimeWorker {
  readonly id: string;
  readonly triggerKey: string;
  readonly maxConcurrency: number;

  stateEvents: EventEmitter = new EventEmitter();
  capacityEvents: EventEmitter = new EventEmitter();

  private logListeners: Array<LogListener> = [];
  private logger: EmulatorLogger;
  private _state: RuntimeWorkerState = RuntimeWorkerState.CREATED;
  private activeRequests = 0;
  private killed = false;

  constructor(
    triggerId: string | undefined,
    readonly runtime: FunctionsRuntimeInstance,
    readonly extensionLogInfo: ExtensionLogInfo,
    readonly timeoutSeconds?: number,
    maxConcurrency = 1,
  ) {
    this.id = randomUUID();
    this.triggerKey = triggerId || FREE_WORKER_KEY;
    this.runtime = runtime;
    this.maxConcurrency = Math.max(1, maxConcurrency);

    const childProc = this.runtime.process;
    let msgBuffer = "";
    childProc.on("message", (msg) => {
      msgBuffer = this.processStream(msg, msgBuffer);
    });

    let stdBuffer = "";
    if (childProc.stdout) {
      childProc.stdout.on("data", (data) => {
        stdBuffer = this.processStream(data, stdBuffer);
      });
    }

    if (childProc.stderr) {
      childProc.stderr.on("data", (data) => {
        stdBuffer = this.processStream(data, stdBuffer);
      });
    }

    this.logger = triggerId
      ? EmulatorLogger.forFunction(triggerId, extensionLogInfo)
      : EmulatorLogger.forEmulator(Emulators.FUNCTIONS);
    this.onLogs((log: EmulatorLog) => {
      this.logger.handleRuntimeLog(log);
    }, true /* listen forever */);

    childProc.on("exit", () => {
      this.logDebug("exited");
      this.activeRequests = 0;
      this.state = RuntimeWorkerState.FINISHED;
      this.capacityEvents.emit("finished");
      this.capacityEvents.removeAllListeners();
    });
  }

  private processStream(s: Serializable, buf: string): string {
    buf += s.toString();

    const lines = buf.split("\n");
    if (lines.length > 1) {
      // slice(0, -1) returns all elements but the last
      lines.slice(0, -1).forEach((line: string) => {
        const log = EmulatorLog.fromJSON(line);
        this.runtime.events.emit("log", log);

        if (log.level === "FATAL") {
          // Something went wrong, if we don't kill the process it'll wait for timeoutMs.
          this.runtime.events.emit("log", new EmulatorLog("SYSTEM", "runtime-status", "killed"));
          this.runtime.process.kill();
        }
      });
    }
    return lines[lines.length - 1];
  }

  readyForWork(): void {
    this.state = RuntimeWorkerState.IDLE;
  }

  get activeRequestCount(): number {
    return this.activeRequests;
  }

  hasCapacity(): boolean {
    if (this.killed) {
      return false;
    }
    return (
      (this.state === RuntimeWorkerState.IDLE || this.state === RuntimeWorkerState.BUSY) &&
      this.activeRequests < this.maxConcurrency
    );
  }

  reserveSlot(): boolean {
    if (!this.hasCapacity()) {
      return false;
    }
    this.activeRequests++;
    if (this.state === RuntimeWorkerState.IDLE) {
      this.state = RuntimeWorkerState.BUSY;
    }
    return true;
  }

  releaseSlot(): void {
    if (this.activeRequests > 0) {
      this.activeRequests--;
    }
    if (this.activeRequests === 0) {
      if (this.state === RuntimeWorkerState.BUSY) {
        this.state = RuntimeWorkerState.IDLE;
      } else if (this.state === RuntimeWorkerState.FINISHING) {
        this.logDebug(`IDLE --> FINISHING`);
        this.killed = true;
        this.runtime.process.kill();
      }
    }
    if (this.hasCapacity()) {
      this.capacityEvents.emit("available");
    }
  }

  sendDebugMsg(debug: FunctionsRuntimeBundle["debug"]): Promise<void> {
    return new Promise((resolve, reject) => {
      this.runtime.process.send(JSON.stringify(debug), (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  request(
    req: http.RequestOptions,
    resp: http.ServerResponse,
    body?: unknown,
    debug?: boolean,
    slotReserved = false,
  ): Promise<void> {
    if (this.triggerKey !== FREE_WORKER_KEY) {
      this.logInfo(`Beginning execution of "${this.triggerKey}"`);
    }
    const startHrTime = process.hrtime();

    if (!slotReserved) {
      this.activeRequests++;
      if (this.state === RuntimeWorkerState.IDLE) {
        this.state = RuntimeWorkerState.BUSY;
      }
    }
    const onFinish = (): void => {
      if (this.triggerKey !== FREE_WORKER_KEY) {
        const elapsedHrTime = process.hrtime(startHrTime);
        this.logInfo(
          `Finished "${this.triggerKey}" in ${
            elapsedHrTime[0] * 1000 + elapsedHrTime[1] / 1000000
          }ms`,
        );
      }

      this.releaseSlot();
    };
    return new Promise((resolve) => {
      const reqOpts = {
        ...this.runtime.conn.httpReqOpts(),
        method: req.method,
        path: req.path,
        headers: req.headers,
      };
      if (this.timeoutSeconds) {
        reqOpts.timeout = this.timeoutSeconds * 1000;
      }
      const proxy = http.request(reqOpts, (_resp: http.IncomingMessage) => {
        resp.writeHead(_resp.statusCode || 200, _resp.headers);

        let finished = false;
        const finishReq = (event?: string): void => {
          this.logger.log("DEBUG", `Finishing up request with event=${event}`);
          if (!finished) {
            finished = true;
            onFinish();
            resolve();
          }
        };
        _resp.on("pause", () => finishReq("pause"));
        _resp.on("close", () => finishReq("close"));
        const piped = _resp.pipe(resp);
        piped.on("finish", () => finishReq("finish"));
      });
      if (debug) {
        proxy.setSocketKeepAlive(false);
        proxy.setTimeout(0);
      }
      proxy.on("timeout", () => {
        this.logger.log(
          "ERROR",
          `Your function timed out after ~${this.timeoutSeconds}s. To configure this timeout, see
      https://firebase.google.com/docs/functions/manage-functions#set_timeout_and_memory_allocation.`,
        );
        proxy.destroy();
      });
      proxy.on("error", (err) => {
        this.logger.log("ERROR", `Request to function failed: ${err}`);
        resp.writeHead(500);
        resp.write(JSON.stringify(err));
        resp.end();
        if (this.activeRequests > 0) {
          this.activeRequests--;
        }
        this.killed = true;
        this.runtime.process.kill();
        resolve();
      });
      if (body) {
        proxy.write(body);
      }
      proxy.end();
    });
  }

  get state(): RuntimeWorkerState {
    return this._state;
  }

  set state(state: RuntimeWorkerState) {
    if (state === RuntimeWorkerState.IDLE) {
      // Remove all temporary log listeners every time we move to IDLE
      for (const l of this.logListeners) {
        this.runtime.events.removeListener("log", l);
      }
      this.logListeners = [];
    }

    if (state === RuntimeWorkerState.FINISHED) {
      this.runtime.events.removeAllListeners();
    }

    this.logDebug(state);
    this._state = state;
    this.stateEvents.emit(this._state);
  }

  onLogs(listener: LogListener, forever = false) {
    if (!forever) {
      this.logListeners.push(listener);
    }

    this.runtime.events.on("log", listener);
  }

  isSocketReady(): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          ...this.runtime.conn.httpReqOpts(),
          method: "GET",
          path: "/__/health",
        },
        () => {
          // Set the worker state to IDLE for new work
          this.readyForWork();
          resolve();
        },
      );
      req.end();
      req.on("error", (error) => {
        reject(error);
      });
    });
  }

  async waitForSocketReady(): Promise<void> {
    const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const timeout = new Promise<never>((resolve, reject) => {
      setTimeout(() => {
        reject(new FirebaseError("Failed to load function."));
      }, getFunctionDiscoveryTimeout() || 30_000);
    });
    while (true) {
      try {
        await Promise.race([this.isSocketReady(), timeout]);
        break;
      } catch (err: unknown) {
        // Allow us to wait until the server is listening.
        if (typeof err === "object" && err !== null && "code" in err) {
          const code = (err as { code: unknown }).code;
          if (typeof code === "string" && ["ECONNREFUSED", "ENOENT"].includes(code)) {
            await sleep(100);
            continue;
          }
        }
        throw err;
      }
    }
  }

  private logDebug(msg: string): void {
    this.logger.log("DEBUG", `[worker-${this.triggerKey}-${this.id}]: ${msg}`);
  }

  private logInfo(msg: string): void {
    this.logger.logLabeled("BULLET", "functions", msg);
  }
}

export class RuntimeWorkerPool {
  private readonly workers: Map<string, Array<RuntimeWorker>> = new Map();
  private readonly startingWorkers: Map<string, number> = new Map();
  private readonly waiters: Map<string, Array<() => void>> = new Map();

  constructor(
    private mode: FunctionsExecutionMode = FunctionsExecutionMode.AUTO,
    private onAvailabilityChange?: () => void,
  ) {}

  getKey(triggerId: string | undefined, runtime?: Runtime): string {
    if (this.mode === FunctionsExecutionMode.SEQUENTIAL) {
      return "~shared~";
    }
    // For Dart, use a shared key so all functions in a codebase share the same worker process.
    // Dart loads all functions into a single process and routes based on request path.
    if (runtimeIsLanguage(runtime, "dart")) {
      return "~dart-shared~";
    }
    return triggerId || "~diagnostic~";
  }

  /**
   * When code changes (or in some other rare circumstances) we need to get
   * a new pool of workers. For each IDLE worker we kill it immediately. For
   * each BUSY worker we move it to the FINISHING state so that it will
   * kill itself after it's done with its current task.
   */
  refresh(): void {
    for (const arr of this.workers.values()) {
      arr.forEach((w) => {
        if (w.state === RuntimeWorkerState.IDLE) {
          this.log(`Shutting down IDLE worker (${w.triggerKey})`);
          w.state = RuntimeWorkerState.FINISHING;
          w.runtime.process.kill();
        } else if (w.state === RuntimeWorkerState.BUSY) {
          this.log(`Marking BUSY worker to finish (${w.triggerKey})`);
          w.state = RuntimeWorkerState.FINISHING;
        }
      });
    }
  }

  /**
   * Immediately kill all workers.
   */
  exit(): void {
    for (const arr of this.workers.values()) {
      arr.forEach((w) => {
        if (w.state === RuntimeWorkerState.IDLE) {
          w.runtime.process.kill();
        } else {
          w.runtime.process.kill();
        }
      });
    }
  }

  /**
   * Determine if the pool has workers with capacity to accept work for the given triggerId.
   *
   * @param triggerId
   */
  readyForWork(triggerId: string | undefined, runtime?: Runtime): boolean {
    const idleWorker = this.getIdleWorker(triggerId, runtime);
    return !!idleWorker;
  }

  /**
   * Determine whether a new worker can be started for the given trigger without exceeding maxInstances.
   */
  canStartWorker(trigger: EmulatedTriggerDefinition | undefined, runtime?: Runtime): boolean {
    this.cleanUpWorkers();
    const maxInstances =
      trigger?.maxInstances && trigger.maxInstances > 0 ? trigger.maxInstances : undefined;
    if (maxInstances === undefined || this.mode === FunctionsExecutionMode.SEQUENTIAL) {
      return true;
    }
    const key = this.getKey(trigger?.id, runtime);
    const activeCount =
      this.getTriggerWorkers(trigger?.id, runtime).length + (this.startingWorkers.get(key) || 0);
    return activeCount < maxInstances;
  }

  /**
   * Determine whether the pool currently has capacity or can spawn a new worker for the given trigger.
   */
  canAcceptWork(trigger: EmulatedTriggerDefinition | undefined, runtime?: Runtime): boolean {
    return !!this.getIdleWorker(trigger?.id, runtime) || this.canStartWorker(trigger, runtime);
  }

  /**
   * Acquire a worker with a reserved concurrency slot, starting a new worker if allowed
   * or waiting for capacity when maxInstances has been reached.
   */
  async acquireWorker(opts: {
    trigger: EmulatedTriggerDefinition | undefined;
    runtime?: Runtime;
    startWorker: () => Promise<RuntimeWorker>;
  }): Promise<RuntimeWorker> {
    const { trigger, runtime, startWorker } = opts;
    const key = this.getKey(trigger?.id, runtime);
    while (true) {
      const existing = this.getIdleWorker(trigger?.id, runtime);
      if (existing && existing.reserveSlot()) {
        return existing;
      }

      if (this.canStartWorker(trigger, runtime)) {
        this.startingWorkers.set(key, (this.startingWorkers.get(key) || 0) + 1);
        try {
          const worker = await startWorker();
          if (worker.reserveSlot()) {
            return worker;
          }
        } finally {
          const remaining = (this.startingWorkers.get(key) || 1) - 1;
          if (remaining <= 0) {
            this.startingWorkers.delete(key);
          } else {
            this.startingWorkers.set(key, remaining);
          }
          this.notifyAvailability(key);
        }
      }

      await this.waitForAvailability(key);
    }
  }

  /**
   * Submit request to a worker that already has a reserved slot.
   */
  async submitWorkerRequest(opts: {
    worker: RuntimeWorker;
    req: http.RequestOptions;
    resp: http.ServerResponse;
    body: unknown;
    debug?: FunctionsRuntimeBundle["debug"];
  }): Promise<void> {
    const { worker, req, resp, body, debug } = opts;
    if (debug) {
      try {
        await worker.sendDebugMsg(debug);
      } catch (err: unknown) {
        worker.releaseSlot();
        throw err;
      }
    }
    return worker.request(req, resp, body, !!debug, true);
  }

  /**
   * Submit request to be handled by an idle worker for the given triggerId.
   * Caller should ensure that there is an idle worker to handle the request.
   *
   * @param triggerId
   * @param req Request to send to the trigger.
   * @param resp Response to proxy the response from the worker.
   * @param body Request body.
   * @param debug Debug payload to send prior to making request.
   */
  async submitRequest(
    triggerId: string,
    req: http.RequestOptions,
    resp: http.ServerResponse,
    body: unknown,
    debug?: FunctionsRuntimeBundle["debug"],
    runtime?: Runtime,
  ): Promise<void> {
    this.log(`submitRequest(triggerId=${triggerId})`);
    const worker = this.getIdleWorker(triggerId, runtime);
    if (!worker || !worker.reserveSlot()) {
      throw new FirebaseError(
        "Internal Error: can't call submitRequest without checking for idle workers",
      );
    }
    return this.submitWorkerRequest({ worker, req, resp, body, debug });
  }

  getIdleWorker(triggerId: string | undefined, runtime?: Runtime): RuntimeWorker | undefined {
    this.cleanUpWorkers();
    const triggerWorkers = this.getTriggerWorkers(triggerId, runtime);
    if (!triggerWorkers.length) {
      this.setTriggerWorkers(triggerId, [], runtime);
      return;
    }

    let bestWorker: RuntimeWorker | undefined;
    for (const worker of triggerWorkers) {
      if (!worker.hasCapacity()) {
        continue;
      }
      if (worker.state === RuntimeWorkerState.IDLE) {
        return worker;
      }
      if (!bestWorker || worker.activeRequestCount < bestWorker.activeRequestCount) {
        bestWorker = worker;
      }
    }

    return bestWorker;
  }

  /**
   * Adds a worker to the pool.
   * Caller must set the worker status to ready by calling
   * `worker.readyForWork()` or `worker.waitForSocketReady()`.
   */
  addWorker(
    trigger: EmulatedTriggerDefinition | undefined,
    runtime: FunctionsRuntimeInstance,
    extensionLogInfo: ExtensionLogInfo,
    runtimeType?: Runtime,
  ): RuntimeWorker {
    const key = this.getKey(trigger?.id, runtimeType);
    this.log(`addWorker(${key})`);
    // Disable worker timeout if:
    //   (1) This is a diagnostic call without trigger id OR
    //   (2) If in SEQUENTIAL execution mode
    const disableTimeout = !trigger?.id || this.mode === FunctionsExecutionMode.SEQUENTIAL;
    const maxConcurrency =
      this.mode === FunctionsExecutionMode.SEQUENTIAL ||
      trigger?.platform === "gcfv1" ||
      !trigger?.concurrency ||
      trigger.concurrency < 1
        ? 1
        : trigger.concurrency;
    const worker = new RuntimeWorker(
      trigger?.id,
      runtime,
      extensionLogInfo,
      disableTimeout ? undefined : trigger?.timeoutSeconds,
      maxConcurrency,
    );
    worker.capacityEvents.on("available", () => this.notifyAvailability(key));
    worker.capacityEvents.on("finished", () => {
      this.cleanUpWorkers();
      this.notifyAvailability(key);
    });

    const keyWorkers = this.getTriggerWorkers(trigger?.id, runtimeType);
    keyWorkers.push(worker);
    this.setTriggerWorkers(trigger?.id, keyWorkers, runtimeType);

    this.log(`Adding worker with key ${worker.triggerKey}, total=${keyWorkers.length}`);
    return worker;
  }

  getTriggerWorkers(triggerId: string | undefined, runtime?: Runtime): Array<RuntimeWorker> {
    return this.workers.get(this.getKey(triggerId, runtime)) || [];
  }

  private setTriggerWorkers(
    triggerId: string | undefined,
    workers: Array<RuntimeWorker>,
    runtime?: Runtime,
  ) {
    this.workers.set(this.getKey(triggerId, runtime), workers);
  }

  private cleanUpWorkers() {
    // Drop all finished workers from the pool
    for (const [key, keyWorkers] of this.workers.entries()) {
      const notDoneWorkers = keyWorkers.filter((worker) => {
        return worker.state !== RuntimeWorkerState.FINISHED;
      });

      if (notDoneWorkers.length !== keyWorkers.length) {
        this.log(
          `Cleaned up workers for ${key}: ${keyWorkers.length} --> ${notDoneWorkers.length}`,
        );
      }
      this.setTriggerWorkers(key, notDoneWorkers);
    }
  }

  private waitForAvailability(key: string): Promise<void> {
    return new Promise((resolve) => {
      const queue = this.waiters.get(key) || [];
      queue.push(resolve);
      this.waiters.set(key, queue);
    });
  }

  private notifyAvailability(key: string): void {
    const queue = this.waiters.get(key);
    if (queue && queue.length > 0) {
      this.waiters.delete(key);
      for (const resolve of queue) {
        resolve();
      }
    }
    this.onAvailabilityChange?.();
  }

  private log(msg: string): void {
    EmulatorLogger.forEmulator(Emulators.FUNCTIONS).log("DEBUG", `[worker-pool] ${msg}`);
  }
}
