import * as Table from "cli-table3";

import { Command } from "../command";
import {
  APP_OPTION_DESCRIPTION,
  crashlyticsHelp,
  OUTPUT_OPTION_DESCRIPTION,
  CrashlyticsFilterCommandOptions,
  parseEventFilters,
  parsePositiveIntOption,
  requireAppId,
  shortEventId,
  withEventFilterOptions,
  writeOutputFileIfRequested,
} from "../crashlytics/commandUtils";
import { getReport, InvalidReportError } from "../crashlytics/reports";
import { parseAppPlatform } from "../crashlytics/utils";
import { IntervalMetrics, Report, ReportGroup } from "../crashlytics/types";
import { FirebaseError, getErrMsg, getError, getErrStatus } from "../error";
import { logger } from "../logger";
import { AppPlatform } from "../management/apps";
import { requireAuth } from "../requireAuth";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const MAX_CELL_LENGTH = 60;
// The API returns at most this many subgroups per group, so a list this long may be incomplete.
const MAX_SUBGROUPS_PER_GROUP = 100;

/** Reports that are always scoped to a single issue and require `--issue-id`. */
export const REPORTS_REQUIRING_ISSUE_ID: readonly string[] = [
  "topVariants",
  "topBrowsers",
  "topCustomKeys",
];

export interface ReportsGetOptions extends CrashlyticsFilterCommandOptions {
  filter?: string;
  limit?: string | number;
}

interface Dimension {
  headers: string[];
  cells: (group: ReportGroup) => string[];
  hasSampleEvents?: boolean;
  /** Lowercase noun for the truncation hint, e.g. "devices" per "category". */
  noun?: string;
}

interface MetricColumn {
  header: string;
  value: (metrics: IntervalMetrics) => number | string | undefined;
  percent?: boolean;
  always?: boolean;
}

const METRIC_COLUMNS: readonly MetricColumn[] = [
  { header: "Events", value: (m) => m.eventsCount, always: true },
  { header: "Impacted Users", value: (m) => m.impactedUsersCount, always: true },
  { header: "Impacted Sessions", value: (m) => m.impactedSessionsCount },
  { header: "Total Users", value: (m) => m.totalUsersCount },
  { header: "Total Sessions", value: (m) => m.totalSessionsCount },
  { header: "Crash-Free Users", value: (m) => m.crashFreeUsersPercentage, percent: true },
  { header: "Crash-Free Sessions", value: (m) => m.crashFreeSessionsPercentage, percent: true },
];

const DEVICE_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  CATEGORY_MOBILE: "Mobile",
  CATEGORY_TABLET: "Tablet",
  CATEGORY_DESKTOP: "Desktop",
  CATEGORY_TV: "TV",
  CATEGORY_WEARABLE: "Wearable",
  CATEGORY_UNKNOWN: "Unknown",
  CATEGORY_UNSPECIFIED: "Unspecified",
};

function truncate(value?: string, max = MAX_CELL_LENGTH): string {
  if (!value) {
    return "";
  }
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function formatDeviceCategory(deviceType?: string): string {
  if (!deviceType) {
    return "";
  }
  const mapped = DEVICE_CATEGORY_LABELS[deviceType];
  if (mapped) {
    return mapped;
  }
  const normalized = deviceType.replace(/^CATEGORY_/i, "").toLowerCase();
  return normalized ? `${normalized[0].toUpperCase()}${normalized.slice(1)}` : deviceType;
}

function isDeviceCategoryDimension(sampleGroups: readonly ReportGroup[]): boolean {
  return (
    sampleGroups.some((g) => g.operatingSystem?.deviceType) &&
    !sampleGroups.some((g) => g.operatingSystem?.displayName || g.operatingSystem?.os)
  );
}

function dimensionFor(sampleGroups: readonly ReportGroup[]): Dimension {
  const group = sampleGroups[0];
  if (group?.issue) {
    // Web issues have no error type, so omit the column when no group has one.
    const showErrorType = sampleGroups.some((g) => !!g.issue?.errorType);
    return {
      headers: ["Issue ID", "Title", ...(showErrorType ? ["Error Type"] : []), "Sample Event"],
      cells: (g) => [
        g.issue?.id || "",
        truncate(g.issue?.title),
        ...(showErrorType ? [g.issue?.errorType || ""] : []),
        shortEventId(g.issue?.sampleEvent),
      ],
      hasSampleEvents: true,
    };
  }
  if (group?.variant) {
    return {
      headers: ["Variant ID", "Sample Event"],
      cells: (g) => [g.variant?.id || "", shortEventId(g.variant?.sampleEvent)],
      hasSampleEvents: true,
    };
  }
  if (group?.version) {
    return {
      headers: ["Version"],
      cells: (g) => {
        const label = g.version?.displayName || g.version?.displayVersion || "";
        const tracks = (g.version?.tracks || []).map((t) => t.title).filter(Boolean);
        return [tracks.length ? `${label} [${tracks.join(", ")}]` : label];
      },
    };
  }
  if (group?.operatingSystem) {
    if (isDeviceCategoryDimension(sampleGroups)) {
      return {
        headers: ["Device Category"],
        cells: (g) => [formatDeviceCategory(g.operatingSystem?.deviceType)],
        noun: "category",
      };
    }
    return {
      headers: ["Operating System"],
      cells: (g) => [
        g.operatingSystem?.displayName ||
          g.operatingSystem?.os ||
          g.operatingSystem?.type ||
          formatDeviceCategory(g.operatingSystem?.deviceType),
      ],
    };
  }
  if (group?.device) {
    const hasMarketingName = sampleGroups.some((g) => g.device?.marketingName);
    if (hasMarketingName) {
      return {
        headers: ["Device", "Marketing Name"],
        cells: (g) => [
          g.device?.displayName || g.device?.model || "-",
          truncate(g.device?.marketingName) || "-",
        ],
        noun: "devices",
      };
    }
    return {
      headers: ["Device"],
      cells: (g) => [g.device?.displayName || g.device?.model || ""],
      noun: "devices",
    };
  }
  if (group?.browser) {
    return { headers: ["Browser"], cells: (g) => [g.browser?.displayName || ""] };
  }
  if (group?.customAttribute) {
    return {
      headers: ["Key", "Value"],
      cells: (g) => [g.customAttribute?.key || "", truncate(g.customAttribute?.value)],
    };
  }
  if (group?.webMetricsGroup) {
    return { headers: ["Group"], cells: (g) => [g.webMetricsGroup?.id || ""] };
  }
  // Ungrouped reports such as appSummary only have metrics.
  return { headers: [], cells: () => [] };
}

function formatMetric(column: MetricColumn, metrics?: IntervalMetrics): string {
  const raw = metrics ? column.value(metrics) : undefined;
  if (raw === undefined) {
    return column.always ? "0" : "-";
  }
  return column.percent ? `${Number(raw).toFixed(2)}%` : String(raw);
}

function logReport(report: Report, appId: string, limit: number): void {
  const groups = report.groups || [];
  const parentDimension = dimensionFor(groups);
  const allSubgroups = groups.flatMap((g) => g.subgroups || []);
  const subgroupDimension = allSubgroups.length > 0 ? dimensionFor(allSubgroups) : undefined;
  // The API's page size only bounds top-level groups, so cap each group's subgroups here.
  const shownSubgroups = groups.map((g) => (g.subgroups || []).slice(0, limit));
  const renderedMetricGroups = subgroupDimension
    ? groups.flatMap((g, i) => (shownSubgroups[i].length ? shownSubgroups[i] : [g]))
    : groups;
  const metricColumns = METRIC_COLUMNS.filter(
    (col) =>
      col.always ||
      renderedMetricGroups.some(
        (g) => g.metrics?.[0] !== undefined && col.value(g.metrics[0]) !== undefined,
      ),
  );

  const table = new Table({
    head: [
      ...parentDimension.headers,
      ...(subgroupDimension?.headers || []),
      ...metricColumns.map((c) => c.header),
    ],
    style: { head: ["green"] },
  });
  const truncatedGroups: string[] = [];
  for (const [i, group] of groups.entries()) {
    const subgroups = shownSubgroups[i];
    if (subgroupDimension && subgroups.length > 0) {
      const parentCells = parentDimension.cells(group);
      for (const subgroup of subgroups) {
        table.push([
          ...parentCells,
          ...subgroupDimension.cells(subgroup),
          ...metricColumns.map((c) => formatMetric(c, subgroup.metrics?.[0])),
        ]);
      }
      const total = group.subgroups.length;
      if (total > subgroups.length) {
        const totalLabel = total >= MAX_SUBGROUPS_PER_GROUP ? `${total}+` : `${total}`;
        truncatedGroups.push(`${parentCells[0]}: ${subgroups.length} of ${totalLabel}`);
      }
      continue;
    }
    const emptySubgroupCells = subgroupDimension ? subgroupDimension.headers.map(() => "-") : [];
    table.push([
      ...parentDimension.cells(group),
      ...emptySubgroupCells,
      ...metricColumns.map((c) => formatMetric(c, group.metrics?.[0])),
    ]);
  }

  if (report.displayName) {
    logger.info(report.displayName);
  }
  logger.info(table.toString());

  const totalSize = Number(report.totalSize || 0);
  if (totalSize > groups.length && limit < MAX_LIMIT) {
    logger.info(
      `Showing ${groups.length} of ${totalSize} groups. Use '--limit <number>' to show more (up to ${MAX_LIMIT}).`,
    );
  }
  if (truncatedGroups.length > 0) {
    const what = `${subgroupDimension?.noun || "rows"} per ${parentDimension.noun || "group"}`;
    logger.info(
      `Showing the top ${limit} ${what} (${truncatedGroups.join(", ")}). Use '--limit <number>' to show more (up to ${MAX_LIMIT}).`,
    );
  }
  if (parentDimension.hasSampleEvents || subgroupDimension?.hasSampleEvents) {
    logger.info(
      `Run 'firebase crashlytics:events:get --app ${appId} <sampleEvent>' to inspect a sample event.`,
    );
  }
}

/**
 * Returns the trimmed `--filter` expression, rejecting it where the API does not support custom
 * key filters: Android and Apple apps, and the topIssues report. Syntax is validated by the API.
 */
function parseReportFilterOption(
  filter: string | undefined,
  appId: string,
  report: string,
): string | undefined {
  const expression = filter?.trim();
  if (!expression) {
    return undefined;
  }
  const platform = parseAppPlatform(appId);
  if (platform && platform !== AppPlatform.WEB) {
    throw new FirebaseError(
      `--filter (custom key filter expression) is only supported for web apps, but ${appId} is an ` +
        `Android or Apple app. Use flags such as --issue-id, --versions, --os-names, or ` +
        `--device-names to filter mobile reports.`,
      { exit: 1 },
    );
  }
  if (report === "topIssues") {
    throw new FirebaseError("--filter is not supported for the topIssues report.", { exit: 1 });
  }
  return expression;
}

export const command = withEventFilterOptions(new Command("crashlytics:reports:get <report>"))
  .description("get a Crashlytics report, such as top issues or top versions")
  .option("--app <appId>", APP_OPTION_DESCRIPTION)
  .option(
    "--filter <expression>",
    "custom key filter expression for web reports (e.g. 'custom_keys.env = \"prod\"'; not supported for topIssues). " +
      "Use --issue-id, --versions, and the other filter flags for everything else.",
  )
  .option(
    "-n, --limit <number>",
    `maximum number of groups to return (1-${MAX_LIMIT}, default: ${DEFAULT_LIMIT})`,
  )
  .option("-o, --output <path>", OUTPUT_OPTION_DESCRIPTION)
  .withForce("overwrite output file without prompting")
  .help(
    crashlyticsHelp(`Gets a Crashlytics report: event, user, and session counts grouped by a dimension such as
issue, version, operating system, device, browser, or custom key.

Available reports differ between Android/Apple and web apps. Run
'firebase crashlytics:reports:list --app <appId>' to see the reports for your app.

--issue-id is required for the topVariants, topBrowsers, and topCustomKeys reports,
not supported for topIssues (use 'crashlytics:issues:get' instead), and optional for all other reports.

Custom Key Filtering (--filter, web apps only, not supported for topIssues):
  Filter web reports by Crashlytics custom keys using AIP-160 syntax:
  - Exact match:    --filter 'custom_keys.env = "prod"'
  - Key presence:   --filter 'custom_keys.experiment_id:*'
  - Multiple keys:  --filter 'custom_keys.env = "prod" AND custom_keys.role = "admin"'
  - Multiple vals:  --filter 'custom_keys.env = "prod" OR custom_keys.env = "staging"'
  Values must be double-quoted. Only '=' and ':' are supported (no NOT, !=, <, >, or wildcards
  in values), and OR is only supported between values of the same key.

Examples:
  firebase crashlytics:reports:get --app <appId> topIssues
  firebase crashlytics:reports:get --app <appId> --limit 5 --error-types FATAL topIssues
  firebase crashlytics:reports:get --app <appId> --issue-id <issueId> topVariants
  firebase crashlytics:reports:get --app <appId> --start-time 2026-11-01T00:00:00Z appSummary
  firebase crashlytics:reports:get --app <webAppId> --filter 'custom_keys.env = "prod"' topVersions`),
  )
  .before(requireAuth)
  .action(async (reportName: string, options: ReportsGetOptions): Promise<Report> => {
    const appId = requireAppId(options);
    const report = typeof reportName === "string" ? reportName.trim() : "";
    if (!report) {
      throw new FirebaseError(
        `Must specify '<report>'. Run 'firebase crashlytics:reports:list --app ${appId}' to see available reports.`,
        { exit: 1 },
      );
    }
    const limit = parsePositiveIntOption(options.limit, "--limit", {
      defaultValue: DEFAULT_LIMIT,
      max: MAX_LIMIT,
    });
    const filter = parseEventFilters(options, appId);
    if (REPORTS_REQUIRING_ISSUE_ID.includes(report) && !filter?.issueId) {
      throw new FirebaseError(
        `The '${report}' report requires '--issue-id <id>'. Run 'firebase crashlytics:reports:get --app ${appId} topIssues' to find issue IDs.`,
        { exit: 1 },
      );
    }

    if (report === "topIssues" && filter?.issueId) {
      throw new FirebaseError(
        `The 'topIssues' report does not support '--issue-id'. Run 'firebase crashlytics:issues:get --app ${appId} ${filter.issueId}' to inspect a single issue.`,
        { exit: 1 },
      );
    }

    const filterExpression = parseReportFilterOption(options.filter, appId, report);

    let response: Report;
    try {
      response = await getReport(report, appId, filter, limit, undefined, filterExpression);
    } catch (err: unknown) {
      if (err instanceof InvalidReportError) {
        throw new FirebaseError(
          `${err.conciseMessage()}\nRun 'firebase crashlytics:reports:list --app ${appId}' for report descriptions.`,
          { exit: 1, original: err },
        );
      }
      const message = getErrMsg(err);
      const status = getErrStatus(err);
      if (filterExpression && (status === 400 || message.includes("INVALID_ARGUMENT"))) {
        throw new FirebaseError(
          `${message}\nSee 'firebase crashlytics:reports:get --help' for --filter syntax and examples.`,
          { exit: 1, status, original: getError(err) },
        );
      }
      throw err;
    }

    if (await writeOutputFileIfRequested(response, options)) {
      return response;
    }
    if (!response.groups?.length) {
      logger.info(`No results for the '${report}' report with the given filters.`);
      return response;
    }
    logReport(response, appId, limit);
    return response;
  });
