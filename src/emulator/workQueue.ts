import * as utils from "../utils";
import { FirebaseError } from "../error";

import { EmulatorLogger } from "./emulatorLogger";
import { Emulators, FunctionsExecutionMode } from "./types";

export type Work = {
  type?: string;
  canRun?: () => boolean;
  (): Promise<any>;
};

/**
 * Queue for doing async work that can either run all work concurrently
 * or sequentially (FIFO).
 *
 * Errors within work items are not exposed to the caller, they are just
 * logged as debug info. If better error handling is needed attach a catch()
 * callback inside the Work function.
 */
export class WorkQueue {
  private static MAX_PARALLEL_ENV = "FUNCTIONS_EMULATOR_PARALLEL";
  private static DEFAULT_MAX_PARALLEL = Number.parseInt(
    utils.envOverride(WorkQueue.MAX_PARALLEL_ENV, "50"),
  );

  private logger = EmulatorLogger.forEmulator(Emulators.FUNCTIONS);

  private queue: Array<Work> = [];
  private running: Array<string> = [];
  private notifyQueue: () => void = () => {
    // Noop by default, will be set by .start() when queue is empty.
  };
  private notifyWorkFinish: () => void = () => {
    // Noop by default, will be set by .start() when there are too many jobs.
  };
  private stopped = true;

  constructor(
    private mode: FunctionsExecutionMode = FunctionsExecutionMode.AUTO,
    private maxParallelWork: number = WorkQueue.DEFAULT_MAX_PARALLEL,
  ) {
    if (maxParallelWork < 1) {
      throw new FirebaseError(
        `Cannot run Functions emulator with less than 1 parallel worker (${
          WorkQueue.MAX_PARALLEL_ENV
        }=${process.env[WorkQueue.MAX_PARALLEL_ENV]})`,
      );
    }
  }

  /**
   * Submit an entry to the queue and run it according to the WorkMode.
   *
   * Note: make sure start() has been called at some point.
   */
  submit(entry: Work) {
    this.queue.push(entry);
    this.notifyQueue();
    this.logState();
  }

  /**
   * Notify the queue that readiness of queued work may have changed.
   */
  notify(): void {
    this.notifyQueue();
  }

  /**
   * Begin processing work from the queue.
   */
  async start() {
    if (!this.stopped) {
      return;
    }

    this.stopped = false;
    while (!this.stopped) {
      // If we have too many jobs out, wait until something finishes.
      if (this.running.length >= this.maxParallelWork) {
        this.logger.logLabeled(
          "DEBUG",
          "work-queue",
          `waiting for work to finish (running=${this.running})`,
        );
        await new Promise<void>((res) => {
          this.notifyWorkFinish = res;
        });
        continue;
      }

      // If the queue is empty or no queued item can run yet, wait until notified.
      const nextIndex = this.findRunnableIndex();
      if (nextIndex === -1) {
        await new Promise<void>((res) => {
          this.notifyQueue = res;
        });
        continue;
      }

      const workPromise = this.runAt(nextIndex);
      if (this.mode === FunctionsExecutionMode.SEQUENTIAL) {
        await workPromise;
      }
    }
  }

  /**
   * Stop processing work from the queue.
   */
  stop() {
    this.stopped = true;
    this.notifyQueue();
    this.notifyWorkFinish();
  }

  async flush(timeoutMs = 60000) {
    if (!this.isWorking()) {
      return;
    }

    this.logger.logLabeled("BULLET", "functions", "Waiting for all functions to finish...");
    return new Promise<void>((res, rej) => {
      const delta = 100;
      let elapsed = 0;

      const interval = setInterval(() => {
        elapsed += delta;
        if (elapsed >= timeoutMs) {
          rej(new Error(`Functions work queue not empty after ${timeoutMs}ms`));
        }

        if (!this.isWorking()) {
          clearInterval(interval);
          res();
        }
      }, delta);
    });
  }

  getState() {
    return {
      queuedWork: this.queue.map((work) => work.type),
      queueLength: this.queue.length,
      runningWork: this.running,
      workRunningCount: this.running.length,
    };
  }

  private isWorking() {
    const state = this.getState();
    return state.queueLength > 0 || state.workRunningCount > 0;
  }

  private findRunnableIndex(): number {
    return this.queue.findIndex((work) => !work.canRun || work.canRun());
  }

  private async runAt(index: number) {
    const [next] = this.queue.splice(index, 1);
    if (next) {
      this.running.push(next.type || "anonymous");
      this.logState();

      try {
        await next();
      } catch (e: unknown) {
        this.logger.log("DEBUG", e instanceof Error ? e.stack || e.message : String(e));
      } finally {
        const runningIndex = this.running.indexOf(next.type || "anonymous");
        if (runningIndex !== -1) {
          this.running.splice(runningIndex, 1);
        }
        this.notifyWorkFinish();
        this.notifyQueue();
        this.logState();
      }
    }
  }

  private logState() {
    this.logger.logLabeled("DEBUG", "work-queue", JSON.stringify(this.getState()));
  }
}
