import { expect } from "chai";
import { load } from "js-yaml";
import * as sinon from "sinon";
import * as reports from "../../../crashlytics/reports";
import { TimeGranularity } from "../../../crashlytics/types";
import { McpContext } from "../../types";
import { get_report } from "./reports";

const APP_ID = "1:1234567890:android:abcdef1234567890";
const WEB_APP_ID = "1:1234567890:web:abcdef1234567890";
const MOCK_CONTEXT = {} as McpContext;

describe("crashlytics get_report MCP tool", () => {
  let sandbox: sinon.SinonSandbox;
  let getReportStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    getReportStub = sandbox.stub(reports, "getReport");
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("mentions custom-key filtering, topCustomKeys, and report usage in description", () => {
    expect(get_report.mcp.description).to.include("topCustomKeys");
    expect(get_report.mcp.description).to.include("filterExpression");
    expect(get_report.mcp.description).to.include("report's `usage`");
    expect(get_report.mcp.description).to.not.include("filter_expression");
  });

  it("requires appId", async () => {
    const result = await get_report.fn(
      { appId: "", report: "topIssues", pageSize: 10 },
      MOCK_CONTEXT,
    );

    expect(result.isError).to.be.true;
    expect(result.content[0]).to.deep.equal({
      type: "text",
      text: "Must specify 'appId' parameter",
    });
    expect(getReportStub.called).to.be.false;
  });

  it("returns an error when filter validation fails", async () => {
    const result = await get_report.fn(
      {
        appId: APP_ID,
        report: "topIssues",
        filter: { versionDisplayNames: ["1.0.0"] },
        pageSize: 10,
      },
      MOCK_CONTEXT,
    );

    expect(result.isError).to.be.true;
    expect((result.content[0] as { text: string }).text).to.include(
      "Error: versionDisplayNames must match pattern 'version (build)'",
    );
    expect(getReportStub.called).to.be.false;
  });

  it("forwards filterExpression and granularity and emits proper nested YAML mappings without double-dumping", async () => {
    const filterExpression = 'custom_keys.env = "prod"';
    getReportStub.resolves({
      name: `projects/1234567890/apps/${WEB_APP_ID}/reports/topCustomKeys`,
      usage: "Filtering by custom keys via filterExpression is supported.",
      totalSize: 1,
      groups: [
        {
          customAttribute: { key: "env", value: "prod" },
          metrics: [
            {
              startTime: "2026-11-01T00:00:00Z",
              endTime: "2026-11-08T00:00:00Z",
              eventsCount: 12,
              impactedUsersCount: 4,
              sessionsCount: 6,
              impactedSessionsCount: 6,
            },
          ],
          subgroups: [],
        },
      ],
    });

    const result = await get_report.fn(
      {
        appId: WEB_APP_ID,
        report: "topCustomKeys",
        filter: { issueId: "issue-1", versionDisplayNames: ["1.0.0"] },
        filterExpression,
        pageSize: 5,
        granularity: TimeGranularity.TIME_GRANULARITY_DAY,
      },
      MOCK_CONTEXT,
    );

    expect(result.isError).to.be.undefined;
    expect(
      getReportStub.calledOnceWithExactly(
        "topCustomKeys",
        WEB_APP_ID,
        { issueId: "issue-1", versionDisplayNames: ["1.0.0"] },
        5,
        TimeGranularity.TIME_GRANULARITY_DAY,
        filterExpression,
      ),
    ).to.be.true;

    const text = (result.content[0] as { text: string }).text;
    expect(text).to.match(/^name: /);
    expect(text).to.not.include("filters: |");
    expect(text).to.not.include("usage: |");
    expect(text).to.not.include("groups: |");
    expect(text).to.not.include("totalSize: |");

    const parsed = load(text) as Record<string, unknown>;
    expect(parsed.name).to.equal(`projects/1234567890/apps/${WEB_APP_ID}/reports/topCustomKeys`);
    expect(parsed.filters).to.deep.equal({
      issueId: "issue-1",
      versionDisplayNames: ["1.0.0"],
    });
    expect(parsed.filterExpression).to.equal(filterExpression);
    expect(parsed.usage).to.equal("Filtering by custom keys via filterExpression is supported.");
    expect(parsed.totalSize).to.equal(1);
    expect(parsed.groups).to.deep.equal([
      {
        customAttribute: { key: "env", value: "prod" },
        metrics: [
          {
            startTime: "2026-11-01T00:00:00Z",
            endTime: "2026-11-08T00:00:00Z",
            eventsCount: 12,
            impactedUsersCount: 4,
            sessionsCount: 6,
            impactedSessionsCount: 6,
          },
        ],
        subgroups: [],
      },
    ]);
  });

  it("serializes empty report results cleanly without block-scalar wrapping", async () => {
    getReportStub.resolves({
      name: `projects/1234567890/apps/${APP_ID}/reports/topIssues`,
      usage: "Top issues usage",
      groups: [],
    });

    const result = await get_report.fn(
      { appId: APP_ID, report: "topIssues", pageSize: 10 },
      MOCK_CONTEXT,
    );

    expect(result.isError).to.be.undefined;
    const text = (result.content[0] as { text: string }).text;
    expect(text).to.not.include("filters: |");
    expect(text).to.not.include("usage: |");
    expect(text).to.not.include("groups: |");

    const parsed = load(text) as Record<string, unknown>;
    expect(parsed).to.deep.equal({
      name: `projects/1234567890/apps/${APP_ID}/reports/topIssues`,
      filters: {},
      usage: "This report response contains no results.",
      groups: [],
    });
  });

  it("returns an error when getReport rejects", async () => {
    getReportStub.rejects(new Error("Invalid Crashlytics report: unknown"));

    const result = await get_report.fn(
      { appId: APP_ID, report: "unknown", pageSize: 10 },
      MOCK_CONTEXT,
    );

    expect(result.isError).to.be.true;
    expect(result.content).to.deep.equal([
      {
        type: "text",
        text: "Error: Invalid Crashlytics report: unknown",
      },
    ]);
  });

  describe("report discovery and invalid report names", () => {
    const reportDescriptions = [
      "  * topIssues - Metrics grouped by issue.",
      "  * topAndroidDevices - Metrics grouped by Android device.",
      "  * appSummary - High-level health summary.",
    ];

    beforeEach(() => {
      // Use the real getReport, backed by a cached listReports response.
      getReportStub.restore();
      reports.reportsCache.set(APP_ID, {
        reports: [
          {
            name: `projects/1234567890/apps/${APP_ID}/reports/topIssues`,
            usage: "Metrics grouped by issue.",
          },
          {
            name: `projects/1234567890/apps/${APP_ID}/reports/topAndroidDevices`,
            usage: "Metrics grouped by Android device.",
          },
          {
            name: `projects/1234567890/apps/${APP_ID}/reports/appSummary`,
            usage: "High-level health summary.",
          },
        ],
      });
    });

    afterEach(() => {
      reports.reportsCache.clear();
    });

    it("lists every report with its description when the report name is empty", async () => {
      const result = await get_report.fn({ appId: APP_ID, report: "", pageSize: 10 }, MOCK_CONTEXT);

      expect(result.isError).to.be.true;
      expect(result.content).to.deep.equal([
        {
          type: "text",
          text: [
            "Error: Invalid Crashlytics report: . Valid reports are:",
            ...reportDescriptions,
          ].join("\n"),
        },
      ]);
    });

    it("lists valid report names and a suggestion without descriptions for an invalid report name", async () => {
      const result = await get_report.fn(
        { appId: APP_ID, report: "topissue", pageSize: 10 },
        MOCK_CONTEXT,
      );

      expect(result.isError).to.be.true;
      expect(result.content).to.deep.equal([
        {
          type: "text",
          text: [
            `Error: Invalid Crashlytics report 'topissue' for app ${APP_ID}.`,
            "Did you mean 'topIssues'?",
            "Valid reports for this app: topIssues, topAndroidDevices, appSummary",
            "For more information on the usage of each report, pass an empty report name.",
          ].join("\n"),
        },
      ]);
    });
  });
});
