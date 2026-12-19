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
const REQUIRE_ESM_PREFIX = "require() of ES Module ";
const LEGACY_REQUIRE_ESM_PREFIX = "Must use import to load ES Module: ";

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

function safeRealpath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function matchesEntryPath(lineAfterPrefix: string, entryPath: string, realEntry: string): boolean {
  for (const candidate of [entryPath, realEntry]) {
    if (
      lineAfterPrefix === candidate ||
      lineAfterPrefix.startsWith(`${candidate} `) ||
      lineAfterPrefix.startsWith(`${candidate}\r`)
    ) {
      return true;
    }
  }
  return false;
}

function nearestPackageType(dir: string): unknown {
  let current = dir;
  for (;;) {
    const pkgPath = path.join(current, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { type?: unknown };
        return parsed.type;
      } catch {
        return "commonjs";
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function hasEsmSyntax(filePath: string): boolean {
  try {
    const source = fs.readFileSync(filePath, "utf8").replace(/^#![^\r\n]*/, "");
    vm.compileFunction(source, ["exports", "require", "module", "__filename", "__dirname"]);
    return false;
  } catch (err: unknown) {
    return err instanceof SyntaxError;
  }
}

function isEsmEntry(entryPath: string): boolean {
  const ext = path.extname(entryPath);
  if (ext === ".mjs") {
    return true;
  }
  if (ext === ".cjs") {
    return false;
  }
  const pkgType = nearestPackageType(path.dirname(entryPath));
  if (pkgType === "module") {
    return true;
  }
  if (pkgType === "commonjs") {
    return false;
  }
  return (ext === ".js" || ext === "") && hasEsmSyntax(entryPath);
}

/**
 * Returns whether an ERR_REQUIRE_ESM error was thrown directly for entryPath
 * itself (an ES module entry point), rather than for an ES module dependency
 * required by a CommonJS entry point (which dynamic import() would evaluate a
 * second time).
 */
export function isEntryModuleEsmError(err: Error, entryPath: string): boolean {
  const firstLine = err.message.split(/\r?\n/, 1)[0];
  const realEntry = safeRealpath(entryPath);

  if (firstLine.startsWith(REQUIRE_ESM_PREFIX)) {
    return matchesEntryPath(firstLine.slice(REQUIRE_ESM_PREFIX.length), entryPath, realEntry);
  }
  if (firstLine.startsWith(LEGACY_REQUIRE_ESM_PREFIX)) {
    const target = firstLine.slice(LEGACY_REQUIRE_ESM_PREFIX.length).trim();
    return target === entryPath || target === realEntry;
  }
  return isEsmEntry(entryPath);
}
