import * as clc from "colorette";
import * as fs from "fs";
import * as path from "path";
import { ParamValue } from "../deploy/functions/params";

import { FirebaseError } from "../error";
import { logger } from "../logger";
import { logBullet, logWarning } from "../utils";

const FUNCTIONS_EMULATOR_DOTENV = ".env.local";

const RESERVED_PREFIXES = ["X_GOOGLE_", "FIREBASE_", "EXT_", "KIT_"];
// Allow list for keys & key prefixes within the reserved prefixes that should not be rejected for violating RESERVED_PREFIXES.
// If an allow list entry ends with _, it is a prefix and it is an error for there to be no suffix in the key.
// If an allow list entry does not end with _, it is a whole key and it is an error for there to be a suffix in the key.
// For example, "FIREBASE_SECRET_REF_" and "EXT_SELECTED_EVENTS_FOO" will both throw.
const RESERVED_PREFIX_ALLOWLIST = [
  "FIREBASE_SECRET_REF_",
  "EXT_MIGRATED_SYSTEM_",
  "EXT_SELECTED_EVENTS",
];
const RESERVED_KEYS = [
  // Cloud Functions for Firebase
  "FIREBASE_CONFIG",
  "CLOUD_RUNTIME_CONFIG",
  "EVENTARC_CLOUD_EVENT_SOURCE",
  // Cloud Functions - old runtimes:
  //   https://cloud.google.com/functions/docs/env-var#nodejs_8_python_37_and_go_111
  "ENTRY_POINT",
  "GCP_PROJECT",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_PROJECT",
  "FUNCTION_TRIGGER_TYPE",
  "FUNCTION_NAME",
  "FUNCTION_MEMORY_MB",
  "FUNCTION_TIMEOUT_SEC",
  "FUNCTION_IDENTITY",
  "FUNCTION_REGION",
  // Cloud Functions - new runtimes:
  //   https://cloud.google.com/functions/docs/env-var#newer_runtimes
  "FUNCTION_TARGET",
  "FUNCTION_SIGNATURE_TYPE",
  "K_SERVICE",
  "K_REVISION",
  "PORT",
  // Cloud Run:
  //   https://cloud.google.com/run/docs/reference/container-contract#env-vars
  "K_CONFIGURATION",
];

// Regex to capture key, value pair in a dotenv file.
// Inspired by:
//   https://github.com/bkeepers/dotenv/blob/master/lib/dotenv/parser.rb
// prettier-ignore
const LINE_RE = new RegExp(
  "^" +                      // begin line
  "\\s*" +                   //   leading whitespaces
  "(?:export)?" +                       // Optional 'export' in a non-capture group
  "\\s*" +                   //   more whitespaces
  "([\\w./]+)" +                 //   key
  "\\s*=[\\f\\t\\v]*" +              //   separator (=)
  "(" +                      //   begin optional value
  "\\s*'(?:\\\\'|[^'])*'|" + //     single quoted or
  '\\s*"(?:\\\\.|[^"\\\\])*\\\\?"|' + //     double quoted or
  "[^#\\r\\n]*" +           //     unquoted
  ")?" +                     //   end optional value
  "\\s*" +                   //   trailing whitespaces
  "(?:#[^\\n]*)?" +          //   optional comment
  "$",                       // end line
  "gms"                      // flags: global, multiline, dotall
);

const ESCAPE_SEQUENCES_TO_CHARACTERS: Record<string, string> = {
  "\\n": "\n",
  "\\r": "\r",
  "\\t": "\t",
  "\\v": "\v",
  "\\\\": "\\",
  "\\'": "'",
  '\\"': '"',
};
const ALL_ESCAPE_SEQUENCES_RE = /\\[nrtv\\'"]/g;

const CHARACTERS_TO_ESCAPE_SEQUENCES: Record<string, string> = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v",
  "\\": "\\\\",
  '"': '\\"',
};
const ALL_ESCAPABLE_CHARACTERS_RE = /[\n\r\t\v\\"]/g;

interface ParseResult {
  envs: Record<string, string>;
  errors: string[];
}

/**
 * Parse contents of a dotenv file.
 *
 * Each line should contain key, value pairs, e.g.:
 *
 * SERVICE_URL=https://example.com
 *
 * Values can be double quoted, e.g.:
 *
 * SERVICE_URL="https://example.com"
 *
 * Double quoted values can include newlines, e.g.:
 *
 * PUBLIC_KEY="-----BEGIN PUBLIC KEY-----\nABC\nEFG\n-----BEGIN PUBLIC KEY-----""
 *
 * or span multiple lines, e.g.:
 *
 * PUBLIC_KEY="-----BEGIN PUBLIC KEY-----
 * ABC
 * EFG
 * -----BEGIN PUBLIC KEY-----"
 *
 * See test for more examples.
 * @return {ParseResult} Result containing parsed key, value pairs and errored lines.
 */
export function parse(data: string): ParseResult {
  const envs: Record<string, string> = {};
  const errors: string[] = [];

  data = data.replace(/\r\n?/, "\n"); // For Windows support.
  let match;
  while ((match = LINE_RE.exec(data))) {
    let [, k, v] = match;
    v = (v || "").trim();

    let quotesMatch;
    if ((quotesMatch = /^(["'])(.*)\1$/ms.exec(v)) != null) {
      // Remove surrounding single/double quotes.
      v = quotesMatch[2];
      if (quotesMatch[1] === '"') {
        // Substitute escape sequences. The regex passed to replace() must
        // match every key in ESCAPE_SEQUENCES_TO_CHARACTERS.
        v = v.replace(ALL_ESCAPE_SEQUENCES_RE, (match) => ESCAPE_SEQUENCES_TO_CHARACTERS[match]);
      }
    }

    envs[k] = v;
  }

  const nonmatches = data.replace(LINE_RE, "");
  for (let line of nonmatches.split(/[\r\n]+/)) {
    line = line.trim();
    if (line.startsWith("#")) {
      // Ignore comments
      continue;
    }
    if (line.length) errors.push(line);
  }

  return { envs, errors };
}

export class KeyValidationError extends FirebaseError {
  constructor(
    public key: string,
    public message: string,
  ) {
    super(`Failed to validate key ${key}: ${message}`);
  }
}

/**
 * Validates string for use as an env var key.
 *
 * We restrict key names to ones that conform to POSIX standards.
 * This is more restrictive than what is allowed in Cloud Functions or Cloud Run.
 */
export function validateKey(key: string): void {
  if (RESERVED_KEYS.includes(key)) {
    throw new KeyValidationError(key, `Key ${key} is reserved for internal use.`);
  }
  if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) {
    throw new KeyValidationError(
      key,
      `Key ${key} must start with an uppercase ASCII letter or underscore` +
        ", and then consist of uppercase ASCII letters, digits, and underscores.",
    );
  }
  if (keyConflictsWithReservedPrefixes(key)) {
    throw new KeyValidationError(
      key,
      `Key ${key} starts with a reserved prefix (${RESERVED_PREFIXES.join(" ")})`,
    );
  }
}

/**
 * Returns true if the key begins with a prefix on the reserved list and is not a known allowlisted usage.
 * Returns false if the key does not begin with a prefix on the reserved list
 * Throws if the key is a known allowlisted usage but is malformed:
 * For example, "FIREBASE_SECRET_REF_" and "EXT_SELECTED_EVENTS_FOO" will both throw.
 */
function keyConflictsWithReservedPrefixes(key: string): boolean {
  if (!RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return false;
  }
  for (const allowedPrefix of RESERVED_PREFIX_ALLOWLIST) {
    if (keyPermittedByKnownPrefix(key, allowedPrefix)) {
      return false;
    }
  }
  return true;
}

function keyPermittedByKnownPrefix(key: string, prefix: string): boolean {
  if (!key.startsWith(prefix)) {
    return false;
  }
  if (prefix.endsWith("_") && key === prefix) {
    throw new KeyValidationError(key, `Key ${key} is a known prefix that requires a suffix`);
  }
  if (!prefix.endsWith("_") && key !== prefix) {
    throw new KeyValidationError(
      key,
      `Key ${key} conflicts with known key ${prefix} that does not permit a suffix`,
    );
  }
  return true;
}

/**
 * Parse dotenv file, but throw errors if:
 * 1. Input has any invalid lines.
 * 2. Any env key fails validation.
 */
export function parseStrict(data: string): Record<string, string> {
  const { envs, errors } = parse(data);

  if (errors.length) {
    throw new FirebaseError(`Invalid dotenv file, error on lines: ${errors.join(",")}`);
  }

  const validationErrors: KeyValidationError[] = [];
  for (const key of Object.keys(envs)) {
    try {
      validateKey(key);
    } catch (err: any) {
      logger.debug(`Failed to validate key ${key}: ${err}`);
      if (err instanceof KeyValidationError) {
        validationErrors.push(err);
      } else {
        // Unexpected error. Throw.
        throw err;
      }
    }
  }
  if (validationErrors.length > 0) {
    throw new FirebaseError("Validation failed", { children: validationErrors });
  }

  return envs;
}

function findEnvfiles(
  configDir: string,
  projectId: string,
  projectAlias?: string,
  isEmulator?: boolean,
): string[] {
  const files: string[] = [".env"];
  files.push(`.env.${projectId}`);
  if (projectAlias) {
    files.push(`.env.${projectAlias}`);
  }
  if (isEmulator) {
    files.push(FUNCTIONS_EMULATOR_DOTENV);
  }

  return files
    .map((f) => path.join(configDir, f))
    .filter(fs.existsSync)
    .map((p) => path.basename(p));
}

export interface UserEnvsOpts {
  functionsSource: string;
  configDir?: string;
  projectId: string;
  projectAlias?: string;
  isEmulator?: boolean;
  projectDir: string;
}

/**
 * Checks if user has specified any environment variables for their functions.
 * @return True if there are any user-specified environment variables
 */
export function hasUserEnvs(opts: UserEnvsOpts): boolean {
  const configDir = opts.configDir || opts.functionsSource;
  return findEnvfiles(configDir, opts.projectId, opts.projectAlias, opts.isEmulator).length > 0;
}

/**
 * Checks if a directory contains a project-specific dotenv file (.env.<projectId> or .env.<projectAlias>).
 */
export function hasProjectEnv(dir: string, projectId?: string, projectAlias?: string): boolean {
  if (!projectId && !projectAlias) {
    return false;
  }
  if (!fs.existsSync(dir)) {
    return false;
  }
  return (
    (!!projectId && fs.existsSync(path.join(dir, `.env.${projectId}`))) ||
    (!!projectAlias && fs.existsSync(path.join(dir, `.env.${projectAlias}`)))
  );
}

/**
 * Write new environment variables into a dotenv file.
 *
 * Identifies one and only one dotenv file to touch using the same rules as loadUserEnvs().
 * It is an error to provide a key-value pair which is already in the file.
 */
export function writeUserEnvs(toWrite: Record<string, string>, envOpts: UserEnvsOpts) {
  if (Object.keys(toWrite).length === 0) {
    return;
  }
  const { projectId, projectAlias, isEmulator } = envOpts;
  const configDir = envOpts.configDir || envOpts.functionsSource;

  // Determine which .env file to write to, and create it if it doesn't exist
  const allEnvFiles = findEnvfiles(configDir, projectId, projectAlias, isEmulator);
  const targetEnvFile = envOpts.isEmulator
    ? FUNCTIONS_EMULATOR_DOTENV
    : `.env.${envOpts.projectId}`;
  const targetEnvFileExists = allEnvFiles.includes(targetEnvFile);
  const targetEnvFilePath = path.join(configDir, targetEnvFile);
  const relativeTargetEnvFilePath = path.relative(envOpts.projectDir, targetEnvFilePath);
  if (!targetEnvFileExists) {
    fs.writeFileSync(targetEnvFilePath, "", { flag: "wx" });
    logBullet(
      clc.yellow(clc.bold("functions: ")) +
        `Created new local file ${relativeTargetEnvFilePath} to store param values. We suggest explicitly adding or excluding this file from version control.`,
    );
  }

  // Throw if any of the keys are duplicate (note special case if emulator) or malformed
  const fullEnvs = loadUserEnvs(envOpts);
  const prodEnvs = isEmulator
    ? loadUserEnvs({ ...envOpts, isEmulator: false })
    : loadUserEnvs(envOpts);
  checkForDuplicateKeys(isEmulator || false, Object.keys(toWrite), fullEnvs, prodEnvs);
  for (const k of Object.keys(toWrite)) {
    validateKey(k);
  }

  // Write all the keys in a single filesystem access
  logBullet(
    clc.cyan(clc.bold("functions: ")) +
      `Writing new parameter values to disk: ${relativeTargetEnvFilePath}`,
  );
  const existing = fs.readFileSync(targetEnvFilePath, "utf8");
  let lines = existing && !existing.endsWith("\n") ? "\n" : "";
  for (const k of Object.keys(toWrite)) {
    lines += `${formatUserEnvForWrite(k, toWrite[k])}\n`;
  }
  fs.appendFileSync(targetEnvFilePath, lines);
}

/**
 * Errors if any of the provided keys are aleady defined in the .env fields.
 * This seems like a simple presence check, but...
 *
 * For emulator deploys, it's legal to write a key to .env.local even if it's
 * already defined in .env.projectId. This is a special case designed to follow
 * the principle of least surprise for emulator users.
 */
export function checkForDuplicateKeys(
  isEmulator: boolean,
  keys: string[],
  fullEnv: Record<string, string>,
  envsWithoutLocal?: Record<string, string>,
): void {
  for (const key of keys) {
    const definedInEnv = Object.prototype.hasOwnProperty.call(fullEnv, key);
    if (definedInEnv) {
      if (
        envsWithoutLocal &&
        isEmulator &&
        Object.prototype.hasOwnProperty.call(envsWithoutLocal, key)
      ) {
        logWarning(
          clc.cyan(clc.yellow("functions: ")) +
            `Writing parameter ${key} to emulator-specific config .env.local. This will overwrite your existing definition only when emulating.`,
        );
        continue;
      }
      throw new FirebaseError(
        `Attempted to write param-defined key ${key} to .env files, but it was already defined.`,
      );
    }
  }
}

/**
 * Formats a single key, value pair as a dotenv line (without a trailing newline) that parse() reads back unchanged.
 */
export function formatUserEnvForWrite(key: string, value: string): string {
  const escapedValue = value.replace(
    ALL_ESCAPABLE_CHARACTERS_RE,
    (match) => CHARACTERS_TO_ESCAPE_SEQUENCES[match],
  );
  // Unquoted values end at "#", lose surrounding whitespace, and can be mistaken for single-quoted
  // values when parsed. "'" is left unescaped because most dotenv parsers keep "\'" literally.
  if (escapedValue !== value || /[#']|^\s|\s$/.test(value)) {
    return `${key}="${escapedValue}"`;
  }
  return `${key}=${escapedValue}`;
}

/**
 * Load user-specified environment variables.
 *
 * Look for .env files at the root of functions source directory
 * and load the contents of the .env files.
 *
 * .env files are searched and merged in the following order:
 *
 * 1. .env
 * 2. .env.<project or alias>
 *
 * If both .env.<project> and .env.<alias> files are found, an error is thrown.
 * @return {Record<string, string>} Environment variables for the project.
 */
export function loadUserEnvs(opts: UserEnvsOpts): Record<string, string> {
  const configDir = opts.configDir || opts.functionsSource;
  const envFiles = findEnvfiles(configDir, opts.projectId, opts.projectAlias, opts.isEmulator);
  if (envFiles.length === 0) {
    return {};
  }

  // Disallow setting both .env.<projectId> and .env.<projectAlias>
  if (opts.projectAlias) {
    if (
      envFiles.includes(`.env.${opts.projectId}`) &&
      envFiles.includes(`.env.${opts.projectAlias}`)
    ) {
      throw new FirebaseError(
        `Can't have both dotenv files with projectId (env.${opts.projectId}) ` +
          `and projectAlias (.env.${opts.projectAlias}) as extensions.`,
      );
    }
  }

  let envs: Record<string, string> = {};
  for (const f of envFiles) {
    try {
      const data = fs.readFileSync(path.join(configDir, f), "utf8");
      envs = { ...envs, ...parseStrict(data) };
    } catch (err: any) {
      throw new FirebaseError(`Failed to load environment variables from ${f}.`, {
        exit: 2,
        children: err.children?.length > 0 ? err.children : [err],
      });
    }
  }
  const relativeEnvFiles = envFiles.map((f) =>
    path.relative(opts.projectDir, path.join(configDir, f)),
  );
  logBullet(
    clc.cyan(clc.bold("functions: ")) +
      `Loaded environment variables from ${relativeEnvFiles.join(", ")}`,
  );

  return envs;
}

/**
 * Load Firebase-set environment variables.
 * @return Environment varibles for functions.
 */
export function loadFirebaseEnvs(
  firebaseConfig: Record<string, any>,
  projectId: string,
  kitInstanceId?: string,
): Record<string, string> {
  const envs: Record<string, string> = {
    FIREBASE_CONFIG: JSON.stringify(firebaseConfig),
    GCLOUD_PROJECT: projectId,
  };
  if (kitInstanceId) {
    envs.FIREBASE_KIT_INSTANCE_ID = kitInstanceId;
  }
  return envs;
}

/**
 * Writes newly resolved params to the appropriate .env file.
 * Skips internal params and params that already exist in userEnvs.
 */
export function writeResolvedParams(
  resolvedEnvs: Readonly<Record<string, ParamValue>>,
  userEnvs: Readonly<Record<string, string>>,
  userEnvOpt: UserEnvsOpts,
): void {
  const toWrite: Record<string, string> = {};

  for (const paramName of Object.keys(resolvedEnvs)) {
    const paramValue = resolvedEnvs[paramName];
    if (!paramValue.internal && !Object.prototype.hasOwnProperty.call(userEnvs, paramName)) {
      toWrite[paramName] = paramValue.toString();
    }
  }

  writeUserEnvs(toWrite, userEnvOpt);
}

/**
 * Writes newly defined secret bindings to the appropriate env file.
 * Does not overwrite secrets that already exist anywhere in the .env chain.
 */
export function writeResolvedSecretRefs(
  resolvedSecretRefs: Readonly<Record<string, string>>,
  haveSecretRefs: Readonly<Record<string, string>>,
  userEnvOpt: UserEnvsOpts,
): void {
  const toWrite: Record<string, string> = {};

  for (const secretName of Object.keys(resolvedSecretRefs)) {
    const uppercaseName = secretName.toUpperCase();
    const resolvedRef = resolvedSecretRefs[uppercaseName];
    if (!Object.prototype.hasOwnProperty.call(haveSecretRefs, uppercaseName)) {
      const reservedKey = "FIREBASE_SECRET_REF_" + uppercaseName;
      toWrite[reservedKey] = resolvedRef;
    }
  }

  writeUserEnvs(toWrite, userEnvOpt);
}
