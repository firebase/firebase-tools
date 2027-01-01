import { dump, DumpOptions } from "js-yaml";
import { logger } from "../logger";
import { FirebaseError } from "../error";
import { crashlyticsRequest, parseProjectNumber, TIMEOUT } from "./utils";
import {
  BatchGetEventsResponse,
  Breadcrumb,
  Error,
  ErrorType,
  Event,
  Exception,
  Frame,
  ListEventsResponse,
  Log,
  Thread,
} from "./types";
import { EventFilter, filterToUrlSearchParams } from "./filters";

const EVENT_DUMP_OPTIONS: DumpOptions = { lineWidth: 200 };
export const DEFAULT_MAX_FRAMES = 20;
const DEFAULT_MAX_LOGS = 100;
const DEFAULT_MAX_BREADCRUMBS = 10;

export interface EventFormatOptions {
  /** Maximum number of stack frames per thread/exception/error (default: 20). */
  maxFrames?: number;
  /** Disables truncation of threads, stack frames, logs, and breadcrumbs when true. */
  full?: boolean;
}

/** Options for {@link listEvents}. */
export interface ListEventsOptions {
  /** Number of events to return (default: 1). */
  pageSize?: number;
  /** AIP-160 filter expression for custom keys. */
  filterExpression?: string;
  /** nextPageToken from a previous response, to fetch the next page. */
  pageToken?: string;
}

/**
 * List Crashlytics events matching the given filters.
 * @param appId Firebase app_id
 * @param filter An optional EventFilter to selectively filter the sample events.
 * @param options optional page size, AIP-160 filter expression for custom keys, and the
 *   nextPageToken from a previous response
 * @return A ListEventsResponse containing the most recent events matching the filters.
 */
export async function listEvents(
  appId: string,
  filter: EventFilter,
  options: ListEventsOptions = {},
): Promise<ListEventsResponse> {
  const { pageSize = 1, filterExpression, pageToken } = options;
  const requestProjectNumber = parseProjectNumber(appId);
  const queryParams = filterToUrlSearchParams(filter);
  queryParams.set("page_size", `${pageSize}`);
  if (filterExpression) {
    queryParams.set("filter_expression", filterExpression);
  }
  logger.debug(
    `[crashlytics] listEvents called with appId: ${appId}, filter: ${queryParams.toString()}, pageSize: ${pageSize}`,
  );
  if (pageToken) {
    queryParams.set("page_token", pageToken);
  }
  const response = await crashlyticsRequest<void, ListEventsResponse>(requestProjectNumber, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
    },
    path: `/projects/${requestProjectNumber}/apps/${appId}/events`,
    queryParams: queryParams,
    timeout: TIMEOUT,
  });
  response.body.events ??= [];
  return response.body;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Normalizes a short event ID or full event resource name into
 * `projects/{project}/apps/{app_id}/events/{event_id}`.
 */
export function normalizeEventResourceName(appId: string, eventIdOrName: string): string {
  const trimmed = eventIdOrName.trim();
  if (!trimmed) {
    throw new FirebaseError("Event ID cannot be empty.");
  }
  const requestProjectNumber = parseProjectNumber(appId);
  // Web Issue.sampleEvent uses projectId and ?sessionEventKey=... rather than projectNumber.
  const fullNamePattern = new RegExp(`^projects/[^/]+/apps/${escapeRegExp(appId)}/events/[^/]+$`);
  if (fullNamePattern.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.includes("/")) {
    throw new FirebaseError(
      `Invalid event resource name '${trimmed}'. Expected an event ID or 'projects/{project}/apps/${appId}/events/{event_id}'.`,
    );
  }
  return `projects/${requestProjectNumber}/apps/${appId}/events/${trimmed}`;
}

/**
 * Get multiple events by resource name.
 * Can be used with the `sampleEvent` resource included in topIssues reports.
 * @param appId Firebase app_id
 * @param eventNames the resource names for the desired events.
 * Format: "projects/{project}/apps/{app_id}/events/{event_id}"
 * @return A BatchGetEventsResponse including an array of Event.
 */
export async function batchGetEvents(
  appId: string,
  eventNames: string[],
): Promise<BatchGetEventsResponse> {
  const requestProjectNumber = parseProjectNumber(appId);
  if (eventNames.length > 100) throw new FirebaseError("Too many events in batchGet request");
  logger.debug(
    `[crashlytics] batchGetEvents called with appId: ${appId}, eventNames: ${eventNames.join(", ")}`,
  );
  const queryParams = new URLSearchParams();
  eventNames.forEach((en) => {
    queryParams.append("names", en);
  });
  const response = await crashlyticsRequest<void, BatchGetEventsResponse>(requestProjectNumber, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
    },
    path: `/projects/${requestProjectNumber}/apps/${appId}/events:batchGet`,
    queryParams: queryParams,
    timeout: TIMEOUT,
  });
  response.body.events ??= [];
  return response.body;
}

/**
 * Formats stack frames into readable lines, truncating when exceeding `maxFrames`.
 */
export function formatFrames(origFrames: Frame[], maxFrames = DEFAULT_MAX_FRAMES): string[] {
  const frames: Frame[] = origFrames || [];
  const limit = Math.max(0, maxFrames);
  const shouldTruncate = frames.length > limit;
  const framesToFormat = shouldTruncate ? frames.slice(0, limit) : frames;
  const formatted = framesToFormat.map((frame) => {
    let line = `at`;
    if (frame.symbol) {
      line += ` ${frame.symbol}`;
    }
    if (frame.file) {
      line += ` (${frame.file}`;
      if (frame.line) {
        line += `:${frame.line}`;
      }
      line += ")";
    }
    return line;
  });
  if (shouldTruncate) {
    formatted.push("... frames omitted ...");
  }
  return formatted;
}

/**
 * Formats events as token-efficient YAML for humans and agents. Stack traces, logs, and
 * breadcrumbs are rendered as readable multi-line text; all other fields are emitted as-is.
 */
export function toText(events: Event[], options: EventFormatOptions = {}): string {
  const { maxFrames = DEFAULT_MAX_FRAMES, full = false } = options;
  const maxFramesPerTrace = full ? Infinity : maxFrames;
  const formatted = events.map((event) => ({
    ...event,
    logs: event.logs && formatLogs(event.logs, full),
    breadcrumbs: event.breadcrumbs && formatBreadcrumbs(event.breadcrumbs, full),
    threads: event.threads && formatThreads(event, full, maxFramesPerTrace),
    exceptions: event.exceptions && formatExceptions(event.exceptions, maxFramesPerTrace),
    errors: event.errors && formatErrors(event.errors, maxFramesPerTrace),
  }));
  return dump(formatted, EVENT_DUMP_OPTIONS);
}

// [2025-01-01T00:00.000:00Z] Log message 1
// [2025-01-01T00:00.000:00Z] Log message 2
function formatLogs(logs: Log[], full: boolean): string {
  const sliced = !full && logs.length > DEFAULT_MAX_LOGS ? logs.slice(-DEFAULT_MAX_LOGS) : logs;
  return sliced.map((log) => `[${log.logTime}] ${log.message}`).join("\n");
}

// [2025-10-30T06:56:43.147Z] Event_Title1 { key1: value1, key2: value2 }
// [2025-10-30T06:56:50.328Z] Event_Title2 { key1: value1, key2: value2 }
function formatBreadcrumbs(breadcrumbs: Breadcrumb[], full: boolean): string {
  const sliced =
    !full && breadcrumbs.length > DEFAULT_MAX_BREADCRUMBS
      ? breadcrumbs.slice(-DEFAULT_MAX_BREADCRUMBS)
      : breadcrumbs;
  return sliced
    .map((b) => {
      const paramString = Object.entries(b.params || {})
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ");
      const params = paramString ? ` { ${paramString} }` : "";
      return `[${b.eventTime}] ${b.title}${params}`;
    })
    .join("\n");
}

// Thread: Name (crashed)
// at java.net.ClassName.methodName (Filename.java:123)
// at ...
function formatThreads(event: Event, full: boolean, maxFrames: number): string {
  let threads: Thread[] = event.threads || [];
  if (
    !full &&
    (event.issue?.errorType === ErrorType.FATAL || event.issue?.errorType === ErrorType.ANR)
  ) {
    threads = threads.filter((t) => t.crashed || t.blamed);
  }
  return threads
    .map((thread) => {
      const threadName = thread.name?.trim() || String(thread.threadId ?? "").trim();
      const header = ["Thread:", threadName, thread.crashed ? "(crashed)" : ""]
        .filter(Boolean)
        .join(" ");
      return [header, ...formatFrames(thread.frames || [], maxFrames)].join("\n");
    })
    .join("\n\n");
}

// java.lang.IllegalArgumentException: something went wrong
// at java.net.ClassName.methodName (Filename.java:123)
// at ...
function formatExceptions(exceptions: Exception[], maxFrames: number): string {
  return exceptions
    .map((exception) => {
      const prefix = exception.nested ? "Caused by: " : "";
      const header = `${prefix}${exception.type || ""}: ${exception.exceptionMessage || ""}`;
      return [header, ...formatFrames(exception.frames || [], maxFrames)].join("\n");
    })
    .join("\n\n");
}

// Error: error title
// at ClassName.method (Filename.cc:123)
// at ...
function formatErrors(errors: Error[], maxFrames: number): string {
  return errors
    .map((error) => {
      const header = `Error: ${error.title || "error"}`;
      return [header, ...formatFrames(error.frames || [], maxFrames)].join("\n");
    })
    .join("\n\n");
}
