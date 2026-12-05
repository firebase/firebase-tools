import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as sinon from "sinon";

import { command, REPORTS_REQUIRING_ISSUE_ID } from "./crashlytics-reports-get";
import * as commandUtils from "../crashlytics/commandUtils";
import * as reports from "../crashlytics/reports";
import { ErrorType, IntervalMetrics, Report, ReportGroup } from "../crashlytics/types";
import { FirebaseError } from "../error";
import { logger } from "../logger";

chai.use(chaiAsPromised);
const expect = chai.expect;

function metrics(values: Partial<IntervalMetrics>): IntervalMetrics[] {
  return [
    {
      startTime: "2026-11-01T00:00:00Z",
      endTime: "2026-11-08T00:00:00Z",
      eventsCount: 0,
      impactedUsersCount: 0,
      ...values,
    } as IntervalMetrics,
  ];
}

describe("crashlytics:reports:get", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const iosAppId = "1:1234567890:ios:abcdef1234567890";
  const webAppId = "1:1234567890:web:abcdef1234567890";
  const topIssuesReport: Report = {
    name: `projects/1234567890/apps/${appId}/reports/topIssues`,
    displayName: "Top Issues",
    totalSize: 25,
    groups: [
      {
        issue: {
          id: "issue_1",
          title: "MainActivity.onCreate",
          errorType: ErrorType.FATAL,
          sampleEvent: `projects/1234567890/apps/${appId}/events/sess1_evt1`,
        },
        metrics: metrics({ eventsCount: 120, impactedUsersCount: 45 }),
        subgroups: [],
      },
    ],
  };

  let getReportStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;

  function loggedOutput(): string {
    return loggerInfoStub.args.map((args: unknown[]) => args.join(" ")).join("\n");
  }

  beforeEach(() => {
    sinon.stub(command, "prepare").resolves();
    (command as unknown as { befores: unknown[] }).befores = [];
    getReportStub = sinon.stub(reports, "getReport").resolves(topIssuesReport);
    loggerInfoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
    sinon.restore();
  });

  it("should throw when --app is missing", async () => {
    await expect(command.runner()("topIssues", {})).to.be.rejectedWith(
      FirebaseError,
      "Must specify '--app <appId>'",
    );
    expect(getReportStub.called).to.be.false;
  });

  it("should require --issue-id for issue-scoped reports", async () => {
    for (const report of REPORTS_REQUIRING_ISSUE_ID) {
      await expect(command.runner()(report, { app: appId })).to.be.rejectedWith(
        FirebaseError,
        `The '${report}' report requires '--issue-id <id>'`,
      );
    }
    expect(getReportStub.called).to.be.false;
  });

  it("should reject --issue-id for the topIssues report and point to issues:get", async () => {
    await expect(
      command.runner()("topIssues", { app: appId, issueId: "issue_1" }),
    ).to.be.rejectedWith(
      FirebaseError,
      `Run 'firebase crashlytics:issues:get --app ${appId} issue_1' to inspect a single issue.`,
    );
    expect(getReportStub.called).to.be.false;
  });

  it("should reject --limit outside 1-100", async () => {
    for (const limit of ["0", "101"]) {
      await expect(command.runner()("topIssues", { app: appId, limit })).to.be.rejectedWith(
        FirebaseError,
        "--limit",
      );
    }
    expect(getReportStub.called).to.be.false;
  });

  it("should pass the report name, parsed filters, and limit to getReport", async () => {
    await command.runner()("topIssues", {
      app: appId,
      limit: "5",
      errorTypes: "FATAL",
      versions: "1.2.0 (12)",
    });

    expect(
      getReportStub.calledOnceWithExactly(
        "topIssues",
        appId,
        sinon.match({ issueErrorTypes: ["FATAL"], versionDisplayNames: ["1.2.0 (12)"] }),
        5,
        undefined,
        undefined,
      ),
    ).to.be.true;
  });

  describe("--filter", () => {
    it("should pass the trimmed --filter as the filter expression for web reports", async () => {
      await command.runner()("topVersions", {
        app: webAppId,
        filter: '  custom_keys.env = "prod" AND custom_keys.tier:*  ',
      });

      expect(
        getReportStub.calledOnceWithExactly(
          "topVersions",
          webAppId,
          sinon.match.object,
          10,
          undefined,
          'custom_keys.env = "prod" AND custom_keys.tier:*',
        ),
      ).to.be.true;
    });

    it("should reject --filter for Android and Apple apps", async () => {
      for (const app of [appId, iosAppId]) {
        await expect(
          command.runner()("topVersions", { app, filter: 'custom_keys.env = "prod"' }),
        ).to.be.rejectedWith(
          FirebaseError,
          `--filter (custom key filter expression) is only supported for web apps, but ${app} is an ` +
            `Android or Apple app. Use flags such as --issue-id, --versions, --os-names, or ` +
            `--device-names to filter mobile reports.`,
        );
      }
      expect(getReportStub.called).to.be.false;
    });

    it("should reject --filter for the topIssues report", async () => {
      await expect(
        command.runner()("topIssues", { app: webAppId, filter: 'custom_keys.env = "prod"' }),
      ).to.be.rejectedWith(FirebaseError, "--filter is not supported for the topIssues report.");
      expect(getReportStub.called).to.be.false;
    });

    it("should append a --help hint when the API rejects --filter with HTTP 400", async () => {
      getReportStub.rejects(
        new FirebaseError("Request contains an invalid argument.", { status: 400 }),
      );

      await expect(
        command.runner()("topVersions", {
          app: webAppId,
          filter: 'custom_keys.severity = "ERROR"',
        }),
      ).to.be.rejectedWith(
        FirebaseError,
        "Request contains an invalid argument.\nSee 'firebase crashlytics:reports:get --help' for --filter syntax and examples.",
      );
    });

    it("should not add the --filter hint to HTTP 400 errors without --filter", async () => {
      const error = new FirebaseError("Request contains an invalid argument.", { status: 400 });
      getReportStub.rejects(error);

      await expect(command.runner()("topVersions", { app: webAppId })).to.be.rejectedWith(error);
    });
  });

  it("should default --limit to 10", async () => {
    await command.runner()("topIssues", { app: appId });

    expect(getReportStub.firstCall.args[3]).to.equal(10);
  });

  it("should show the Error Type column when issues have an error type", async () => {
    await command.runner()("topIssues", { app: appId });

    expect(loggedOutput()).to.include("Error Type");
    expect(loggedOutput()).to.include("FATAL");
  });

  it("should omit the empty Error Type column for web issues", async () => {
    getReportStub.resolves({
      displayName: "Top Issues",
      groups: [
        {
          issue: {
            id: "web_issue_1",
            title: "TypeError: x is undefined",
            sampleEvent: `projects/my-project/apps/${webAppId}/events/evt1?sessionEventKey=sess-1`,
          },
          metrics: metrics({ eventsCount: 10, impactedUsersCount: 5 }),
          subgroups: [],
        },
      ],
    } as Report);

    await command.runner()("topIssues", { app: webAppId });

    expect(loggedOutput()).to.include("web_issue_1");
    expect(loggedOutput()).to.not.include("Error Type");
    expect(loggedOutput()).to.include("evt1");
    expect(loggedOutput()).to.not.include("projects/my-project");
    expect(loggedOutput()).to.not.include("sessionEventKey");
  });

  const iosReports = [
    { name: "topIssues", usage: "Metrics grouped by issue." },
    { name: "topAppleDevices", usage: "Metrics grouped by Apple device." },
    { name: "appSummary", usage: "High-level health summary." },
  ];

  async function runnerError(reportName: string, options: object): Promise<FirebaseError> {
    const err = await command
      .runner()(reportName, options)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).to.be.instanceOf(FirebaseError);
    return err as FirebaseError;
  }

  it("should print a concise invalid report error without report descriptions", async () => {
    getReportStub.rejects(new reports.InvalidReportError("topissue", iosAppId, iosReports));

    const err = await runnerError("topissue", { app: iosAppId });

    expect(err.message).to.equal(
      [
        `Invalid Crashlytics report 'topissue' for app ${iosAppId}.`,
        "Did you mean 'topIssues'?",
        "Valid reports for this app: topIssues, topAppleDevices, appSummary",
        `Run 'firebase crashlytics:reports:list --app ${iosAppId}' for report descriptions.`,
      ].join("\n"),
    );
    expect(err.message).to.not.include("Metrics grouped by");
    expect(err.message).to.not.include("High-level health summary");
    expect(err.exit).to.equal(1);
  });

  it("should not add a reports:list hint to unrelated errors", async () => {
    getReportStub.rejects(new FirebaseError("Request failed"));

    const err = await runnerError("topIssues", { app: appId });

    expect(err.message).to.equal("Request failed");
  });

  it("should render issue groups with sample events, a paging hint, and an events:get hint", async () => {
    const result = await command.runner()("topIssues", { app: appId });

    const output = loggedOutput();
    expect(output).to.include("Top Issues");
    expect(output).to.include("issue_1");
    expect(output).to.include("MainActivity.onCreate");
    expect(output).to.include("FATAL");
    expect(output).to.include("sess1_evt1");
    expect(output).to.include("120");
    expect(output).to.include("45");
    expect(output).to.include("Showing 1 of 25 groups");
    expect(output).to.include("crashlytics:events:get");
    expect(result).to.deep.equal(topIssuesReport);
  });

  it("should render ungrouped appSummary metrics including crash-free percentages", async () => {
    getReportStub.resolves({
      groups: [
        {
          metrics: metrics({
            eventsCount: 10,
            impactedUsersCount: 4,
            totalUsersCount: 800,
            crashFreeUsersPercentage: 99.5,
          }),
          subgroups: [],
        },
      ],
    });

    await command.runner()("appSummary", { app: appId });

    const output = loggedOutput();
    expect(output).to.include("Crash-Free Users");
    expect(output).to.include("99.50%");
    expect(output).to.include("800");
    expect(output).to.not.include("Crash-Free Sessions");
  });

  it("should render web browser groups without mobile-only metric columns", async () => {
    getReportStub.resolves({
      groups: [
        {
          browser: { displayName: "Chrome (123)" },
          metrics: metrics({ eventsCount: 9, impactedUsersCount: 3, impactedSessionsCount: 7 }),
          subgroups: [],
        },
      ],
    });

    await command.runner()("topBrowsers", { app: webAppId, issueId: "issue_1" });

    const output = loggedOutput();
    expect(output).to.include("Chrome (123)");
    expect(output).to.include("Impacted Sessions");
    expect(output).to.not.include("Crash-Free");
  });

  it("should render custom key groups as key and value columns", async () => {
    getReportStub.resolves({
      groups: [
        {
          customAttribute: { key: "env", value: "prod" },
          metrics: metrics({ eventsCount: 5, impactedUsersCount: 2 }),
          subgroups: [],
        },
      ],
    });

    await command.runner()("topCustomKeys", { app: webAppId, issueId: "issue_1" });

    const output = loggedOutput();
    expect(output).to.include("Key");
    expect(output).to.include("env");
    expect(output).to.include("prod");
  });

  it("should render topAppleDevices with device categories and Apple device subgroups", async () => {
    const appleDevicesReport: Report = {
      name: `projects/1234567890/apps/${iosAppId}/reports/topAppleDevices`,
      displayName: "Top Apple Devices",
      totalSize: 2,
      groups: [
        {
          operatingSystem: { deviceType: "CATEGORY_MOBILE" },
          metrics: metrics({ eventsCount: 68, impactedUsersCount: 53, impactedSessionsCount: 0 }),
          subgroups: [
            {
              device: {
                manufacturer: "Apple",
                companyName: "Apple",
                model: "iPhone16,1",
                marketingName: "iPhone 15 Pro",
                displayName: "Apple (iPhone16,1)",
              },
              metrics: metrics({
                eventsCount: 40,
                impactedUsersCount: 30,
                impactedSessionsCount: 0,
              }),
              subgroups: [],
            },
            {
              device: {
                manufacturer: "Apple",
                companyName: "Apple",
                model: "iPhone14,7",
                marketingName: "iPhone 14",
                displayName: "Apple (iPhone14,7)",
              },
              metrics: metrics({
                eventsCount: 28,
                impactedUsersCount: 23,
                impactedSessionsCount: 0,
              }),
              subgroups: [],
            },
          ],
        },
        {
          operatingSystem: { deviceType: "CATEGORY_TABLET" },
          metrics: metrics({ eventsCount: 6, impactedUsersCount: 6, impactedSessionsCount: 0 }),
          subgroups: [
            {
              device: {
                manufacturer: "Apple",
                companyName: "Apple",
                model: "iPad12,1",
                marketingName: "iPad (9th generation)",
                displayName: "Apple (iPad12,1)",
              },
              metrics: metrics({
                eventsCount: 6,
                impactedUsersCount: 6,
                impactedSessionsCount: 0,
              }),
              subgroups: [],
            },
          ],
        },
      ],
    };
    getReportStub.resolves(appleDevicesReport);

    const result = await command.runner()("topAppleDevices", { app: iosAppId });

    const output = loggedOutput();
    expect(output).to.include("Top Apple Devices");
    expect(output).to.include("Device Category");
    expect(output).to.include("Marketing Name");
    expect(output).to.not.include("Operating System");
    expect(output).to.include("Mobile");
    expect(output).to.include("Tablet");
    expect(output).to.include("Apple (iPhone16,1)");
    expect(output).to.include("iPhone 15 Pro");
    expect(output).to.include("Apple (iPhone14,7)");
    expect(output).to.include("iPhone 14");
    expect(output).to.include("Apple (iPad12,1)");
    expect(output).to.include("iPad (9th generation)");
    expect(output).to.include("40");
    expect(output).to.include("28");
    expect(output).to.not.include("per category");
    expect(result).to.deep.equal(appleDevicesReport);
  });

  describe("topAppleDevices with more devices than --limit", () => {
    function appleDevices(count: number): ReportGroup[] {
      return Array.from({ length: count }, (_, i) => ({
        device: { displayName: `Apple (iPhone${i + 1},1)` },
        metrics: metrics({ eventsCount: count - i, impactedUsersCount: 1 }),
        subgroups: [],
      }));
    }

    function categoryReport(mobileCount: number): Report {
      return {
        displayName: "Top Apple Devices",
        groups: [
          {
            operatingSystem: { deviceType: "CATEGORY_MOBILE" },
            metrics: metrics({ eventsCount: 500, impactedUsersCount: 90 }),
            subgroups: appleDevices(mobileCount),
          },
          {
            operatingSystem: { deviceType: "CATEGORY_TABLET" },
            metrics: metrics({ eventsCount: 6, impactedUsersCount: 3 }),
            subgroups: appleDevices(3),
          },
        ],
      };
    }

    it("should cap devices per category and name the truncated categories", async () => {
      const report = categoryReport(12);
      getReportStub.resolves(report);

      const result = await command.runner()("topAppleDevices", { app: iosAppId, limit: "5" });

      const output = loggedOutput();
      expect(output).to.include("Apple (iPhone5,1)");
      expect(output).to.not.include("Apple (iPhone6,1)");
      expect(output).to.include(
        "Showing the top 5 devices per category (Mobile: 5 of 12). Use '--limit <number>' to show more (up to 100).",
      );
      // --json and --output still receive every device.
      expect(result).to.deep.equal(report);
    });

    it("should mark the total as a lower bound when the API's subgroup cap is reached", async () => {
      getReportStub.resolves(categoryReport(100));

      await command.runner()("topAppleDevices", { app: iosAppId });

      expect(loggedOutput()).to.include(
        "Showing the top 10 devices per category (Mobile: 10 of 100+).",
      );
    });
  });

  it("should render device category rows without Operating System header when subgroups are empty", async () => {
    getReportStub.resolves({
      displayName: "Top Apple Devices",
      groups: [
        {
          operatingSystem: { deviceType: "CATEGORY_TV" },
          metrics: metrics({ eventsCount: 12, impactedUsersCount: 8 }),
          subgroups: [],
        },
        {
          operatingSystem: { deviceType: "CATEGORY_VISION" },
          metrics: metrics({ eventsCount: 3, impactedUsersCount: 2 }),
          subgroups: [],
        },
      ],
    });

    await command.runner()("topAppleDevices", { app: iosAppId });

    const output = loggedOutput();
    expect(output).to.include("Device Category");
    expect(output).to.not.include("Operating System");
    expect(output).to.include("TV");
    expect(output).to.include("Vision");
    expect(output).to.include("12");
  });

  it("should handle mixed empty and populated subgroups without marketingName", async () => {
    getReportStub.resolves({
      displayName: "Top Apple Devices",
      groups: [
        {
          operatingSystem: { deviceType: "CATEGORY_MOBILE" },
          metrics: metrics({ eventsCount: 15, impactedUsersCount: 10 }),
          subgroups: [
            {
              device: { displayName: "Apple (iPhone16,1)" },
              metrics: metrics({ eventsCount: 15, impactedUsersCount: 10 }),
              subgroups: [],
            },
          ],
        },
        {
          operatingSystem: { deviceType: "CATEGORY_WEARABLE" },
          metrics: metrics({ eventsCount: 2, impactedUsersCount: 2 }),
          subgroups: [],
        },
      ],
    });

    await command.runner()("topAppleDevices", { app: iosAppId });

    const output = loggedOutput();
    expect(output).to.include("Device Category");
    expect(output).to.not.include("Marketing Name");
    expect(output).to.not.include("Operating System");
    expect(output).to.include("Mobile");
    expect(output).to.include("Apple (iPhone16,1)");
    expect(output).to.include("Wearable");
  });

  it("should still render topOperatingSystems with Operating System header", async () => {
    getReportStub.resolves({
      displayName: "Top Operating Systems",
      groups: [
        {
          operatingSystem: {
            os: "iOS",
            displayVersion: "17.5",
            displayName: "iOS (17.5)",
          },
          metrics: metrics({ eventsCount: 50, impactedUsersCount: 25 }),
          subgroups: [],
        },
      ],
    });

    await command.runner()("topOperatingSystems", { app: iosAppId });

    const output = loggedOutput();
    expect(output).to.include("Operating System");
    expect(output).to.not.include("Device Category");
    expect(output).to.include("iOS (17.5)");
  });

  it("should render topAndroidDevices with Device and optional Marketing Name columns", async () => {
    getReportStub.resolves({
      displayName: "Top Android Devices",
      groups: [
        {
          device: {
            displayName: "samsung (SM-S921B)",
            marketingName: "Galaxy S24",
          },
          metrics: metrics({ eventsCount: 90, impactedUsersCount: 40 }),
          subgroups: [],
        },
      ],
    });

    await command.runner()("topAndroidDevices", { app: appId });

    const output = loggedOutput();
    expect(output).to.include("Marketing Name");
    expect(output).to.include("samsung (SM-S921B)");
    expect(output).to.include("Galaxy S24");
  });

  it("should log an empty-state message when there are no groups", async () => {
    getReportStub.resolves({ groups: [] });

    const result = await command.runner()("topIssues", { app: appId });

    expect(loggedOutput()).to.include(
      "No results for the 'topIssues' report with the given filters.",
    );
    expect(result).to.deep.equal({ groups: [] });
  });

  it("should write raw JSON and skip the table when --output is set", async () => {
    const writeStub = sinon.stub(commandUtils, "writeOutputFileIfRequested").resolves(true);

    const result = await command.runner()("topIssues", { app: appId, output: "/tmp/report.json" });

    expect(writeStub.firstCall.args[0]).to.deep.equal(topIssuesReport);
    expect(loggerInfoStub.called).to.be.false;
    expect(result).to.deep.equal(topIssuesReport);
  });
});
