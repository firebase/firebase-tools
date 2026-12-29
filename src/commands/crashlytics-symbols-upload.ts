import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";

import { Command } from "../command";
import { FirebaseError, getErrMsg } from "../error";
import * as utils from "../utils";

import { fetchBuildtoolsJar, runBuildtoolsCommand } from "../crashlytics/buildToolsJarHelper";
import { Options } from "../options";

enum SymbolGenerator {
  breakpad = "breakpad",
  csym = "csym",
}

interface CommandOptions extends Options {
  app?: string;
  generator?: SymbolGenerator;
  dryRun?: boolean;
  breakpadBinary?: string;
}

interface JarOptions {
  app: string;
  generator: SymbolGenerator;
  cachePath: string;
  symbolFile: string;
  generate: boolean;
  breakpadBinary?: string;
}

const SYMBOL_CACHE_ROOT_DIR = process.env.FIREBASE_CRASHLYTICS_CACHE_PATH || os.tmpdir();

export const command = new Command("crashlytics:symbols:upload <symbolFiles...>")
  .description("upload symbols for native code, to symbolicate stack traces")
  .option("--app <appID>", "the app id of your Firebase app")
  .option("--generator [breakpad|csym]", "the symbol generator being used, default is breakpad")
  .option("--dry-run", "generate symbols without uploading them")
  .option(
    "--breakpad-binary <path>",
    "path to a custom Breakpad dump_syms binary to use instead of the bundled binary (only valid with --generator breakpad)",
  )
  .action(async (symbolFiles: string[], options: CommandOptions) => {
    const app = getGoogleAppID(options);
    const generator = getSymbolGenerator(options);
    const breakpadBinary = getBreakpadBinary(options, generator);
    const dryRun = !!options.dryRun;
    const debug = !!options.debug;

    const jarFile = await fetchBuildtoolsJar();

    const jarOptions: JarOptions = {
      app,
      generator,
      cachePath: path.join(
        SYMBOL_CACHE_ROOT_DIR,
        `crashlytics-${randomUUID()}`,
        "nativeSymbols",
        // Windows does not allow ":" in their directory names
        app.replace(/:/g, "-"),
        generator,
      ),
      symbolFile: "",
      generate: true,
      breakpadBinary,
    };

    for (const symbolFile of symbolFiles) {
      utils.logBullet(`Generating symbols for ${symbolFile}`);
      const generateArgs = buildArgs({ ...jarOptions, symbolFile });
      runBuildtoolsCommand(jarFile, generateArgs, debug);
      utils.logBullet(`Generated symbols for ${symbolFile}`);
      utils.logBullet(`Output Path: ${jarOptions.cachePath}`);
    }

    if (dryRun) {
      utils.logBullet("Skipping upload because --dry-run was passed");
      return;
    }

    utils.logBullet(`Uploading all generated symbols...`);
    const uploadArgs = buildArgs({ ...jarOptions, generate: false });
    runBuildtoolsCommand(jarFile, uploadArgs, debug);
    utils.logBullet("Successfully uploaded all symbols");
  });

function getGoogleAppID(options: CommandOptions): string {
  if (!options.app) {
    throw new FirebaseError(
      "set --app <appId> to a valid Firebase application id, e.g. 1:00000000:android:0000000",
    );
  }
  return options.app;
}

function getSymbolGenerator(options: CommandOptions): SymbolGenerator {
  // Default to using BreakPad symbols
  if (!options.generator) {
    return SymbolGenerator.breakpad;
  }
  if (!Object.values(SymbolGenerator).includes(options.generator)) {
    throw new FirebaseError('--symbol-generator should be set to either "breakpad" or "csym"');
  }
  return options.generator;
}

function getBreakpadBinary(
  options: CommandOptions,
  generator: SymbolGenerator,
): string | undefined {
  if (options.breakpadBinary === undefined) {
    return undefined;
  }
  const breakpadBinary = options.breakpadBinary;
  if (!breakpadBinary.trim()) {
    throw new FirebaseError("--breakpad-binary must be a non-empty file path", { exit: 1 });
  }
  if (generator !== SymbolGenerator.breakpad) {
    throw new FirebaseError('--breakpad-binary can only be used with "--generator breakpad"', {
      exit: 1,
    });
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(breakpadBinary);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
    const message =
      code === "ENOENT"
        ? `Breakpad binary not found at "${breakpadBinary}"`
        : `Could not access Breakpad binary at "${breakpadBinary}": ${getErrMsg(err)}`;
    throw new FirebaseError(message, {
      exit: 1,
      original: err instanceof Error ? err : undefined,
    });
  }
  if (!stat.isFile()) {
    throw new FirebaseError(
      `--breakpad-binary must point to a file, got non-file at "${breakpadBinary}"`,
      { exit: 1 },
    );
  }
  if (process.platform !== "win32") {
    try {
      fs.accessSync(breakpadBinary, fs.constants.X_OK);
    } catch (err: unknown) {
      throw new FirebaseError(
        `Breakpad binary at "${breakpadBinary}" is not executable. Run \`chmod +x "${breakpadBinary}"\` or specify an executable binary.`,
        {
          exit: 1,
          original: err instanceof Error ? err : undefined,
        },
      );
    }
  }
  return breakpadBinary;
}

function buildArgs(options: JarOptions): string[] {
  const baseArgs = [
    "-symbolGenerator",
    options.generator,
    "-symbolFileCacheDir",
    options.cachePath,
    "-verbose",
  ];

  if (options.generate) {
    const generateArgs = ["-generateNativeSymbols", "-unstrippedLibrary", options.symbolFile];
    if (options.breakpadBinary) {
      generateArgs.push("-dumpSymsBinary", options.breakpadBinary);
    }
    return baseArgs.concat(generateArgs);
  }

  return baseArgs.concat(["-uploadNativeSymbols", "-googleAppId", options.app]);
}
