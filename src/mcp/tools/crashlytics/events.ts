import { CallToolResult } from "@modelcontextprotocol/sdk/types";
import { z } from "zod";
import { batchGetEvents, listEvents, toText } from "../../../crashlytics/events";
import {
  ApplicationIdSchema,
  EventFilterSchema,
  FilterExpressionSchema,
  validateEventFilters,
} from "../../../crashlytics/filters";
import { BatchGetEventsResponse, ListEventsResponse } from "../../../crashlytics/types";
import { RESOURCE_CONTENT as forceAppIdGuide } from "../../resources/guides/app_id";
import { tool } from "../../tool";

export const list_events = tool(
  "crashlytics",
  {
    name: "list_events",
    description: `Use this to list the most recent events matching the given filters, including custom-key filters via 'filterExpression'.
      Requires 'filter.issueId'. Can be used to fetch sample crashes and exceptions for an issue,
      which will include stack traces and other data useful for debugging.`,
    humanReadableDescription:
      "List recent crash and exception events matching specified filters for an issue.",
    inputSchema: z.object({
      appId: ApplicationIdSchema,
      filter: EventFilterSchema,
      filterExpression: FilterExpressionSchema,
      pageSize: z.number().describe("Number of rows to return").default(1),
      maxFrames: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Maximum number of stack frames to include per thread, exception, or error. Defaults to 20; raise it when the frames you need are deeper in the trace.",
        ),
    }),
    annotations: {
      title: "List Crashlytics Events",
      readOnlyHint: true,
    },
    _meta: {
      requiresAuth: true,
    },
  },
  async ({ appId, filter, filterExpression, pageSize, maxFrames }) => {
    const result: CallToolResult = { content: [] };
    if (!appId) {
      result.isError = true;
      result.content.push({ type: "text", text: "Must specify 'appId' parameter" });
      result.content.push({ type: "text", text: forceAppIdGuide });
    }
    if (!filter || !filter.issueId) {
      result.isError = true;
      result.content.push({
        type: "text",
        text: `Must specify 'filter.issueId' parameter (required even when 'filter.issueVariantId' is set; look up the parent issue ID via 'crashlytics_get_report' with 'topIssues' or from the Firebase console URL).`,
      });
    } else {
      try {
        filter = validateEventFilters(filter, appId);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        result.isError = true;
        result.content.push({ type: "text", text: `Error: ${message}` });
      }
    }
    if (result.content.length > 0) {
      // There are errors or guides the agent must read
      return result;
    }
    // Otherwise continue and list events
    const response: ListEventsResponse = await listEvents(
      appId,
      filter,
      pageSize,
      filterExpression,
    );
    return {
      content: [{ type: "text", text: toText(response.events || [], { maxFrames }) }],
    };
  },
);

export const batch_get_events = tool(
  "crashlytics",
  {
    name: "batch_get_events",
    description: `Gets specific events by resource name.
      Can be used to fetch sample crashes and exceptions for an issue,
      which will include stack traces and other data useful for debugging.`,
    humanReadableDescription:
      "Retrieve sample crash and exception events by resource name for debugging.",
    inputSchema: z.object({
      appId: ApplicationIdSchema,
      names: z
        .array(z.string())
        .describe(
          "An array of the event resource names, as found in the sampleEvent field in reports.",
        ),
      maxFrames: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Maximum number of stack frames to include per thread, exception, or error. Defaults to 20; raise it when the frames you need are deeper in the trace.",
        ),
    }),
    annotations: {
      title: "Batch Get Crashlytics Events",
      readOnlyHint: true,
    },
    _meta: {
      requiresAuth: true,
    },
  },
  async ({ appId, names, maxFrames }) => {
    const result: CallToolResult = { content: [] };
    if (!appId) {
      result.isError = true;
      result.content.push({ type: "text", text: "Must specify 'appId' parameter." });
      result.content.push({ type: "text", text: forceAppIdGuide });
    }
    if (!names || names.length === 0) {
      result.isError = true;
      result.content.push({
        type: "text",
        text: "Must provide event resource names in name parameter.",
      });
    }
    if (result.content.length > 0) {
      // There are errors or guides the agent must read
      return result;
    }
    // Otherwise continue and get events
    const response: BatchGetEventsResponse = await batchGetEvents(appId, names);
    return {
      content: [{ type: "text", text: toText(response.events || [], { maxFrames }) }],
    };
  },
);
