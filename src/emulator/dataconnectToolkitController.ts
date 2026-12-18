import { EmulatorInfo, Emulators } from "./types";
import { FirebaseError } from "../error";
import * as portUtils from "./portUtils";
import { connectableHostname } from "../utils";
import { DataConnectEmulator, DataConnectEmulatorArgs } from "./dataconnectEmulator";
import { get, getDownloadDetails } from "./downloadableEmulators";

const name = "SQL Connect Toolkit";
/**
 * Static controller for the VSCode SQL Connect Toolkit
 */
export class DataConnectToolkitController {
  static instance: DataConnectEmulator | undefined;
  static isRunning = false;
  private static startGeneration = 0;
  private static unexpectedExitListeners = new Set<() => void>();

  static onUnexpectedExit(listener: () => void): () => void {
    this.unexpectedExitListeners.add(listener);
    return () => {
      this.unexpectedExitListeners.delete(listener);
    };
  }

  static async start(args: DataConnectEmulatorArgs): Promise<void> {
    if (this.isRunning || this.instance) {
      throw new FirebaseError(`${name} is already running!`, {});
    }
    const gen = ++this.startGeneration;
    const instance = new DataConnectEmulator(args);
    this.instance = instance;

    // must be before we start as else on a quick 'Ctrl-C' after starting we could skip this emulator in cleanShutdown
    this.isRunning = true;

    try {
      // Start the emulator and wait for it to grab its assigned port.
      await instance.start();
      if (this.startGeneration !== gen || this.instance !== instance) {
        await instance.stop().catch(() => {
          // Ignore cleanup failure after a concurrent stop/restart.
        });
        throw new FirebaseError(`${name} startup was cancelled.`);
      }
      const info = instance.getInfo();
      const child = get(Emulators.DATACONNECT)?.instance;
      if (child) {
        const cleanupDeadProcess = (notifyUnexpected: boolean): void => {
          if (this.instance !== instance) {
            return;
          }
          const wasUnexpected = notifyUnexpected && this.startGeneration === gen;
          this.instance = undefined;
          this.isRunning = false;
          if (wasUnexpected) {
            for (const listener of Array.from(this.unexpectedExitListeners)) {
              try {
                listener();
              } catch {
                // Isolate listener failures from process state cleanup.
              }
            }
          }
        };
        let rejectOnEarlyExit: ((err: Error) => void) | undefined;
        const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
          cleanupDeadProcess(false);
          rejectOnEarlyExit?.(
            new FirebaseError(
              `${name} exited unexpectedly during startup (${signal ?? `code ${String(code)}`}).`,
            ),
          );
        };
        const onEarlyError = (err: Error): void => {
          cleanupDeadProcess(false);
          rejectOnEarlyExit?.(err);
        };
        child.once("exit", onEarlyExit);
        child.once("error", onEarlyError);
        try {
          await Promise.race([
            portUtils.waitForPortUsed(info.port, connectableHostname(info.host), info.timeout),
            new Promise<never>((_, reject) => {
              rejectOnEarlyExit = reject;
            }),
          ]);
        } finally {
          child.removeListener("exit", onEarlyExit);
          child.removeListener("error", onEarlyError);
          rejectOnEarlyExit = undefined;
        }
        if (this.startGeneration !== gen || this.instance !== instance) {
          await instance.stop().catch(() => {
            // Ignore cleanup failure after a concurrent stop/restart.
          });
          throw new FirebaseError(`${name} startup was cancelled.`);
        }
        // Keep exit/error cleanup active after startup in case the child crashes later.
        const onPostStartExit = (): void => cleanupDeadProcess(true);
        child.once("exit", onPostStartExit);
        child.once("error", onPostStartExit);
      } else {
        await portUtils.waitForPortUsed(info.port, connectableHostname(info.host), info.timeout);
        if (this.startGeneration !== gen || this.instance !== instance) {
          await instance.stop().catch(() => {
            // Ignore cleanup failure after a concurrent stop/restart.
          });
          throw new FirebaseError(`${name} startup was cancelled.`);
        }
      }
    } catch (e) {
      await this.stop().catch(() => {
        // Ignore cleanup failures so the original startup error propagates.
      });
      throw e;
    }
  }

  static async stop(): Promise<void> {
    this.startGeneration++;
    if (!this.isRunning && !this.instance) {
      return;
    }

    const instance = this.instance;
    try {
      await instance?.stop();
    } catch (e: any) {
      throw new FirebaseError(`SQL Connect Toolkit failed to stop with error: ${e}`);
    } finally {
      this.instance = undefined;
      this.isRunning = false;
    }
  }

  static getVersion(): string {
    return getDownloadDetails(Emulators.DATACONNECT).version;
  }

  /**
   * Get information about an emulator.
   */
  static getInfo(): EmulatorInfo | undefined {
    return this.instance?.getInfo();
  }

  static getUrl(): string {
    const info = this.instance?.getInfo();
    if (!info) {
      throw new FirebaseError(`${name} is not running!`);
    }

    // handle ipv6
    if (info.host.includes(":")) {
      return `http://[${info.host}]:${info.port}`;
    }
    return `http://${info.host}:${info.port}`;
  }
}
