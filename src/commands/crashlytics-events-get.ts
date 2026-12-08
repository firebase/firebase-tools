import { Command } from "../command";
import {
  APP_OPTION_DESCRIPTION,
  crashlyticsHelp,
  OUTPUT_OPTION_DESCRIPTION,
  CrashlyticsCommandOptions,
  parsePositiveIntOption,
  requireAppId,
  writeOutputFileIfRequested,
} from "../crashlytics/commandUtils";
import {
  batchGetEvents,
  DEFAULT_MAX_FRAMES,
  MAX_BATCH_GET_EVENTS,
  normalizeEventResourceName,
  toText,
} from "../crashlytics/events";
import { BatchGetEventsResponse } from "../crashlytics/types";
import { parseAppPlatform } from "../crashlytics/utils";
import { FirebaseError, getErrMsg, getError, getErrStatus } from "../error";
import { logger } from "../logger";
import { AppPlatform } from "../management/apps";
import { requireAuth } from "../requireAuth";

export interface EventsGetOptions extends CrashlyticsCommandOptions {
  maxFrames?: string | number;
  full?: boolean;
}

/**
 * The API rejects Android/Apple event IDs that aren't `<sessionId>_<eventId>` with a generic
 * HTTP 400. If any requested ID is all digits (the numeric `eventId` field shown by
 * `crashlytics:events:list`), add a hint about the expected format. Validation itself is left to
 * the API.
 */
function withMobileEventIdHint(err: unknown, appId: string, rawIds: string[]): unknown {
  const platform = parseAppPlatform(appId);
  const isMobile = platform === AppPlatform.ANDROID || platform === AppPlatform.IOS;
  const numericIds = rawIds.filter((id) => /^\d+$/.test(id));
  const message = getErrMsg(err);
  const status = getErrStatus(err);
  if (
    !isMobile ||
    numericIds.length === 0 ||
    !(status === 400 || message.includes("INVALID_ARGUMENT"))
  ) {
    return err;
  }
  return new FirebaseError(
    `${message}\nAndroid and Apple event IDs have the form '<sessionId>_<eventId>' (the last ` +
      `segment of the event's 'name' from 'crashlytics:events:list'), not the numeric 'eventId' ` +
      `field alone: ${numericIds.join(", ")}.`,
    { exit: 1, status, original: getError(err) },
  );
}

export const command = new Command("crashlytics:events:get <eventIds...>")
  .description(`get up to ${MAX_BATCH_GET_EVENTS} Crashlytics events by event ID or resource name`)
  .option("--app <appId>", APP_OPTION_DESCRIPTION)
  .option(
    "--max-frames <number>",
    `maximum stack frames per thread or exception (default: ${DEFAULT_MAX_FRAMES}, ignored when --full is set)`,
  )
  .option("--full", "include all threads, stack frames, logs, and breadcrumbs without truncation")
  .option("-o, --output <path>", OUTPUT_OPTION_DESCRIPTION)
  .withForce("overwrite output file without prompting")
  .help(
    crashlyticsHelp(`Gets up to ${MAX_BATCH_GET_EVENTS} Crashlytics events per call by event ID or full resource name.

Accepted <eventIds...> formats:
  Android/Apple apps:  <sessionId>_<eventId>
                       e.g. 317BC02AF0104B3EB8C748344D55B5BD_2288567459715834720
                       This is the last segment of the event's "name". The numeric "eventId"
                       field on its own is not accepted.
  Web apps:            the web event ID (the last segment of the event's "name",
                       without any ?sessionEventKey=... suffix)
  All apps:            a full resource name: projects/<project>/apps/<appId>/events/<id>
                       (such as an event's "name" or an issue's "sampleEvent")

Find event IDs with 'firebase crashlytics:events:list --app <appId> --issue-id <issueId>',
or use the sample event printed by 'crashlytics:issues:get' and 'crashlytics:reports:get topIssues'.

Examples:
  firebase crashlytics:events:get --app <appId> <sessionId>_<eventId>
  firebase crashlytics:events:get --app <appId> <eventId1> <eventId2> <eventId3>
  firebase crashlytics:events:get --app <appId> projects/<project>/apps/<appId>/events/<id>`),
  )
  .before(requireAuth)
  .action(
    async (eventIds: string[], options: EventsGetOptions): Promise<BatchGetEventsResponse> => {
      const appId = requireAppId(options);
      const rawIds = Array.isArray(eventIds)
        ? eventIds.map((id) => String(id).trim()).filter(Boolean)
        : [];
      if (rawIds.length === 0) {
        throw new FirebaseError("Must specify at least one '<eventId>'.", { exit: 1 });
      }
      if (rawIds.length > MAX_BATCH_GET_EVENTS) {
        throw new FirebaseError(
          `A maximum of ${MAX_BATCH_GET_EVENTS} events can be retrieved in a batch (got ${rawIds.length}). ` +
            `Split the event IDs across multiple 'crashlytics:events:get' calls.`,
          { exit: 1 },
        );
      }

      const maxFrames = parsePositiveIntOption(options.maxFrames, "--max-frames", {
        defaultValue: DEFAULT_MAX_FRAMES,
      });
      const resourceNames = rawIds.map((id) => normalizeEventResourceName(appId, id));

      let response: BatchGetEventsResponse;
      try {
        response = await batchGetEvents(appId, resourceNames);
      } catch (err: unknown) {
        throw withMobileEventIdHint(err, appId, rawIds);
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
    },
  );
