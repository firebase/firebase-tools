import { expect } from "chai";
import { load } from "js-yaml";
import * as sinon from "sinon";
import * as reports from "../../../crashlytics/reports";
import { TimeGranularity } from "../../../crashlytics/types";
import { McpContext } from "../../types";
import { FILTER_EXPRESSION_SYNTAX_HINT } from "../../../crashlytics/filterExpression";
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

  it("emits proper nested YAML mappings and inline scalars without double-dumping", async () => {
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
        filterExpression: 'custom_keys.env = "prod"',
        pageSize: 5,
        granularity: TimeGranularity.TIME_GRANULARITY_DAY,
      },
      MOCK_CONTEXT,
    );

    expect(result.isError).to.be.undefined;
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

  describe("filterExpression validation", () => {
    it("returns an actionable error without calling the API for an invalid filterExpression", async () => {
      const result = await get_report.fn(
        {
          appId: WEB_APP_ID,
          report: "topVersions",
          filterExpression: 'custom_keys.env != "prod"',
          pageSize: 10,
        },
        MOCK_CONTEXT,
      );

      expect(result.isError).to.be.true;
      const text = (result.content[0] as { text: string }).text;
      expect(text).to.match(/^Error: Invalid filterExpression: unsupported comparator '!='/);
      expect(text).to.include(FILTER_EXPRESSION_SYNTAX_HINT);
      expect(getReportStub.called).to.be.false;
    });

    it("rejects filterExpression for reports on mobile apps", async () => {
      const result = await get_report.fn(
        {
          appId: APP_ID,
          report: "topVersions",
          filterExpression: 'custom_keys.env = "prod"',
          pageSize: 10,
        },
        MOCK_CONTEXT,
      );

      expect(result.isError).to.be.true;
      expect((result.content[0] as { text: string }).text).to.equal(
        `Error: filterExpression is only supported for web apps, but ${APP_ID} is an Android or Apple app.`,
      );
      expect(getReportStub.called).to.be.false;
    });
  });
});
