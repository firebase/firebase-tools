import * as os from "os";
import * as fs from "fs";
import * as path from "path";
import * as portfinder from "portfinder";
import * as semver from "semver";
import * as spawn from "cross-spawn";
import { ChildProcess } from "child_process";

import { FirebaseError, getErrMsg } from "../../../../error";
import { getRuntimeChoice } from "./parseRuntimeAndValidateSDK";
import { logger } from "../../../../logger";
import {
  logLabeledBullet,
  logLabeledSuccess,
  logLabeledWarning,
  randomInt,
} from "../../../../utils";
import * as backend from "../../backend";
import * as build from "../../build";
import * as discovery from "../discovery";
import { DelegateContext } from "..";
import * as supported from "../supported";
import * as validate from "./validate";
import * as versioning from "./versioning";

import { fileExistsSync } from "../../../../fsutils";

/** A running function discovery server. */
interface AdminServer {
  /** Shuts the server down. Safe to call after it has already exited. */
  kill: () => Promise<void>;
  /** See discovery.WatchedProcess.serverExited. */
  serverExited: Promise<never>;
}

/**
 *
 */
export async function tryCreateDelegate(context: DelegateContext): Promise<Delegate | undefined> {
  const packageJsonPath = path.join(context.sourceDir, "package.json");

  try {
    await fs.promises.access(packageJsonPath);
  } catch {
    logger.debug("Customer code is not Node");
    return undefined;
  }

  // Check what runtime to use, first in firebase.json, then in 'engines' field.
  // TODO: This method loads the Functions SDK version which is then manually loaded elsewhere.
  // We should find a way to refactor this code so we're not repeatedly invoking node.
  const runtime = getRuntimeChoice(context.sourceDir, context.runtime);

  if (!supported.runtimeIsLanguage(runtime, "nodejs")) {
    logger.debug(
      "Customer has a package.json but did not get a nodejs runtime. This should not happen",
    );
    throw new FirebaseError(`Unexpected runtime ${runtime}`);
  }

  return new Delegate(context.projectId, context.projectDir, context.sourceDir, runtime);
}

type SdkPackageJson = { name?: string; bin?: string | Record<string, string> };

/** @internal */
export function findSdkBinEntry(sdkPath: string): string | undefined {
  for (
    let dir = path.dirname(sdkPath);
    path.basename(dir) !== "node_modules" && path.dirname(dir) !== dir;
    dir = path.dirname(dir)
  ) {
    const packageJsonPath = path.join(dir, "package.json");
    if (!fileExistsSync(packageJsonPath)) {
      continue;
    }
    let pkg: SdkPackageJson | null;
    try {
      pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as SdkPackageJson | null;
    } catch (err: unknown) {
      logger.debug(`Failed to read ${packageJsonPath}: ${getErrMsg(err)}`);
      continue;
    }
    if (pkg?.name !== "firebase-functions") {
      continue;
    }
    const entry = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["firebase-functions"];
    if (typeof entry !== "string" || !entry) {
      return undefined;
    }
    const binEntry = path.join(dir, entry);
    return fileExistsSync(binEntry) ? binEntry : undefined;
  }
  return undefined;
}

// TODO(inlined): Consider moving contents in parseRuntimeAndValidateSDK and validate around.
// Those two files are currently pretty coupled (e.g. they borrow error messages from each other)
// and both files load package.json. Maybe the delegate should be constructed with a package.json and
// that can be passed to both methods.
export class Delegate {
  public readonly language = "nodejs";

  constructor(
    private readonly projectId: string,
    private readonly projectDir: string,
    private readonly sourceDir: string,
    public readonly runtime: supported.Runtime,
  ) {}

  // Using a caching interface because we (may/will) eventually depend on the SDK version
  // to decide whether to use the JS export method of discovery or the HTTP container contract
  // method of discovery.
  _sdkVersion: string | undefined = undefined;
  get sdkVersion(): string {
    if (this._sdkVersion === undefined) {
      this._sdkVersion = versioning.getFunctionsSDKVersion(this.sourceDir) || "";
    }
    return this._sdkVersion;
  }

  _bin = "";
  get bin(): string {
    if (this._bin === "") {
      this._bin = this.getNodeBinary();
    }
    return this._bin;
  }

  getNodeBinary(): string {
    const requestedVersion = semver.coerce(this.runtime);
    if (!requestedVersion) {
      throw new FirebaseError(
        `Could not determine version of the requested runtime: ${this.runtime}`,
      );
    }
    const hostVersion = process.versions.node;

    const localNodePath = path.join(this.sourceDir, "node_modules/node");
    const localNodeVersion = versioning.findModuleVersion("node", localNodePath);

    if (localNodeVersion) {
      if (semver.major(requestedVersion) === semver.major(localNodeVersion)) {
        logLabeledSuccess(
          "functions",
          `Using node@${semver.major(localNodeVersion)} from local cache.`,
        );
        return localNodePath;
      }
    }

    if (semver.major(requestedVersion) === semver.major(hostVersion)) {
      logLabeledSuccess("functions", `Using node@${semver.major(hostVersion)} from host.`);
      return process.execPath;
    }

    if (!process.env.FIREPIT_VERSION) {
      logLabeledWarning(
        "functions",
        `Your requested "node" version "${semver.major(
          requestedVersion,
        )}" doesn't match your global version "${semver.major(
          hostVersion,
        )}". Using node@${semver.major(hostVersion)} from host.`,
      );
      return process.execPath;
    }

    // Otherwise we'll warn and use the version that is currently running this process.
    logLabeledWarning(
      "functions",
      `You've requested "node" version "${semver.major(
        requestedVersion,
      )}", but the standalone Firebase CLI comes with bundled Node "${semver.major(hostVersion)}".`,
    );
    logLabeledSuccess(
      "functions",
      `To use a different Node.js version, consider removing the standalone Firebase CLI and switching to "firebase-tools" on npm.`,
    );
    return process.execPath;
  }

  validate(): Promise<void> {
    versioning.checkFunctionsSDKVersion(this.sdkVersion);

    const relativeDir = path.relative(this.projectDir, this.sourceDir);
    validate.packageJsonIsValid(relativeDir, this.sourceDir, this.projectDir);

    return Promise.resolve();
  }

  async build(): Promise<void> {
    // TODO: consider running npm build or tsc. This is currently redundant with predeploy hooks,
    // so we would need to detect and notify users that they can just use idiomatic options instead.
  }

  watch(): Promise<() => Promise<void>> {
    // TODO: consider running npm run watch if it is defined or tsc watch when tsconfig.json is present.
    return Promise.resolve(() => Promise.resolve());
  }

  private findFunctionsBinary(): string[] {
    // Location of the binary included in the Firebase Functions SDK
    // differs depending on the developer's setup and choice of package manager.
    //
    // We'll try few routes in the following order:
    //
    //   1. $SOURCE_DIR/node_modules/.bin/firebase-functions
    //   2. $PROJECT_DIR/node_modules/.bin/firebase-functions
    //   3. node_modules closest to the resolved path ${require.resolve("firebase-functions")}
    //   4. (2) but ignore .pnpm directory
    //   5. the SDK package.json `bin` entry, run with `this.bin`
    //
    // (1) works for most package managers (npm, yarn[no-hoist]).
    // (2) works for some monorepo setup.
    // (3) handles cases where developer prefers monorepo setup or bundled function code.
    // (4) handles issue with some .pnpm setup (see https://github.com/firebase/firebase-tools/issues/5517)
    // (5) handles Bun on Windows and other layouts without a .bin/firebase-functions shim.
    const sourceNodeModulesPath = path.join(this.sourceDir, "node_modules");
    const projectNodeModulesPath = path.join(this.projectDir, "node_modules");
    const sdkPath = require.resolve("firebase-functions", { paths: [this.sourceDir] });
    const sdkNodeModulesPath = sdkPath.substring(0, sdkPath.lastIndexOf("node_modules") + 12);
    const ignorePnpmModulesPath = sdkNodeModulesPath.replace(/\/\.pnpm\/.*/, "");

    for (const nodeModulesPath of [
      sourceNodeModulesPath,
      projectNodeModulesPath,
      sdkNodeModulesPath,
      ignorePnpmModulesPath,
    ]) {
      const binPath = path.join(nodeModulesPath, ".bin", "firebase-functions");
      if (fileExistsSync(binPath)) {
        logger.debug(`Found firebase-functions binary at '${binPath}'`);
        return [binPath];
      }
    }

    const binEntry = findSdkBinEntry(sdkPath);
    if (binEntry) {
      logger.debug(`Found firebase-functions bin entry at '${binEntry}'`);
      return [this.bin, binEntry];
    }

    throw new FirebaseError(
      "Failed to find location of Firebase Functions SDK. " +
        "Please file a bug on Github (https://github.com/firebase/firebase-tools/).",
    );
  }

  private spawnFunctionsProcess(
    config: backend.RuntimeConfigValues,
    envs: backend.EnvironmentVariables,
  ): ChildProcess {
    const env: NodeJS.ProcessEnv = {
      ...envs,
      FUNCTIONS_CONTROL_API: "true",
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      NODE_ENV: process.env.NODE_ENV,
      // Web Frameworks fails without this environment variable
      __FIREBASE_FRAMEWORKS_ENTRY__: process.env.__FIREBASE_FRAMEWORKS_ENTRY__,
    };
    // Defensive check: config may come from external sources (e.g., API responses)
    // and could be null/undefined despite TypeScript types
    if (Object.keys(config || {}).length) {
      env.CLOUD_RUNTIME_CONFIG = JSON.stringify(config);
    }

    const [command, ...args] = this.findFunctionsBinary();
    const childProcess = spawn(command, [...args, this.sourceDir], {
      env,
      cwd: this.sourceDir,
      stdio: [/* stdin=*/ "ignore", /* stdout=*/ "pipe", /* stderr=*/ "pipe"],
    });

    childProcess.stdout?.on("data", (chunk: Buffer) => {
      logger.info(chunk.toString("utf8"));
    });

    childProcess.stderr?.on("data", (chunk: Buffer) => {
      logger.error(chunk.toString("utf8"));
    });

    return childProcess;
  }

  /**
   * Executes the admin binary for file-based function discovery.
   * Sets the FUNCTIONS_MANIFEST_OUTPUT_PATH environment variable to tell
   * the SDK where to write the functions.yaml manifest file.
   */
  execAdmin(
    config: backend.RuntimeConfigValues,
    envs: backend.EnvironmentVariables,
    manifestPath: string,
  ): ChildProcess {
    return this.spawnFunctionsProcess(config, {
      ...envs,
      FUNCTIONS_MANIFEST_OUTPUT_PATH: manifestPath,
    });
  }

  serveAdmin(
    config: backend.RuntimeConfigValues,
    envs: backend.EnvironmentVariables,
    port: string,
  ): Promise<AdminServer> {
    const childProcess = this.spawnFunctionsProcess(config, { ...envs, PORT: port });
    const watched = discovery.watchDiscoveryProcess(childProcess);

    const kill = async (): Promise<void> => {
      watched.disarm();
      if (watched.hasEnded()) {
        return;
      }
      try {
        await fetch(`http://localhost:${port}/__/quitquitquit`);
      } catch (e) {
        logger.debug("Failed to call quitquitquit. This often means the server failed to start", e);
      }
      const killTimer = setTimeout(() => {
        if (!childProcess.killed) {
          childProcess.kill("SIGKILL");
        }
      }, 10_000);
      try {
        // Deliberately never rejects: this runs in discoverBuild's finally, where
        // throwing would replace whatever discovery failed with.
        await watched.ended;
      } finally {
        clearTimeout(killTimer);
      }
    };

    return Promise.resolve({ kill, serverExited: watched.serverExited });
  }

  // eslint-disable-next-line require-await
  async discoverBuild(
    config: backend.RuntimeConfigValues,
    env: backend.EnvironmentVariables,
  ): Promise<build.Build> {
    if (this.sdkVersion === versioning.FUNCTIONS_SDK_DEV_VERSION) {
      logger.debug("Skipping check for MIN_FUNCTIONS_SDK_VERSION for local development version.");
    } else if (semver.valid(this.sdkVersion)) {
      if (semver.lt(this.sdkVersion, versioning.MIN_FUNCTIONS_SDK_VERSION)) {
        throw new FirebaseError(
          `You are using an old version of firebase-functions SDK (${this.sdkVersion}). ` +
            `Please update firebase-functions SDK to >=${versioning.MIN_FUNCTIONS_SDK_VERSION}`,
        );
      }
      // Perform a check for the minimum SDK version that added annotation support for the `Build.extensions` property
      // and log to the user explaining why they need to upgrade their version.
      if (
        semver.lt(this.sdkVersion, versioning.MIN_FUNCTIONS_SDK_VERSION_FOR_EXTENSIONS_FEATURES)
      ) {
        logLabeledBullet(
          "functions",
          `You are using a version of firebase-functions SDK (${this.sdkVersion}) that does not have support for the newest Firebase Extensions features. ` +
            `Please update firebase-functions SDK to >=${versioning.MIN_FUNCTIONS_SDK_VERSION_FOR_EXTENSIONS_FEATURES} to use them correctly`,
        );
      }
    } else {
      logger.debug(`Could not parse firebase-functions version '${this.sdkVersion}' into semver.`);
    }
    let discovered = await discovery.detectFromYaml(this.sourceDir, this.projectId, this.runtime);
    if (!discovered) {
      const discoveryPath = process.env.FIREBASE_FUNCTIONS_DISCOVERY_OUTPUT_PATH;
      if (!discoveryPath) {
        // HTTP-based discovery (default)
        const basePort = 8000 + randomInt(0, 1000); // Add a jitter to reduce likelihood of race condition
        const port = await portfinder.getPortPromise({ port: basePort });
        const { kill, serverExited } = await this.serveAdmin(config, env, port.toString());
        try {
          discovered = await discovery.detectFromPort(
            port,
            this.projectId,
            this.runtime,
            undefined,
            undefined,
            serverExited,
          );
        } finally {
          await kill();
        }
      } else if (discoveryPath === "true") {
        // File-based discovery with auto-generated temp directory
        const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "firebase-discovery-"));
        const manifestPath = path.join(tempDir, "functions.yaml");
        logger.debug(`Writing functions discovery manifest to temporary file ${manifestPath}`);
        const childProcess = this.execAdmin(config, env, manifestPath);
        discovered = await discovery.detectFromOutputPath(
          childProcess,
          manifestPath,
          this.projectId,
          this.runtime,
        );
      } else {
        // File-based discovery with user-specified directory
        const manifestPath = path.join(discoveryPath, "functions.yaml");
        logger.debug(`Writing functions discovery manifest to ${manifestPath}`);
        const childProcess = this.execAdmin(config, env, manifestPath);
        discovered = await discovery.detectFromOutputPath(
          childProcess,
          manifestPath,
          this.projectId,
          this.runtime,
        );
      }
    }
    return discovered;
  }
}
