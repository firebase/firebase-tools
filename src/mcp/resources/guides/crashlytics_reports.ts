import { resource } from "../../resource";

const RESOURCE_CONTENT = `
### Crashlytics Reports

Aggregate metrics for all of the events sent to Crashlytics are available as reports.

### Useful Reports

  * The "appSummary" report provides overall app health metrics, including crash-free users and crash-free sessions percentages. 
    Combine it with \`granularity\` (such as \`TIME_GRANULARITY_DAY\` or \`TIME_GRANULARITY_HOUR\`) to analyze stability trends over time.
  
  * The "releaseVersions" report groups metrics by the most recent release versions, making it ideal for comparing adoption and crash-free rates across recent releases.
    Release versions are the Google Play production track versions for Android apps linked to Google Play, or otherwise versions with significant recent usage.
    Debug, internal test, and other low-usage builds are omitted, so use the "topVersions" report to see non-release versions.
    This report does not support version filters. The report list returned for an empty report name describes the exact criteria.
  
  * The "topIssues" report is comparable to the default view on the Crashlytics web dashboard. 
    Use this report to prioritize which issues are impacting the most users.
    Apply appropriate filters for time interval based on the user's query. 
    Report responses grouped by issue will include a sample event URI. 
    Use the "crashlytics_batch_get_events" tool to fetch the complete record for any sample event.
    When investigating an issue, use the appropriate top devices and top operating systems reports to understand what systems are impacted by the problem. 
    Pass the "issueId" in the filter to narrow any report to a specific issue.

Agents can retrieve a full list of available reports by passing an empty report name.

Report responses contain the following metrics:

  - eventsCount: the number of events matching
  - impactedUsersCount: the number of distinct end users in all the matching events
  - impactedSessionsCount: the number of distinct sessions in all the matching events
  - totalUsersCount: the total number of distinct active users
  - totalSessionsCount: the total number of distinct active sessions
  - crashFreeUsersPercentage: percentage of crash-free users (mobile only)
  - crashFreeSessionsPercentage: percentage of crash-free sessions (mobile only)

Report responses are grouped by one of the following dimensions (or cover the entire app for \`appSummary\`):

  - app version
  - issue
  - variant
  - operating system
  - mobile device type (mobile only)
  - browser (web only)
  - custom key (via \`topCustomKeys\`, web only)

### Time Granularity

The \`granularity\` parameter controls how metrics are bucketed over the requested time interval:

  * \`TIME_GRANULARITY_NONE\`: Returns a single aggregated interval covering the entire requested time range (default when \`granularity\` is omitted).
  * \`TIME_GRANULARITY_HOUR\`: Returns one metrics entry per hour across the requested time range.
  * \`TIME_GRANULARITY_DAY\`: Returns one metrics entry per day across the requested time range.

### Filters

When setting report filters adhere to the following instructions.

  * Issue Filtering:
    * \`filter.issueId\` is required for the \`topVariants\`, \`topBrowsers\`, and \`topCustomKeys\` reports (as well as \`crashlytics_list_events\`), not supported for \`topIssues\`, and optional for all other reports.
    * For mobile apps, use the \`issueErrorTypes\` field to focus on events of different fatalities:
      * FATAL: native crashes, which caused the app to exit.
      * NON_FATAL: uncaught or manually reported exceptions, which did not crash the app.
      * ANR: "app not responding" events, only relevant on Android platforms.

  * Time Interval:
    * For a custom time range, you must specify both intervalStartTime and intervalEndTime.
    * The specified time range must be within the last 90 days.
    * If you don't provide a time range, it will default to the last 7 days.

  * Display Names (for app versions, operating systems, and devices):
    * The values for versionDisplayNames,operatingSystemDisplayNames, and deviceDisplayNames must be obtained from the displayName field of a previous API response.
    * These display names must match specific formats:
      * Device: 'manufacturer (device)'
      * Operating System: 'os (version)'
      * App Version: 'version (build)'

### Custom Keys

  * **\`topCustomKeys\` Report (web only):**
    * Groups event counts by custom key-value pairs (\`customAttribute.key\` and \`customAttribute.value\`) attached to events for an issue.
    * Requires \`filter.issueId\` to be set to the target issue ID.
    * On mobile apps, inspect custom keys on sample events via \`crashlytics_batch_get_events\` or \`crashlytics_list_events\` instead.

  * **Custom-Key Filtering (\`filterExpression\`):**
    * Filter events by custom keys using AIP-160 syntax on \`custom_keys.<key>\`:
      * Exact value match: \`custom_keys.env = "prod"\`
      * Key presence (any value): \`custom_keys.experiment_id:*\`
      * \`AND\` across different keys: \`custom_keys.env = "prod" AND custom_keys.role = "admin"\`
      * \`OR\` within a single key: \`custom_keys.env = "prod" OR custom_keys.env = "staging"\` (\`OR\` is only supported between values of the same key)
    * **Platform & Report Support:**
      * For \`crashlytics_get_report\`, \`filterExpression\` is **only supported on web apps** (except \`topIssues\`, which does not support \`filterExpression\`); check the report's \`usage\` description to see whether a report supports \`filterExpression\`.
      * For \`crashlytics_list_events\`, \`filterExpression\` is supported across platforms (and \`filter.issueId\` is always required).
      * Web reports do not include crash-free percentage metrics (\`crashFreeUsersPercentage\` and \`crashFreeSessionsPercentage\` are mobile only).

### How to Display Issues

When displaying a list of issues, use the following format:

  1. Issue <full issue id>
    * <the issue title>
    * <the issue subtitle>
    * **Description:** <a discription of the issue based on information from the tool response>
`.trim();

export const crashlytics_reports = resource(
  {
    uri: "firebase://guides/crashlytics/reports",
    name: "crashlytics_reports_guide",
    title: "Firebase Crashlytics Reports Guide",
    description:
      "Guides the coding agent through requesting Crashlytics reports, including setting appropriate filters and how to understand the metrics. The agent should read this guide before requesting any report.",
  },
  async (uri) => {
    return {
      contents: [{ uri, type: "text", text: RESOURCE_CONTENT }],
    };
  },
);
