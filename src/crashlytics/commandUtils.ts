import * as fs from "fs-extra";
import { Command } from "../command";
import { FirebaseError, getErrMsg, getError } from "../error";
import { logger } from "../logger";
import { Options } from "../options";
import * as prompt from "../prompt";
import { AppPlatform } from "../management/apps";
import { parseAppPlatform } from "./utils";
import { EventFilter, validateEventFilters } from "./filters";
import { State } from "./types";

export const VALID_ERROR_TYPES = ["FATAL", "NON_FATAL", "ANR"] as const;
export type IssueErrorType = (typeof VALID_ERROR_TYPES)[number];

export const VALID_SIGNALS = [
  "SIGNAL_EARLY",
  "SIGNAL_FRESH",
  "SIGNAL_REGRESSED",
  "SIGNAL_REPETITIVE",
] as const;
export type IssueSignal = (typeof VALID_SIGNALS)[number];

export const VALID_FORM_FACTORS = ["PHONE", "TABLET", "DESKTOP", "TV", "WATCH"] as const;
export type DeviceFormFactor = (typeof VALID_FORM_FACTORS)[number];

/** Issue states that can be set with `crashlytics:issues:update` (excludes STATE_UNSPECIFIED). */
export const VALID_ISSUE_STATES: readonly State[] = [State.OPEN, State.CLOSED, State.MUTED];

export interface CrashlyticsCommandOptions extends Options {
  app?: string;
  output?: string;
}

export interface CrashlyticsFilterCommandOptions extends CrashlyticsCommandOptions {
  issueId?: string;
  variantId?: string;
  versions?: string;
  errorTypes?: string;
  signals?: string;
  osNames?: string;
  deviceNames?: string;
  deviceFormFactors?: string;
  browserNames?: string;
  startTime?: string;
  endTime?: string;
}

/**
 * Validates that `--app <appId>` was provided and returns the trimmed App ID.
 */
export function requireAppId(options: CrashlyticsCommandOptions): string {
  const appId = typeof options.app === "string" ? options.app.trim() : "";
  if (!appId) {
    throw new FirebaseError(
      "Must specify '--app <appId>'. Run 'firebase apps:list' to find your Firebase App ID.",
      { exit: 1 },
    );
  }
  return appId;
}

/**
 * Validates that `--issue-id <id>` was provided and returns the trimmed issue ID.
 */
export function requireIssueId(
  options: CrashlyticsCommandOptions & { issueId?: unknown },
  appId: string,
): string {
  const issueId = typeof options.issueId === "string" ? options.issueId.trim() : "";
  if (!issueId) {
    throw new FirebaseError(
      `Must specify '--issue-id <id>'. Run 'firebase crashlytics:reports:get --app ${appId} topIssues' to find issue IDs.`,
      { exit: 1 },
    );
  }
  return issueId;
}

/**
 * Throws if `appId` is a web app, for commands backed by APIs that only support Android and
 * Apple apps. App IDs with an unrecognized platform segment are passed through to the API.
 */
export function requireMobileApp(appId: string, commandName: string): void {
  if (parseAppPlatform(appId) === AppPlatform.WEB) {
    throw new FirebaseError(
      `'${commandName}' is only supported for Android and Apple apps, but ${appId} is a web app.`,
      { exit: 1 },
    );
  }
}

const NOTE_PATH_PATTERN = /\/notes\/([^/]+)$/;

/**
 * Returns the short note ID (the path segment after `/notes/`) from a note resource name,
 * for use with `crashlytics:notes:delete`.
 * Returns `""` if a slash-separated path does not end with `/notes/{noteId}`.
 *
 * `projects/{project}/apps/{appId}/issues/{issueId}/notes/{noteId}` -> `{noteId}`
 */
export function shortNoteId(noteName?: string): string {
  const name = noteName?.trim();
  if (!name) {
    return "";
  }
  if (!name.includes("/")) {
    return name;
  }
  return name.match(NOTE_PATH_PATTERN)?.[1] || "";
}

const EVENT_PATH_PATTERN = /\/events\/([^/]+)$/;

/**
 * Returns the short event ID (the path segment after `/events/`, without any query string)
 * from a `sampleEvent` resource name, for use with `crashlytics:events:get`.
 * Returns `""` if a slash-separated path does not end with `/events/{eventId}`.
 *
 * Mobile: `projects/{projectNumber}/apps/{appId}/events/{sessionId}_{eventId}` -> `{sessionId}_{eventId}`
 * Web: `projects/{projectId}/apps/{appId}/events/{eventId}?sessionEventKey={sessionId}` -> `{eventId}`
 */
export function shortEventId(sampleEvent?: string): string {
  const path = sampleEvent?.split("?")[0].trim();
  if (!path) {
    return "";
  }
  if (!path.includes("/")) {
    return path;
  }
  return path.match(EVENT_PATH_PATTERN)?.[1] || "";
}

/**
 * Parses and validates an optional positive integer CLI flag (such as `--limit` or `--max-frames`).
 */
export function parsePositiveIntOption(
  value: unknown,
  flagName: string,
  bounds: { defaultValue: number; max?: number },
): number {
  const { defaultValue, max } = bounds;
  if (value === undefined || value === "") {
    return defaultValue;
  }
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new FirebaseError(`'${flagName}' must be a positive integer.`, { exit: 1 });
  }
  if (max !== undefined && parsed > max) {
    throw new FirebaseError(`'${flagName}' must be between 1 and ${max}.`, { exit: 1 });
  }
  return parsed;
}

async function confirmOverwriteIfExists(
  outputPath: string,
  options: CrashlyticsCommandOptions,
): Promise<boolean> {
  if (options.force || !fs.existsSync(outputPath)) {
    return true;
  }
  if (options.nonInteractive || prompt.isNonInteractive()) {
    throw new FirebaseError(`File ${outputPath} already exists. Pass --force to overwrite.`, {
      exit: 1,
    });
  }
  return prompt.confirm({
    message: `File ${outputPath} already exists. Overwrite?`,
    nonInteractive: options.nonInteractive,
  });
}

/**
 * Writes raw JSON to `options.output` (`-o, --output <path>`) when requested,
 * prompting for confirmation if the destination file already exists unless `--force` is set.
 * In non-interactive mode (`--non-interactive`, `--json`, or no TTY), an existing file is only
 * overwritten with `--force`; otherwise an actionable error pointing at `--force` is thrown.
 * @return true if `-o, --output` was specified (whether written or aborted), false otherwise.
 */
export async function writeOutputFileIfRequested(
  data: unknown,
  options: CrashlyticsCommandOptions,
): Promise<boolean> {
  if (!options.output) {
    return false;
  }
  if (typeof options.output !== "string" || !options.output.trim()) {
    throw new FirebaseError("Must specify a file path for '-o, --output <path>'.", { exit: 1 });
  }
  const outputPath = options.output.trim();
  if (!(await confirmOverwriteIfExists(outputPath, options))) {
    logger.info("Aborted writing output file.");
    return true;
  }
  try {
    fs.outputFileSync(outputPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  } catch (err: unknown) {
    throw new FirebaseError(`Failed to write output to ${outputPath}: ${getErrMsg(err)}`, {
      exit: 1,
      original: getError(err),
    });
  }
  logger.info(`Wrote output to ${outputPath}`);
  return true;
}

/**
 * Splits a comma-separated CLI list while preserving commas inside parentheses
 * (e.g. Apple device display names like `"Apple (iPhone16,2)"`).
 */
function splitCommaSeparatedList(raw?: string): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  const items: string[] = [];
  let current = "";
  let parenDepth = 0;
  for (const ch of raw) {
    if (ch === "," && parenDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) {
        items.push(trimmed);
      }
      current = "";
      continue;
    }
    if (ch === "(") {
      parenDepth++;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth--;
    }
    current += ch;
  }
  const trimmed = current.trim();
  if (trimmed) {
    items.push(trimmed);
  }
  return items.length > 0 ? items : undefined;
}

/**
 * Matches a single enum value case-insensitively (e.g. `closed` -> `CLOSED`) and returns the
 * canonical uppercase API value, throwing a FirebaseError that lists the valid values otherwise.
 */
function normalizeEnumValue<T extends string>(
  value: string,
  validValues: readonly T[],
  flagName: string,
): T {
  const trimmed = value.trim();
  const upper = trimmed.toUpperCase();
  const match = validValues.find((v) => v === upper);
  if (!match) {
    throw new FirebaseError(
      `Invalid value '${trimmed}' for '${flagName}'. Valid values are: ${validValues.join(", ")}.`,
      { exit: 1 },
    );
  }
  return match;
}

function validateEnumList<T extends string>(
  values: string[] | undefined,
  validValues: readonly T[],
  flagName: string,
): T[] | undefined {
  if (!values) {
    return undefined;
  }
  return values.map((val) => normalizeEnumValue(val, validValues, flagName));
}

/**
 * Parses an optional single-value enum flag (such as `--state`) case-insensitively.
 * @return the canonical uppercase API value, or undefined if the flag was not provided.
 */
export function parseEnumOption<T extends string>(
  value: unknown,
  validValues: readonly T[],
  flagName: string,
): T | undefined {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) {
    return undefined;
  }
  return normalizeEnumValue(raw, validValues, flagName);
}

const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_TIME_WITH_TZ =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i;

function parseTimeOption(raw: string | undefined, flagName: string): string | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }
  const isDateOnly = ISO_DATE_ONLY.test(value);
  const date =
    isDateOnly || ISO_DATE_TIME_WITH_TZ.test(value)
      ? new Date(isDateOnly ? `${value}T00:00:00Z` : value)
      : undefined;
  if (!date || isNaN(date.getTime())) {
    throw new FirebaseError(
      `Invalid ${flagName} '${value}'. Use an ISO 8601 date or timestamp, ` +
        `e.g. "2026-11-01" or "2026-11-01T08:00:00Z".`,
      { exit: 1 },
    );
  }
  return date.toISOString();
}

/**
 * Registers the shared Crashlytics event filter flags on a CLI Command.
 */
export function withEventFilterOptions(command: Command): Command {
  return command
    .option("--issue-id <id>", "filter by Crashlytics issue ID")
    .option("--variant-id <id>", "filter by issue variant ID (mobile only)")
    .option(
      "--versions <list>",
      'comma-separated version display names (mobile: "2.4.0 (240)", web: "2.4.0")',
    )
    .option(
      "--error-types <list>",
      "comma-separated error types: FATAL, NON_FATAL, ANR (mobile only; ANR is Android only)",
    )
    .option(
      "--signals <list>",
      "comma-separated issue signals: SIGNAL_EARLY, SIGNAL_FRESH, SIGNAL_REGRESSED, SIGNAL_REPETITIVE (mobile only)",
    )
    .option(
      "--os-names <list>",
      'comma-separated operating system display names (e.g. "Android (14)")',
    )
    .option(
      "--device-names <list>",
      'comma-separated device display names (e.g. "Google (Pixel 8)", "Apple (iPhone16,2)", mobile only)',
    )
    .option(
      "--device-form-factors <list>",
      "comma-separated device form factors: PHONE, TABLET, DESKTOP, TV, WATCH (mobile only)",
    )
    .option(
      "--browser-names <list>",
      'comma-separated browser display names (e.g. "Chrome (123)", web only)',
    )
    .option(
      "--start-time <iso>",
      'start of the time interval as an ISO 8601 date or timestamp (e.g. "2026-11-01" or "2026-11-01T08:00:00Z"); within the last 90 days, default: 7 days ago',
    )
    .option(
      "--end-time <iso>",
      "end of the time interval as an ISO 8601 date or timestamp; requires --start-time (default: now)",
    );
}

const MOBILE_ONLY_FLAGS: ReadonlyArray<[keyof CrashlyticsFilterCommandOptions, string]> = [
  ["variantId", "--variant-id"],
  ["errorTypes", "--error-types"],
  ["signals", "--signals"],
  ["deviceNames", "--device-names"],
  ["deviceFormFactors", "--device-form-factors"],
];

const WEB_ONLY_FLAGS: ReadonlyArray<[keyof CrashlyticsFilterCommandOptions, string]> = [
  ["browserNames", "--browser-names"],
];

function validatePlatformSpecificFlags(
  options: CrashlyticsFilterCommandOptions,
  appId: string,
): void {
  const platform = parseAppPlatform(appId);
  if (!platform) {
    return; // Unknown platform segment: let the API decide.
  }
  const isWeb = platform === AppPlatform.WEB;
  const used = (isWeb ? MOBILE_ONLY_FLAGS : WEB_ONLY_FLAGS)
    .filter(([key]) => {
      const value = options[key];
      return typeof value === "string" && value.trim() !== "";
    })
    .map(([, flag]) => flag);
  if (used.length > 0) {
    throw new FirebaseError(
      `${used.join(", ")} ${used.length === 1 ? "is" : "are"} only supported for ` +
        `${isWeb ? "Android and Apple" : "web"} apps, but ${appId} is ` +
        `${isWeb ? "a web" : "an Android or Apple"} app.`,
      { exit: 1 },
    );
  }
}

/**
 * Parses and validates shared CLI filter flags into an `EventFilter` object.
 */
export function parseEventFilters(
  options: CrashlyticsFilterCommandOptions,
  appId: string,
): EventFilter {
  validatePlatformSpecificFlags(options, appId);
  const intervalStartTime = parseTimeOption(options.startTime, "--start-time");
  const intervalEndTime = parseTimeOption(options.endTime, "--end-time");
  if (intervalStartTime && intervalEndTime && intervalStartTime >= intervalEndTime) {
    throw new FirebaseError("'--start-time' must be before '--end-time'.", { exit: 1 });
  }
  if (intervalEndTime && !intervalStartTime) {
    throw new FirebaseError("'--end-time' requires '--start-time'.", { exit: 1 });
  }
  const filter: EventFilter = {
    intervalStartTime,
    intervalEndTime,
    versionDisplayNames: splitCommaSeparatedList(options.versions),
    issueId: options.issueId?.trim() || undefined,
    issueVariantId: options.variantId?.trim() || undefined,
    issueErrorTypes: validateEnumList(
      splitCommaSeparatedList(options.errorTypes),
      VALID_ERROR_TYPES,
      "--error-types",
    ),
    issueSignals: validateEnumList(
      splitCommaSeparatedList(options.signals),
      VALID_SIGNALS,
      "--signals",
    ),
    operatingSystemDisplayNames: splitCommaSeparatedList(options.osNames),
    deviceDisplayNames: splitCommaSeparatedList(options.deviceNames),
    deviceFormFactors: validateEnumList(
      splitCommaSeparatedList(options.deviceFormFactors),
      VALID_FORM_FACTORS,
      "--device-form-factors",
    ),
    browserFilterDisplayNames: splitCommaSeparatedList(options.browserNames),
  };

  try {
    return validateEventFilters(filter, appId);
  } catch (err: unknown) {
    if (err instanceof FirebaseError) {
      if (err.message.includes("topVersions report")) {
        throw new FirebaseError(
          `--versions must match pattern 'version (build)' (e.g. "2.4.0 (240)"). Run 'firebase crashlytics:reports:get --app ${appId} topVersions' to list valid version display names.`,
          { exit: 1 },
        );
      }
      const message = err.message
        .replace(
          "intervalStartTime must be less than 90 days in the past",
          "'--start-time' must be within the last 90 days",
        )
        .replace(/^deviceDisplayNames/, "--device-names")
        .replace(/^operatingSystemDisplayNames/, "--os-names");
      throw new FirebaseError(message, { exit: 1 });
    }
    throw err;
  }
}
