import { Command } from "../command";
import {
  APP_OPTION_DESCRIPTION,
  crashlyticsHelp,
  OUTPUT_OPTION_DESCRIPTION,
  CrashlyticsFilterCommandOptions,
  parseEventFilters,
  parsePositiveIntOption,
  requireAppId,
  withEventFilterOptions,
  writeOutputFileIfRequested,
} from "../crashlytics/commandUtils";
import { DEFAULT_MAX_FRAMES, listEvents, toText } from "../crashlytics/events";
import { ListEventsResponse } from "../crashlytics/types";
import { FirebaseError, getErrMsg, getError, getErrStatus } from "../error";
import { logger } from "../logger";
import { requireAuth } from "../requireAuth";

// Intentionally higher than the MCP list_events default (1), which is tuned for LLM token budgets.
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;

export interface EventsListOptions extends CrashlyticsFilterCommandOptions {
  filter?: string;
  limit?: string | number;
  maxFrames?: string | number;
  full?: boolean;
}

export const command = withEventFilterOptions(new Command("crashlytics:events:list"), {
  requireIssueId: true,
})
  .description("list the most recent Crashlytics events matching the given filters")
  .option("--app <appId>", APP_OPTION_DESCRIPTION)
  .option(
    "--filter <expression>",
    "AIP-160 filter expression for custom keys (e.g. 'custom_keys.env = \"prod\"')",
  )
  .option(
    "-n, --limit <number>",
    `maximum number of events to return (1-${MAX_LIMIT}, default: ${DEFAULT_LIMIT})`,
  )
  .option(
    "--max-frames <number>",
    `maximum stack frames per thread or exception (default: ${DEFAULT_MAX_FRAMES}, ignored when --full is set)`,
  )
  .option("--full", "include all threads, stack frames, logs, and breadcrumbs without truncation")
  .option("-o, --output <path>", OUTPUT_OPTION_DESCRIPTION)
  .withForce("overwrite output file without prompting")
  .help(
    crashlyticsHelp(`Lists the most recent Crashlytics events matching the specified filters.
Requires --issue-id. For Android/Apple apps, add --variant-id to narrow results to one issue variant.

To fetch a listed event with 'crashlytics:events:get', pass the last segment of its "name"
(<sessionId>_<eventId> for Android/Apple apps) or the full "name", not the numeric "eventId" field.

Custom Key Filtering (--filter):
  Filter events by Crashlytics custom keys using AIP-160 syntax:
  - Exact match:    --filter 'custom_keys.env = "prod"'
  - Key presence:   --filter 'custom_keys.experiment_id:*'
  - Multiple keys:  --filter 'custom_keys.env = "prod" AND custom_keys.role = "admin"'
  - Multiple vals:  --filter 'custom_keys.env = "prod" OR custom_keys.env = "staging"'
  OR is only supported between values of the same key.`),
  )
  .before(requireAuth)
  .action(async (options: EventsListOptions): Promise<ListEventsResponse> => {
    const appId = requireAppId(options);
    const filter = parseEventFilters(options, appId);
    if (!filter?.issueId) {
      throw new FirebaseError(
        `Must specify '--issue-id <id>' to list events. Run 'firebase crashlytics:reports:get --app ${appId} topIssues' to find issue IDs.`,
        { exit: 1 },
      );
    }

    const limit = parsePositiveIntOption(options.limit, "--limit", {
      defaultValue: DEFAULT_LIMIT,
      max: MAX_LIMIT,
    });
    const maxFrames = parsePositiveIntOption(options.maxFrames, "--max-frames", {
      defaultValue: DEFAULT_MAX_FRAMES,
    });
    const filterExpression =
      typeof options.filter === "string" ? options.filter.trim() || undefined : undefined;

    let response: ListEventsResponse;
    try {
      response = await listEvents(appId, filter, limit, filterExpression);
    } catch (err: unknown) {
      const status = getErrStatus(err);
      const message = getErrMsg(err);
      if (filterExpression && (status === 400 || message.includes("INVALID_ARGUMENT"))) {
        throw new FirebaseError(
          `${message}\nSee 'firebase crashlytics:events:list --help' for --filter syntax and examples.`,
          { exit: 1, status, original: getError(err) },
        );
      }
      throw err;
    }

    if (!(await writeOutputFileIfRequested(response, options))) {
      const events = response.events || [];
      if (events.length === 0) {
        logger.info("No matching events found.");
      } else {
        logger.info(toText(events, { maxFrames, full: Boolean(options.full) }));
      }
    }
    return response;
  });
