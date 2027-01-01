const lsofi = require("lsofi");
import {
  Emulators,
  DownloadableEmulators,
  DownloadableEmulatorCommand,
  DownloadableEmulatorDetails,
  EmulatorDownloadDetails,
  EmulatorUpdateDetails,
} from "./types";
import { Constants } from "./constants";

import { FirebaseError, hasMessage } from "../error";
import * as childProcess from "child_process";
import * as utils from "../utils";
import { EmulatorLogger } from "./emulatorLogger";

import * as clc from "colorette";
import * as fs from "fs-extra";
import * as path from "path";
import * as os from "os";
import { EmulatorRegistry } from "./registry";
import { downloadEmulator } from "../emulator/download";
import { checkJavaMajorVersion, getJavaBinary, hasResolvedJavaBinary } from "./commandUtils";
import * as experiments from "../experiments";
import * as process from "process";
import * as emulatorUpdateDetails from "./downloadableEmulatorInfo.json";

const EMULATOR_INSTANCE_KILL_TIMEOUT = 4000; /* ms */
const LOCAL_CONNECTION_STRING_PREFIX = "--local_connection_string=";

// Mitigates CVE-2026-114938 (HotSpot AVX-512 VBMI Base64 intrinsic bug) on unpatched
// OpenJDK 17.0.6+ runtimes. IgnoreUnrecognizedVMOptions must precede UseAVX=2 so non-x86
// hosts (e.g. ARM64) and non-HotSpot JVMs start cleanly.
const JAVA_DEFENSIVE_ARGS: readonly string[] = ["-XX:+IgnoreUnrecognizedVMOptions", "-XX:UseAVX=2"];

const CACHE_DIR =
  process.env.FIREBASE_EMULATORS_PATH || path.join(os.homedir(), ".cache", "firebase", "emulators");

const EMULATOR_UPDATE_DETAILS: {
  database: EmulatorUpdateDetails;
  firestore: EmulatorUpdateDetails;
  storage: EmulatorUpdateDetails;
  pubsub: EmulatorUpdateDetails;
  ui: {
    main: EmulatorUpdateDetails;
    snapshot: EmulatorUpdateDetails;
  };
  dataconnect: {
    darwin: EmulatorUpdateDetails;
    darwin_arm64: EmulatorUpdateDetails;
    win32: EmulatorUpdateDetails;
    linux: EmulatorUpdateDetails;
  };
} = emulatorUpdateDetails;

/**
 * generate download details for a single emulator, based on the host environment.
 * pulls data from `downloadableEmulatorInfo.json`.
 * @param emulator The name of the downloadable emulator to get details for.
 * @return The download details for the specified emulator.
 */
function generateDownloadDetails(emulator: DownloadableEmulators): EmulatorDownloadDetails {
  const emulatorUiDetails = experiments.isEnabled("emulatoruisnapshot")
    ? EMULATOR_UPDATE_DETAILS.ui.snapshot
    : EMULATOR_UPDATE_DETAILS.ui.main;

  const dataconnectDetails =
    process.platform === "darwin"
      ? process.arch === "arm64"
        ? EMULATOR_UPDATE_DETAILS.dataconnect.darwin_arm64
        : EMULATOR_UPDATE_DETAILS.dataconnect.darwin
      : process.platform === "win32"
        ? EMULATOR_UPDATE_DETAILS.dataconnect.win32
        : EMULATOR_UPDATE_DETAILS.dataconnect.linux;

  let details: EmulatorDownloadDetails;
  const overrideVersion = emulatorVersionOverride(emulator);
  switch (emulator) {
    case "database":
      details = {
        downloadPath: path.join(
          CACHE_DIR,
          EMULATOR_UPDATE_DETAILS.database.downloadPathRelativeToCacheDir,
        ),
        version: EMULATOR_UPDATE_DETAILS.database.version,
        opts: {
          ...EMULATOR_UPDATE_DETAILS.database,
          cacheDir: CACHE_DIR,
          namePrefix: "firebase-database-emulator",
        },
      };
      break;
    case "firestore":
      details = {
        downloadPath: path.join(
          CACHE_DIR,
          EMULATOR_UPDATE_DETAILS.firestore.downloadPathRelativeToCacheDir,
        ),
        version: EMULATOR_UPDATE_DETAILS.firestore.version,
        opts: {
          ...EMULATOR_UPDATE_DETAILS.firestore,
          cacheDir: CACHE_DIR,
          namePrefix: "cloud-firestore-emulator",
        },
      };
      break;
    case "storage":
      details = {
        downloadPath: path.join(
          CACHE_DIR,
          EMULATOR_UPDATE_DETAILS.storage.downloadPathRelativeToCacheDir,
        ),
        version: EMULATOR_UPDATE_DETAILS.storage.version,
        opts: {
          ...EMULATOR_UPDATE_DETAILS.storage,
          cacheDir: CACHE_DIR,
          namePrefix: "cloud-storage-rules-emulator",
        },
      };
      break;
    case "ui":
      details = {
        version: emulatorUiDetails.version,
        downloadPath: path.join(CACHE_DIR, emulatorUiDetails.downloadPathRelativeToCacheDir),
        unzipDir: path.join(CACHE_DIR, `ui-v${emulatorUiDetails.version}`),
        binaryPath: path.join(CACHE_DIR, emulatorUiDetails.binaryPathRelativeToCacheDir!),
        opts: {
          ...emulatorUiDetails,
          cacheDir: CACHE_DIR,
          skipCache: experiments.isEnabled("emulatoruisnapshot"),
          skipChecksumAndSize: experiments.isEnabled("emulatoruisnapshot"),
          namePrefix: "ui",
        },
      };
      break;
    case "pubsub":
      details = {
        downloadPath: path.join(
          CACHE_DIR,
          EMULATOR_UPDATE_DETAILS.pubsub.downloadPathRelativeToCacheDir,
        ),
        version: EMULATOR_UPDATE_DETAILS.pubsub.version,
        unzipDir: path.join(CACHE_DIR, `pubsub-emulator-${EMULATOR_UPDATE_DETAILS.pubsub.version}`),
        binaryPath: path.join(
          CACHE_DIR,
          EMULATOR_UPDATE_DETAILS.pubsub.binaryPathRelativeToCacheDir!,
        ),
        opts: {
          ...EMULATOR_UPDATE_DETAILS.pubsub,
          cacheDir: CACHE_DIR,
          namePrefix: "pubsub-emulator",
        },
      };
      break;
    case "dataconnect":
      details = {
        downloadPath: path.join(CACHE_DIR, dataconnectDetails.downloadPathRelativeToCacheDir),
        version: dataconnectDetails.version,
        binaryPath: path.join(CACHE_DIR, dataconnectDetails.downloadPathRelativeToCacheDir),
        opts: {
          ...dataconnectDetails,
          cacheDir: CACHE_DIR,
          skipChecksumAndSize: false,
          namePrefix: "dataconnect-emulator",
          auth: false,
        },
      };
      break;
    default:
      throw new Error(`Invalid downloadable emulator: ${emulator}`);
  }

  if (overrideVersion && overrideVersion !== details.version) {
    const oldVersion = details.version;
    const replaceVersion = (s: string) => s.split(oldVersion).join(overrideVersion);

    details.version = overrideVersion;
    details.downloadPath = replaceVersion(details.downloadPath);
    if (details.unzipDir) {
      details.unzipDir = replaceVersion(details.unzipDir);
    }
    if (details.binaryPath) {
      details.binaryPath = replaceVersion(details.binaryPath);
    }

    details.opts.remoteUrl = replaceVersion(details.opts.remoteUrl);
    details.opts.skipChecksumAndSize = true;
  }

  return details;
}

const EmulatorDetails: { [s in DownloadableEmulators]: DownloadableEmulatorDetails } = {
  database: {
    name: Emulators.DATABASE,
    instance: null,
    stdout: null,
  },
  firestore: {
    name: Emulators.FIRESTORE,
    instance: null,
    stdout: null,
  },
  storage: {
    name: Emulators.STORAGE,
    instance: null,
    stdout: null,
  },
  pubsub: {
    name: Emulators.PUBSUB,
    instance: null,
    stdout: null,
  },
  ui: {
    name: Emulators.UI,
    instance: null,
    stdout: null,
  },
  dataconnect: {
    name: Emulators.DATACONNECT,
    instance: null,
    stdout: null,
  },
};

const Commands: { [s in DownloadableEmulators]: DownloadableEmulatorCommand } = {
  database: {
    binary: "java",
    args: [...JAVA_DEFENSIVE_ARGS, "-Duser.language=en", "-jar", getExecPath(Emulators.DATABASE)],
    optionalArgs: [
      "port",
      "host",
      "functions_emulator_port",
      "functions_emulator_host",
      "single_project_mode",
    ],
    joinArgs: false,
    shell: false,
  },
  firestore: {
    binary: "java",
    args: [
      ...JAVA_DEFENSIVE_ARGS,
      "-Dgoogle.cloud_firestore.debug_log_level=FINE",
      "-Duser.language=en",
      "-jar",
      getExecPath(Emulators.FIRESTORE),
    ],
    optionalArgs: [
      "port",
      "webchannel_port",
      "host",
      "rules",
      "websocket_port",
      "database-edition",
      "functions_emulator",
      "seed_from_export",
      "project_id",
      "single_project_mode",
      // TODO(christhompson) Re-enable after firestore accepts this flag.
      // "single_project_mode_error",
    ],
    joinArgs: false,
    shell: false,
  },
  storage: {
    // This is for the Storage Emulator rules runtime, which is started
    // separately in ./storage/runtime.ts (not via the start function below).
    binary: "java",
    args: [
      ...JAVA_DEFENSIVE_ARGS,
      "-Djava.security.manager=disallow",
      // Required for rules error/warning messages, which are in English only.
      // Attempts to fetch the messages in another language leads to crashes.
      "-Duser.language=en",
      "-jar",
      getExecPath(Emulators.STORAGE),
      "serve",
    ],
    optionalArgs: [],
    joinArgs: false,
    shell: false,
  },
  pubsub: {
    binary: `${getExecPath(Emulators.PUBSUB)!}`,
    args: [],
    optionalArgs: ["port", "host"],
    joinArgs: true,
    shell: true,
  },
  ui: {
    binary: "",
    args: [],
    optionalArgs: [],
    joinArgs: false,
    shell: false,
  },
  dataconnect: {
    binary: `${getExecPath(Emulators.DATACONNECT)}`,
    args: ["--logtostderr", "-v=2", "dev"],
    optionalArgs: [
      "listen",
      "config_dir",
      "local_connection_string",
      "enable_output_schema_extensions",
      "enable_output_generated_sdk",
      "eventarc_emulator",
      // Additional flags that CLI shouldn't pass:
      // rpc_retry_count,
      // resolvers_emulator,
    ],
    joinArgs: true,
    shell: false,
  },
};

function getExecPath(name: DownloadableEmulators): string {
  const details = getDownloadDetails(name);
  return details.binaryPath || details.downloadPath;
}

function getPubsubJarPath(): string {
  const details = getDownloadDetails(Emulators.PUBSUB);
  return path.join(
    details.unzipDir || "",
    "pubsub-emulator",
    "lib",
    `cloud-pubsub-emulator-${details.version}-all.jar`,
  );
}

function splitEnvOpts(value: string | undefined): string[] {
  const trimmed = value?.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

/**
 * @param name
 */
export function getLogFileName(name: string): string {
  return `${name}-debug.log`;
}

/**
 * Get a command to start the an emulator.
 * @param emulator - string identifier for the emulator to start.
 * @param args - map<string,string> of addittional args
 */
export function _getCommand(
  emulator: DownloadableEmulators,
  args: { [s: string]: any },
): DownloadableEmulatorCommand {
  const baseCmd = Commands[emulator];
  const defaultPort = Constants.getDefaultPort(emulator);
  if (!args.port) {
    args.port = defaultPort;
  }

  const useDirectPubsubJarOnWindows =
    emulator === Emulators.PUBSUB && utils.IS_WINDOWS && !process.env.PUBSUB_EMULATOR_BINARY_PATH;

  const cmdLineArgs = useDirectPubsubJarOnWindows
    ? [
        ...JAVA_DEFENSIVE_ARGS,
        "-Duser.language=en",
        ...splitEnvOpts(process.env.JAVA_OPTS),
        ...splitEnvOpts(process.env.CLOUD_PUBSUB_EMULATOR_OPTS),
        "-jar",
        getPubsubJarPath(),
      ]
    : baseCmd.args.slice();

  if (
    baseCmd.binary === "java" &&
    utils.isRunningInWSL() &&
    (!args.host || !args.host.includes(":"))
  ) {
    // HACK(https://github.com/firebase/firebase-tools-ui/issues/332): Force
    // Java to use IPv4 sockets in WSL (unless IPv6 address explicitly used).
    // Otherwise, Java will open a tcp6 socket (even if IPv4 address is used),
    // which handles both 4/6 on Linux but NOT IPv4 from the host to WSL.
    // This is a hack because it breaks all IPv6 connections as a side effect.
    // See: https://docs.oracle.com/javase/8/docs/api/java/net/doc-files/net-properties.html
    cmdLineArgs.unshift("-Djava.net.preferIPv4Stack=true"); // first argument
  }

  const logger = EmulatorLogger.forEmulator(emulator);
  Object.keys(args).forEach((key) => {
    if (!baseCmd.optionalArgs.includes(key)) {
      logger.log("DEBUG", `Ignoring unsupported arg: ${key}`);
      return;
    }

    const argKey = "--" + key;
    const argVal = args[key];

    if (argVal === undefined) {
      logger.log("DEBUG", `Ignoring empty arg for key: ${key}`);
      return;
    }

    // Sigh ... RTDB emulator needs "--arg val" and PubSub emulator needs "--arg=val"
    if (baseCmd.joinArgs) {
      cmdLineArgs.push(`${argKey}=${argVal}`);
    } else {
      cmdLineArgs.push(argKey, argVal);
    }
  });

  let binary = baseCmd.binary;
  if (baseCmd.binary === "java" || useDirectPubsubJarOnWindows) {
    binary = getJavaBinary();
  } else if (emulator === Emulators.PUBSUB && process.env.PUBSUB_EMULATOR_BINARY_PATH) {
    binary = getExecPath(Emulators.PUBSUB);
  }

  return {
    binary,
    args: cmdLineArgs,
    optionalArgs: baseCmd.optionalArgs,
    joinArgs: baseCmd.joinArgs,
    shell: useDirectPubsubJarOnWindows ? false : baseCmd.shell,
    port: args.port,
  };
}

async function _fatal(emulator: Emulators, errorMsg: string): Promise<void> {
  // if we do not issue a stopAll here and _fatal is called during startup, we could leave emulators running
  // that did start already
  // for example: JAVA_HOME=/does/not/exist firebase emulators:start
  try {
    const logger = EmulatorLogger.forEmulator(emulator);
    logger.logLabeled(
      "WARN",
      emulator,
      `Fatal error occurred: \n   ${errorMsg}, \n   stopping all running emulators`,
    );
    await EmulatorRegistry.stopAll();
  } finally {
    process.exit(1);
  }
}

/**
 * Handle errors in an emulator process.
 */
export async function handleEmulatorProcessError(
  emulator: Emulators,
  err: any,
  port?: number,
): Promise<void> {
  const description = Constants.description(emulator);
  const isJavaBinaryError =
    err.path === "java" ||
    path
      .basename(String(err.path || ""))
      .replace(/\.exe$/i, "")
      .toLowerCase() === "java";
  if (isJavaBinaryError && err.code === "ENOENT") {
    await _fatal(
      emulator,
      `${description} has exited because java is not installed, you can install it from https://openjdk.java.net/install/`,
    );
  } else if (err.code === "EADDRINUSE") {
    const ps = port ? await lsofi(port) : false;
    await _fatal(
      emulator,
      `${description} has exited because its configured port is already in use${
        ps ? ` by process number ${ps}` : ""
      }. Are you running another copy of the emulator suite?`,
    );
  } else {
    await _fatal(emulator, `${description} has exited: ${err}`);
  }
}

/**
 * Do the selected list of emulators depend on the JRE.
 */
export function requiresJava(emulator: Emulators): boolean {
  if (emulator in Commands) {
    return Commands[emulator as keyof typeof Commands].binary === "java";
  }
  return false;
}

async function _runBinary(
  emulator: DownloadableEmulatorDetails,
  command: DownloadableEmulatorCommand,
  extraEnv: Partial<NodeJS.ProcessEnv>,
): Promise<void> {
  return new Promise((resolve) => {
    const logger = EmulatorLogger.forEmulator(emulator.name);
    emulator.stdout = fs.createWriteStream(getLogFileName(emulator.name));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
      if (emulator.name === Emulators.PUBSUB && command.shell) {
        // On POSIX (or when PUBSUB_EMULATOR_BINARY_PATH is set), Pub/Sub launches via its
        // Gradle wrapper script, which expands CLOUD_PUBSUB_EMULATOR_OPTS onto the java CLI.
        const defensiveOpts = JAVA_DEFENSIVE_ARGS.join(" ");
        const existingOpts = env.CLOUD_PUBSUB_EMULATOR_OPTS?.trim();
        env.CLOUD_PUBSUB_EMULATOR_OPTS = existingOpts
          ? `${defensiveOpts} ${existingOpts}`
          : defensiveOpts;
      }
      const opts: childProcess.SpawnOptions = {
        env,
        // `detached` must be true as else a SIGINT (Ctrl-c) will stop the child process before we can handle a
        // graceful shutdown and call `downloadableEmulators.stop(...)` ourselves.
        // Note that it seems to be a problem with gRPC processes for which a fix may be found on the Java side
        // related to this issue: https://github.com/grpc/grpc-java/pull/6512
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      };
      if (command.shell && utils.IS_WINDOWS) {
        opts.shell = true;
        if (command.binary.includes(" ")) {
          command.binary = `"${command.binary}"`;
        }
      }
      emulator.instance = childProcess.spawn(command.binary, command.args, opts);
    } catch (e: any) {
      if (e.code === "EACCES") {
        // Known issue when WSL users don't have java
        // https://github.com/Microsoft/WSL/issues/3886
        logger.logLabeled(
          "WARN",
          emulator.name,
          `Could not spawn child process for emulator, check that java is installed and on your $PATH.`,
        );
      } else if (isIncomaptibleArchError(e)) {
        logger.logLabeled(
          "WARN",
          emulator.name,
          `Unknown system error when starting emulator binary. ` +
            `You may be able to fix this by installing Rosetta: ` +
            `softwareupdate --install-rosetta`,
        );
      }
      // _fatal never rejects because its finally block calls process.exit(1)
      void _fatal(emulator.name, e);
    }

    const description = Constants.description(emulator.name);

    if (emulator.instance == null) {
      logger.logLabeled("WARN", emulator.name, `Could not spawn child process for ${description}.`);
      return;
    }

    logger.logLabeled(
      "BULLET",
      emulator.name,
      `${description} logging to ${clc.bold(getLogFileName(emulator.name))}`,
    );

    emulator.instance.stdout?.on("data", (data) => {
      logger.log("DEBUG", data.toString());
      emulator.stdout.write(data);
    });
    emulator.instance.stderr?.on("data", (data) => {
      logger.log("DEBUG", data.toString());
      emulator.stdout.write(data);

      if (data.toString().includes("java.lang.UnsupportedClassVersionError")) {
        logger.logLabeled(
          "WARN",
          emulator.name,
          "Unsupported java version, make sure java --version reports 1.8 or higher.",
        );
      }

      if (data.toString().includes("address already in use")) {
        const message = `${description} has exited because its configured port ${command.port} is already in use. Are you running another copy of the emulator suite?`;
        logger.logLabeled("ERROR", emulator.name, message);
      }
    });

    emulator.instance.on("error", (err: any) => {
      void handleEmulatorProcessError(emulator.name, err, command.port);
    });

    emulator.instance.once("exit", (code, signal) => {
      if (signal) {
        utils.logWarning(`${description} has exited upon receiving signal: ${signal}`);
      } else if (code && code !== 0 && code !== /* SIGINT */ 130) {
        // _fatal never rejects because its finally block calls process.exit(1)
        void _fatal(emulator.name, `${description} has exited with code: ${code}`);
      }
    });
    resolve();
  });
}

/**
 * @param emulator
 */
export function getDownloadDetails(emulator: DownloadableEmulators): EmulatorDownloadDetails {
  const details = generateDownloadDetails(emulator);
  const pathOverride = process.env[`${emulator.toUpperCase()}_EMULATOR_BINARY_PATH`];
  if (pathOverride) {
    const logger = EmulatorLogger.forEmulator(emulator);
    logger.logLabeled(
      "WARN",
      emulator,
      `Env variable override detected. Using ${emulator} emulator at ${pathOverride}`,
    );
    details.downloadPath = pathOverride;
    details.binaryPath = pathOverride;
    details.localOnly = true;
    fs.chmodSync(pathOverride, 0o755);
  }
  return details;
}

/**
 * @param emulator
 */
export function get(emulator: DownloadableEmulators): DownloadableEmulatorDetails {
  return EmulatorDetails[emulator];
}

/**
 * Returns the PID of the emulator process
 * @param emulator
 */
export function getPID(emulator: DownloadableEmulators): number {
  const emulatorInstance = get(emulator).instance;
  return emulatorInstance && emulatorInstance.pid ? emulatorInstance.pid : 0;
}

/**
 * @param targetName
 */
export async function stop(targetName: DownloadableEmulators): Promise<void> {
  const emulator = get(targetName);
  return new Promise((resolve, reject) => {
    const logger = EmulatorLogger.forEmulator(emulator.name);

    // kill(0) does not end the process, it just checks for existence. See https://man7.org/linux/man-pages/man2/kill.2.html#:~:text=If%20sig%20is%200%2C%20
    if (emulator.instance && emulator.instance.kill(0)) {
      const killTimeout = setTimeout(() => {
        const pid = emulator.instance ? emulator.instance.pid : -1;
        const errorMsg =
          Constants.description(emulator.name) + ": Unable to terminate process (PID=" + pid + ")";
        logger.log("DEBUG", errorMsg);
        reject(new FirebaseError(emulator.name + ": " + errorMsg));
      }, EMULATOR_INSTANCE_KILL_TIMEOUT);
      emulator.instance.once("exit", () => {
        clearTimeout(killTimeout);
        resolve();
      });
      emulator.instance.kill("SIGINT");
    } else {
      resolve();
    }
  });
}

/**
 * @param targetName
 */
export async function downloadIfNecessary(
  targetName: DownloadableEmulators,
): Promise<DownloadableEmulatorCommand> {
  const hasEmulator = fs.existsSync(getExecPath(targetName));

  if (!hasEmulator) {
    await downloadEmulator(targetName);
  }
  return Commands[targetName];
}

/**
 * @param targetName
 * @param args
 * @param extraEnv
 */
export async function start(
  targetName: DownloadableEmulators,
  args: {
    auto_download?: boolean;
    port?: number;
    host?: string;
    [k: string]: any;
  },
  extraEnv: Partial<NodeJS.ProcessEnv> = {},
): Promise<void> {
  const downloadDetails = getDownloadDetails(targetName);
  const emulator = get(targetName);
  const hasEmulator = fs.existsSync(getExecPath(targetName));
  const logger = EmulatorLogger.forEmulator(targetName);
  if (!hasEmulator || downloadDetails.opts.skipCache) {
    if (args.auto_download) {
      if (process.env.CI) {
        utils.logWarning(
          `It appears you are running in a CI environment. You can avoid downloading the ${Constants.description(
            targetName,
          )} repeatedly by caching the ${downloadDetails.opts.cacheDir} directory.`,
        );
      }

      await downloadEmulator(targetName);
    } else {
      utils.logWarning("Setup required, please run: firebase setup:emulators:" + targetName);
      throw new FirebaseError("emulator not found");
    }
  }

  if (
    targetName === Emulators.PUBSUB &&
    utils.IS_WINDOWS &&
    !process.env.PUBSUB_EMULATOR_BINARY_PATH &&
    !hasResolvedJavaBinary()
  ) {
    // Pub/Sub is compiled for Java 11+, so it does not enforce MIN_SUPPORTED_JAVA_MAJOR_VERSION (21)
    // via `requiresJava()`, but we still resolve `<java.home>\bin\java.exe` on Windows when starting
    // Pub/Sub standalone so `_getCommand` bypasses any `PATH` wrapper shim.
    await checkJavaMajorVersion().catch((err: unknown) => {
      logger.log("DEBUG", `Failed to resolve Java binary for Pub/Sub emulator: ${String(err)}`);
    });
  }

  const command = _getCommand(targetName, args);

  logger.log(
    "DEBUG",
    `Starting ${Constants.description(targetName)} with command ${JSON.stringify(redactCommandForLog(command))}`,
  );
  return _runBinary(emulator, command, extraEnv);
}

/**
 * Redacts userinfo and query `password` credentials from a Postgres connection URL for logging.
 */
export function redactPostgresUrl(url: URL): string {
  const redacted = new URL(url.toString());
  if (redacted.password) {
    redacted.password = "REDACTED";
  }
  if (redacted.searchParams.has("password")) {
    redacted.searchParams.set("password", "REDACTED");
  }
  return redacted.toString();
}

function redactCommandForLog(command: DownloadableEmulatorCommand): DownloadableEmulatorCommand {
  return {
    ...command,
    args: command.args.map((arg) => {
      if (typeof arg !== "string" || !arg.startsWith(LOCAL_CONNECTION_STRING_PREFIX)) {
        return arg;
      }
      const raw = arg.slice(LOCAL_CONNECTION_STRING_PREFIX.length);
      try {
        return `${LOCAL_CONNECTION_STRING_PREFIX}${redactPostgresUrl(new URL(raw))}`;
      } catch {
        return `${LOCAL_CONNECTION_STRING_PREFIX}REDACTED`;
      }
    }),
  };
}

/**
 *
 */
export function isIncomaptibleArchError(err: unknown): boolean {
  return (
    hasMessage(err) && err.message.includes("Unknown system error") && process.platform === "darwin"
  );
}

/**
 *
 */
export function emulatorVersionOverride(emulator: DownloadableEmulators) {
  return process.env[`${emulator.toUpperCase()}_EMULATOR_VERSION`];
}
