/**
 * Please be careful when adding require/imports to this file, it is pulled into functionsEmulatorRuntime
 * which is ran in a separate node process, so it is likely to have unintended side-effects for you.
 *
 * TODO(samstern): Merge this with functionsEmulatorShared
 * TODO(samstern): Audit dependencies of functionsEmulatorShared
 */

import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

const wildcardRegex = new RegExp("{[^/{}]*}");
const wildcardKeyRegex = new RegExp("^{(.+)}$");

export interface ModuleVersion {
  major: number;
  minor: number;
  patch: number;
}

export function extractParamsFromPath(
  wildcardPath: string,
  snapshotPath: string,
): { [key: string]: string } {
  if (!isValidWildcardMatch(wildcardPath, snapshotPath)) {
    return {};
  }

  const wildcardChunks = trimSlashes(wildcardPath).split("/");
  const snapshotChunks = trimSlashes(snapshotPath).split("/");
  return wildcardChunks
    .slice(-snapshotChunks.length)
    .reduce((params: { [key: string]: string }, chunk, index) => {
      const match = wildcardKeyRegex.exec(chunk);
      if (match) {
        const wildcardKey = match[1];
        const potentialWildcardValue = snapshotChunks[index];
        if (!wildcardKeyRegex.exec(potentialWildcardValue)) {
          params[wildcardKey] = potentialWildcardValue;
        }
      }
      return params;
    }, {});
}

export function isValidWildcardMatch(wildcardPath: string, snapshotPath: string): boolean {
  const wildcardChunks = trimSlashes(wildcardPath).split("/");
  const snapshotChunks = trimSlashes(snapshotPath).split("/");

  if (snapshotChunks.length > wildcardChunks.length) {
    return false;
  }

  const mismatchedChunks = wildcardChunks.slice(-snapshotChunks.length).filter((chunk, index) => {
    return !(wildcardRegex.exec(chunk) || chunk === snapshotChunks[index]);
  });

  return mismatchedChunks.length === 0;
}

export function trimSlashes(str: string): string {
  // Removes slashes at the start of the string, end of the string,
  // and any repeated slashes.
  //
  // Ex: trimSlashes("/a//b/") === "a/b"
  return str
    .split("/")
    .filter((c) => c)
    .join("/");
}

/**
 * Parse a runtime string like "nodejs10" or "10" into a single number.
 * Returns undefined if the string does not match the expected pattern.
 */
export function parseRuntimeVersion(runtime?: string): number | undefined {
  if (!runtime) {
    return undefined;
  }

  const runtimeRe = /(nodejs)?([0-9]+)/;
  const match = runtimeRe.exec(runtime);
  if (match) {
    return Number.parseInt(match[2]);
  }

  return undefined;
}

/**
 * Parse a semver version string into parts, filling in 0s where empty.
 */
export function parseVersionString(version?: string): ModuleVersion {
  const parts = (version || "0").split(".");

  // Make sure "parts" always has 3 elements. Extras are ignored.
  parts.push("0");
  parts.push("0");

  return {
    major: parseInt(parts[0], 10),
    minor: parseInt(parts[1], 10),
    patch: parseInt(parts[2], 10),
  };
}

/**
 * Compare two SemVer version strings.
 *
 * Returns:
 *   - Positive number if a is greater.
 *   - Negative number if b is greater.
 *   - Zero if they are the same.
 */
export function compareVersionStrings(a?: string, b?: string) {
  const versionA = parseVersionString(a);
  const versionB = parseVersionString(b);

  if (versionA.major !== versionB.major) {
    return versionA.major - versionB.major;
  }

  if (versionA.minor !== versionB.minor) {
    return versionA.minor - versionB.minor;
  }

  if (versionA.patch !== versionB.patch) {
    return versionA.patch - versionB.patch;
  }

  return 0;
}

/**
 * Check if a url is localhost
 */
export function isLocalHost(href: string): boolean {
  return !!href.match(/^(http(s)?:\/\/)?(localhost|127.0.0.1|\[::1])/);
}

/**
 * Whether Node loads the file at entryPath as an ES module, judged by its extension, the "type"
 * field of the nearest package.json and, when "type" is neither "module" nor "commonjs", its
 * syntax.
 */
function isEsmEntry(entryPath: string): boolean {
  const ext = path.extname(entryPath);
  if (ext === ".mjs") {
    return true;
  }
  if (ext === ".cjs") {
    return false;
  }
  const type = nearestPackageType(path.dirname(entryPath));
  if (type === "module") {
    return true;
  }
  if (type === "commonjs") {
    return false;
  }
  return (ext === ".js" || ext === "") && hasEsmSyntax(entryPath);
}

/**
 * The "type" field of the nearest package.json, "commonjs" if that file cannot be read, or
 * undefined if it has no "type" or there is no package.json.
 */
function nearestPackageType(dir: string): unknown {
  for (;;) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        return (JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { type?: unknown }).type;
      } catch {
        return "commonjs";
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/**
 * Node loads a .js file with no package "type" as an ES module when it does not parse as
 * CommonJS, for example because it uses export or top-level await.
 */
function hasEsmSyntax(filePath: string): boolean {
  try {
    vm.compileFunction(fs.readFileSync(filePath, "utf8"), [
      "exports",
      "require",
      "module",
      "__filename",
      "__dirname",
    ]);
    return false;
  } catch (err: unknown) {
    return err instanceof SyntaxError;
  }
}

/**
 * Whether an ERR_REQUIRE_ASYNC_MODULE error came from requiring the entry itself, rather than from
 * a require() inside a CommonJS entry, which import() would run a second time. Newer Node versions
 * name the module with top-level await on a "Requiring <path>" line. Older ones (before 20.19.5
 * and 22.15.0) do not, so fall back to whether Node loads the entry as an ES module.
 */
export function isAsyncEntryError(err: Error, entryPath: string): boolean {
  const match = /^\s*Requiring (.+?)\s*$/m.exec(err.message);
  return match ? match[1] === entryPath : isEsmEntry(entryPath);
}
