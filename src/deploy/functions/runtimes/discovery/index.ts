import * as fs from "fs";
import * as path from "path";
import * as yaml from "yaml";
import { ChildProcess } from "child_process";

import { logger } from "../../../../logger";
import * as api from "../../../../api";
import * as build from "../../build";
import { Runtime } from "../supported";
import * as v1alpha1 from "./v1alpha1";
import { FirebaseError } from "../../../../error";
import { sleep } from "../../../../utils";

const TIMEOUT_OVERRIDE_ENV_VAR = "FUNCTIONS_DISCOVERY_TIMEOUT";

// How long to wait between polls of the admin server. A tight loop competes for
// CPU with the very process we are waiting on, which on constrained machines is
// enough to cause the timeout it is meant to detect.
const RETRY_DELAY_MS = 100;

// How much of a crashed server's stderr to quote back. The output has already been
// streamed to the user, so only enough to identify the failure is worth repeating.
const STDERR_TAIL_CHARS = 8 * 1024;

/** Whether a fetch error means the server is not listening yet. */
function isStartupError(err: unknown): boolean {
  const e = err as { name?: string; code?: string; cause?: { name?: string; code?: string } };
  const real = e?.cause || e;
  return (
    e?.name === "FetchError" ||
    real?.name === "FetchError" ||
    ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"].includes(real?.code ?? "")
  );
}

export function getFunctionDiscoveryTimeout(): number {
  return +(process.env[TIMEOUT_OVERRIDE_ENV_VAR] || 0) * 1000; /* ms */
}

/** A discovery server process being watched for an early exit. */
export interface WatchedProcess {
  /**
   * Rejects if the process ends before disarm() is called, and otherwise never
   * settles. Discovery races this so that a crash during module load is reported
   * as itself rather than as a timeout.
   */
  serverExited: Promise<never>;
  /** Resolves once the process has ended. Never rejects. */
  ended: Promise<void>;
  /** Whether the process has already ended. */
  hasEnded: () => boolean;
  /** Stops treating an exit as a crash, for once we have asked the server to quit. */
  disarm: () => void;
}

function serverExitedError(
  spawnError: Error | undefined,
  code: number | null,
  signal: NodeJS.Signals | null,
  stderr: string,
): FirebaseError {
  let what: string;
  if (spawnError) {
    what = `The functions process failed to start: ${spawnError.message}`;
  } else if (code === null) {
    what = `The functions process was killed by signal ${String(signal)} before it could be analyzed.`;
  } else {
    what = `The functions process exited with code ${code} before it could be analyzed.`;
  }
  const details = stderr.trim();
  return new FirebaseError(
    `User code failed to load. Cannot determine backend specification. ${what}` +
      (details ? `\n\n${details}` : ""),
    { original: spawnError },
  );
}

/**
 * Watches a discovery server so that a process which dies while loading user code
 * is reported as the crash it is rather than as a timeout.
 *
 * Listeners are attached here, at spawn time, rather than during shutdown: none of
 * these events replay, so a server that died before shutdown began would otherwise
 * leave a listener that can never fire.
 */
export function watchDiscoveryProcess(childProcess: ChildProcess): WatchedProcess {
  // Only the tail is kept. Callers already stream stderr to the user as it arrives,
  // so this copy exists to attach the end of the output to the error.
  let stderr = "";
  childProcess.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_CHARS);
  });

  // A process that fails to spawn emits "error" and then "close", never "exit", and
  // reports its errno as a negative exit code. Only the Error says what went wrong.
  let spawnError: Error | undefined;
  childProcess.once("error", (err) => {
    spawnError = err;
  });

  let ended = false;
  const endedPromise = new Promise<void>((resolve) => {
    const finish = (): void => {
      ended = true;
      resolve();
    };
    // Whichever comes first: "close" can lag "exit" indefinitely when a surviving
    // grandchild still holds the stdio pipes, and shutdown should not wait on that.
    childProcess.once("exit", finish);
    childProcess.once("close", finish);
  });

  let armed = true;
  const serverExited = new Promise<never>((_resolve, reject) => {
    // "close" rather than "exit": it is the only one a failed spawn emits, and it
    // is the one that guarantees stderr has finished arriving.
    childProcess.once("close", (code, signal) => {
      if (!armed) {
        return;
      }
      reject(serverExitedError(spawnError, code, signal, stderr));
    });
  });
  serverExited.catch(() => {
    // Discovery may finish before the server exits and never race this.
  });

  return {
    serverExited,
    ended: endedPromise,
    hasEnded: () => ended,
    disarm: () => {
      armed = false;
    },
  };
}

/**
 * Converts the YAML retrieved from discovery into a Build object for param interpolation.
 */
export function yamlToBuild(
  yaml: any,
  project: string,
  region: string,
  runtime: Runtime,
): build.Build {
  try {
    if (!yaml.specVersion) {
      throw new FirebaseError("Expect manifest yaml to specify a version number");
    }
    if (yaml.specVersion === "v1alpha1") {
      return v1alpha1.buildFromV1Alpha1(yaml, project, region, runtime);
    }
    throw new FirebaseError(
      "It seems you are using a newer SDK than this version of the CLI can handle. Please update your CLI with `npm install -g firebase-tools`",
    );
  } catch (err: any) {
    throw new FirebaseError("Failed to parse build specification", { children: [err] });
  }
}

/**
 * Load a Build from a functions.yaml file.
 */
export async function detectFromYaml(
  directory: string,
  project: string,
  runtime: Runtime,
): Promise<build.Build | undefined> {
  let text: string;
  try {
    text = await fs.promises.readFile(path.join(directory, "functions.yaml"), "utf8");
  } catch (err: any) {
    if (err.code === "ENOENT") {
      logger.debug("Could not find functions.yaml. Must use http discovery");
    } else {
      logger.debug("Unexpected error looking for functions.yaml file:", err);
    }
    return;
  }

  logger.debug("Found functions.yaml. Got spec:", text);
  const parsed = yaml.parse(text);
  return yamlToBuild(parsed, project, api.functionsDefaultRegion(), runtime);
}

/**
 * Load a build from a discovery service.
 */
export async function detectFromPort(
  port: number,
  project: string,
  runtime: Runtime,
  initialDelay = 0,
  timeout = 10_000 /* 10s to boot up */,
  serverExited?: Promise<never>,
): Promise<build.Build> {
  let res: Response;
  const discoveryTimeout = getFunctionDiscoveryTimeout() || timeout;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((resolve, reject) => {
    timer = setTimeout(() => {
      const originalError = "User code failed to load. Cannot determine backend specification.";
      const error = `${originalError} Timeout after ${discoveryTimeout}. See https://firebase.google.com/docs/functions/tips#avoid_deployment_timeouts_during_initialization'`;
      reject(new FirebaseError(error));
    }, discoveryTimeout);
  });

  // A connection refused is ambiguous: the server may still be booting, or it may
  // have died and never be coming back. Racing its exit lets us report the crash
  // instead of blaming a timeout for it.
  const abort: Promise<never>[] = serverExited ? [timedOut, serverExited] : [timedOut];

  try {
    // Initial delay to wait for admin server to boot. Raced so that a timeout
    // shorter than the delay is reported rather than left unhandled.
    if (initialDelay > 0) {
      await Promise.race([sleep(initialDelay), ...abort]);
    }

    const url = `http://127.0.0.1:${port}/__/functions.yaml`;
    while (true) {
      try {
        res = await Promise.race([fetch(url), ...abort]);
        break;
      } catch (err: unknown) {
        // A FirebaseError comes from the timeout or the server exiting. With
        // serverExited, any fetch failure is retried, because a server that dies
        // mid-request hangs up (UND_ERR_SOCKET) and only serverExited can say why.
        // Without it, a server that stays up but keeps hanging up would be polled,
        // re-running user code, until the timeout.
        if (err instanceof FirebaseError) {
          throw err;
        }
        if (!serverExited && !isStartupError(err)) {
          throw err;
        }
        await Promise.race([sleep(RETRY_DELAY_MS), ...abort]);
      }
    }
  } finally {
    clearTimeout(timer);
  }

  if (res.status !== 200) {
    const text = await res.text();
    logger.debug(`Got response code ${res.status}; body ${text}`);
    throw new FirebaseError(
      "Functions codebase could not be analyzed successfully. " +
        "It may have a syntax or runtime error",
    );
  }
  const text = await res.text();
  logger.debug("Got response from /__/functions.yaml", text);

  let parsed: any;
  try {
    parsed = yaml.parse(text);
  } catch (err: any) {
    logger.debug("Failed to parse functions.yaml", err);
    throw new FirebaseError(`Failed to load function definition from source: ${text}`);
  }

  return yamlToBuild(parsed, project, api.functionsDefaultRegion(), runtime);
}

/**
 * Load a build by executing user code that writes a manifest file (dynamic file-based discovery).
 
 * The user code is expected to write functions.yaml to the path specified by FUNCTIONS_MANIFEST_OUTPUT_PATH.
 */
export async function detectFromOutputPath(
  childProcess: ChildProcess,
  manifestPath: string,
  project: string,
  runtime: Runtime,
  timeout = 10_000,
): Promise<build.Build> {
  return new Promise((resolve, reject) => {
    let stderrBuffer = "";
    let resolved = false;

    const discoveryTimeout = getFunctionDiscoveryTimeout() || timeout;
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        reject(
          new FirebaseError(
            `User code failed to load. Cannot determine backend specification. Timeout after ${discoveryTimeout}ms`,
          ),
        );
      }
    }, discoveryTimeout);

    childProcess.stderr?.on("data", (chunk: Buffer) => {
      stderrBuffer += chunk.toString();
    });

    const onExit = async (code: number | null): Promise<void> => {
      if (!resolved) {
        clearTimeout(timer);
        resolved = true;

        if (code !== 0 && code !== null) {
          const errorMessage = stderrBuffer.trim() ?? `Discovery process exited with code ${code}`;
          reject(
            new FirebaseError(
              `User code failed to load. Cannot determine backend specification.\n${errorMessage}`,
            ),
          );
        } else {
          try {
            const manifestContent = await fs.promises.readFile(manifestPath, "utf8");
            const parsed = yaml.parse(manifestContent);
            resolve(yamlToBuild(parsed, project, api.functionsDefaultRegion(), runtime));
          } catch (err: any) {
            if (err.code === "ENOENT") {
              reject(
                new FirebaseError(
                  `Discovery process completed but no function manifest was found at ${manifestPath}`,
                ),
              );
            } else {
              reject(new FirebaseError(`Failed to read or parse manifest file: ${err.message}`));
            }
          }
        }
      }
    };

    // onExit catches and routes all outcomes and errors to resolve or reject
    childProcess.on("exit", (code: number | null) => {
      void onExit(code);
    });

    childProcess.on("error", (err: Error) => {
      if (!resolved) {
        clearTimeout(timer);
        resolved = true;
        reject(new FirebaseError(`Discovery process failed: ${err.message}`));
      }
    });
  });
}
