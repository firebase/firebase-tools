import { GOOG_USER_PROJECT_HEADER } from "../apiv2";
import { z } from "zod";
import { cloneDeep } from "lodash";
import { logger } from "../logger";
import { CRASHLYTICS_API_CLIENT, parseProjectNumber, TIMEOUT } from "./utils";
import { ListReportsResponse, Report, TimeGranularity } from "./types";
import {
  ApplicationIdSchema,
  EventFilter,
  EventFilterSchema,
  FilterExpressionSchema,
  filterToUrlSearchParams,
} from "./filters";
import { FirebaseError } from "../error";
import { stringDistance } from "../utils";

const DEFAULT_PAGE_SIZE = 10;

export const CrashlyticsReportSchema = z.string().describe("The name of the Crashlytics report");

export const TimeGranularitySchema = z
  .nativeEnum(TimeGranularity)
  .optional()
  .describe(
    "The granularity of time intervals for the report. Returns one data point per time grain, or a single data point for the entire interval if omitted.",
  );

export const ReportInputSchema = z.object({
  appId: ApplicationIdSchema,
  report: CrashlyticsReportSchema,
  filter: EventFilterSchema,
  filterExpression: FilterExpressionSchema,
  pageSize: z.number().optional().describe("Number of rows to return").default(DEFAULT_PAGE_SIZE),
  granularity: TimeGranularitySchema,
});

export type ReportInput = z.infer<typeof ReportInputSchema>;

export const reportsCache = new Map<string, ListReportsResponse>();

/** A report available for an app, as returned by `listReports`. */
export interface AvailableReport {
  name: string;
  usage?: string;
}

/** Inputs shorter than this are too ambiguous for the subsequence fallback in `suggestReportName`. */
const MIN_SUBSEQUENCE_SUGGESTION_LENGTH = 6;

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (const c of haystack) {
    if (c === needle[i]) i++;
    if (i === needle.length) return true;
  }
  return false;
}

/**
 * Suggests the valid report name the user most likely meant, or undefined if none is a
 * confident match. Matching is case-insensitive and tries, in order:
 * 1. An exact case-insensitive match (`topissues` -> `topIssues`).
 * 2. The closest name by edit distance, within 3 edits and 40% of its length
 *    (`topissue` -> `topIssues`, `appSumary` -> `appSummary`).
 * 3. The only name containing every character of the input in order
 *    (`topDevices` -> `topAppleDevices` on Apple, `topAndroidDevices` on Android).
 * @param reportName The report name the user requested
 * @param validReports The reports available for the app
 */
export function suggestReportName(
  reportName: string,
  validReports: readonly AvailableReport[],
): string | undefined {
  const input = reportName.trim().toLowerCase();
  if (!input) return undefined;
  const caseInsensitiveMatch = validReports.find((r) => r.name.toLowerCase() === input);
  if (caseInsensitiveMatch) return caseInsensitiveMatch.name;

  let closest: string | undefined;
  let closestDistance = Infinity;
  for (const { name } of validReports) {
    const distance = stringDistance(input, name.toLowerCase());
    if (distance < closestDistance) {
      closest = name;
      closestDistance = distance;
    }
  }
  if (closest && closestDistance <= Math.min(3, Math.floor(closest.length * 0.4))) {
    return closest;
  }

  if (input.length >= MIN_SUBSEQUENCE_SUGGESTION_LENGTH) {
    const supersequences = validReports.filter((r) => isSubsequence(input, r.name.toLowerCase()));
    if (supersequences.length === 1) return supersequences[0].name;
  }
  return undefined;
}

/**
 * Error thrown by `getReport` when the report name is empty or not available for the app.
 *
 * When `reportName` is empty, `message` lists every valid report with its usage description so
 * MCP agents can discover available reports (see the Crashlytics reports guide). When `reportName`
 * is non-empty, `message` lists only the report names and points to passing an empty report name;
 * CLI callers should show `conciseMessage()` instead and point to `crashlytics:reports:list`.
 */
export class InvalidReportError extends FirebaseError {
  private readonly suggestion?: string;

  constructor(
    readonly reportName: string,
    readonly appId: string,
    readonly validReports: readonly AvailableReport[],
  ) {
    const suggestion = suggestReportName(reportName, validReports);
    let message: string;
    if (reportName) {
      message = [
        formatConciseInvalidReport({ reportName, appId, validReports, suggestion }),
        "For more information on the usage of each report, pass an empty report name.",
      ].join("\n");
    } else {
      // Empty report names are how MCP agents list the available reports; keep this format stable.
      const descriptions = validReports
        .map((r) => (r.usage ? `  * ${r.name} - ${r.usage}` : `  * ${r.name}`))
        .join("\n");
      message = `Invalid Crashlytics report: . Valid reports are:\n${descriptions}`;
    }
    super(message);
    this.suggestion = suggestion;
  }

  /**
   * A short message for terminals: the valid report names only (no usage descriptions) and a
   * "Did you mean" suggestion when there is a confident match.
   */
  conciseMessage(): string {
    return formatConciseInvalidReport({
      reportName: this.reportName,
      appId: this.appId,
      validReports: this.validReports,
      suggestion: this.suggestion,
    });
  }
}

function formatConciseInvalidReport(opts: {
  reportName: string;
  appId: string;
  validReports: readonly AvailableReport[];
  suggestion?: string;
}): string {
  const { reportName, appId, validReports, suggestion } = opts;
  const lines = reportName
    ? [`Invalid Crashlytics report '${reportName}' for app ${appId}.`]
    : [`Invalid Crashlytics report: a report name is required for app ${appId}.`];
  if (reportName && suggestion) {
    lines.push(`Did you mean '${suggestion}'?`);
  }
  const names = validReports.map((r) => r.name).join(", ");
  lines.push(`Valid reports for this app: ${names}`);
  return lines.join("\n");
}

/**
 * Removes fields from the report which confuse the model
 */
export function simplifyReport(report: Report): Report {
  const simplifiedReport = cloneDeep(report);
  if (!simplifiedReport.groups) return report;
  simplifiedReport.groups.forEach((group) => {
    // Leaves displayName only in each group, which is the appropriate field to use
    if (group.device) {
      delete group.device.model;
      delete group.device.manufacturer;
    }
    if (group.version) {
      delete group.version.buildVersion;
      delete group.version.displayVersion;
    }
    if (group.operatingSystem) {
      delete group.operatingSystem.displayVersion;
      delete group.operatingSystem.os;
    }
  });
  return simplifiedReport;
}

/**
 * Lists all Crashlytics reports available for the given Firebase app.
 * @param appId Firebase app_id
 * @return A ListReportsResponse containing report names and usage descriptions
 */
export async function listReports(appId: string): Promise<ListReportsResponse> {
  const requestProjectNumber = parseProjectNumber(appId);
  logger.debug(`[crashlytics] listReports called with appId: ${appId}`);
  const response = await CRASHLYTICS_API_CLIENT.request<void, ListReportsResponse>({
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      [GOOG_USER_PROJECT_HEADER]: requestProjectNumber,
    },
    path: `/projects/${requestProjectNumber}/apps/${appId}/reports`,
    timeout: TIMEOUT,
  });
  response.body.reports ??= [];
  return response.body;
}

/**
 * Returns a report for Crashlytics events.
 * @param reportName Name of the report to retrieve
 * @param appId Firebase app_id
 * @param filter The report will count only events matching the given filters
 * @param pageSize Number of rows to return, generally defaulting to 10
 * @param granularity Optional time granularity for report metrics
 * @param filterExpression Optional AIP-160 filter expression for custom keys
 * @return A Report object, grouped appropriately with metrics for eventCount and impactedUsers
 */
export async function getReport(
  reportName: string,
  appId: string,
  filter: EventFilter,
  pageSize = DEFAULT_PAGE_SIZE,
  granularity?: TimeGranularity,
  filterExpression?: string,
): Promise<Report> {
  const requestProjectNumber = parseProjectNumber(appId);
  let availableReports = reportsCache.get(appId);
  if (!availableReports) {
    availableReports = await listReports(appId);
    reportsCache.set(appId, availableReports);
  }

  const validReports: AvailableReport[] = [];
  for (const r of availableReports.reports ?? []) {
    const name = r.name?.split("/").pop();
    if (name) {
      validReports.push({ name, usage: r.usage });
    }
  }

  if (!reportName || !validReports.some((r) => r.name === reportName)) {
    throw new InvalidReportError(reportName, appId, validReports);
  }

  const queryParams = filterToUrlSearchParams(filter);
  queryParams.set("page_size", `${pageSize}`);
  if (granularity) {
    queryParams.set("granularity", granularity);
  }
  if (filterExpression) {
    queryParams.set("filter_expression", filterExpression);
  }
  logger.debug(
    `[crashlytics] report ${reportName} called with appId: ${appId} filter: ${queryParams.toString()}, page_size: ${pageSize}`,
  );
  const response = await CRASHLYTICS_API_CLIENT.request<void, Report>({
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      [GOOG_USER_PROJECT_HEADER]: requestProjectNumber,
    },
    path: `/projects/${requestProjectNumber}/apps/${appId}/reports/${reportName}`,
    queryParams: queryParams,
    timeout: TIMEOUT,
  });
  return response.body;
}
