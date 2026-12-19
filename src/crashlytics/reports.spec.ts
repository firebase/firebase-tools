import * as chai from "chai";
import * as sinon from "sinon";
import nock from "../test/helpers/nock";
import * as chaiAsPromised from "chai-as-promised";

import {
  AvailableReport,
  getReport,
  InvalidReportError,
  listReports,
  reportsCache,
  simplifyReport,
  suggestReportName,
} from "./reports";
import * as ensureApiEnabled from "../ensureApiEnabled";
import { FirebaseError } from "../error";
import { crashlyticsApiOrigin } from "../api";
import { Report, TimeGranularity } from "./types";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("simplifyReport", () => {
  it("should return report unchanged if groups is undefined", () => {
    const report: Report = {
      name: "test",
      displayName: "Test Report",
      totalSize: 0,
      usage: "Test usage",
    };

    const result = simplifyReport(report);
    expect(result).to.deep.equal(report);
  });

  it("should return report unchanged if groups is empty", () => {
    const report: Report = {
      groups: [],
      name: "test",
      displayName: "Test Report",
      totalSize: 0,
      usage: "Test usage",
    };

    const result = simplifyReport(report);
    expect(result).to.deep.equal(report);
  });

  it("should remove device.model and device.manufacturer but keep displayName", () => {
    const report: Report = {
      groups: [
        {
          metrics: [],
          subgroups: [],
          device: {
            model: "Pixel 6",
            manufacturer: "Google",
            displayName: "Google (Pixel 6)",
          },
        },
      ],
      name: "test",
      displayName: "Test Report",
      totalSize: 1,
      usage: "Test usage",
    };

    const result = simplifyReport(report);
    expect(result.groups?.[0].device).to.deep.equal({
      displayName: "Google (Pixel 6)",
    });
    expect(result.groups?.[0].device?.model).to.be.undefined;
    expect(result.groups?.[0].device?.manufacturer).to.be.undefined;
  });

  it("should remove version.buildVersion and version.displayVersion but keep displayName", () => {
    const report: Report = {
      groups: [
        {
          metrics: [],
          subgroups: [],
          version: {
            displayVersion: "1.2.3",
            buildVersion: "123",
            displayName: "1.2.3 (123)",
          },
        },
      ],
      name: "test",
      displayName: "Test Report",
      totalSize: 1,
      usage: "Test usage",
    };

    const result = simplifyReport(report);
    expect(result.groups?.[0].version).to.deep.equal({
      displayName: "1.2.3 (123)",
    });
    expect(result.groups?.[0].version?.displayVersion).to.be.undefined;
    expect(result.groups?.[0].version?.buildVersion).to.be.undefined;
  });

  it("should remove operatingSystem.displayVersion and operatingSystem.os but keep displayName", () => {
    const report: Report = {
      groups: [
        {
          metrics: [],
          subgroups: [],
          operatingSystem: {
            displayVersion: "14.0",
            os: "Android",
            displayName: "Android (14.0)",
          },
        },
      ],
      name: "test",
      displayName: "Test Report",
      totalSize: 1,
      usage: "Test usage",
    };

    const result = simplifyReport(report);
    expect(result.groups?.[0].operatingSystem).to.deep.equal({
      displayName: "Android (14.0)",
    });
    expect(result.groups?.[0].operatingSystem?.displayVersion).to.be.undefined;
    expect(result.groups?.[0].operatingSystem?.os).to.be.undefined;
  });
});

describe("getReport", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const requestProjectNumber = "1234567890";
  const mockListReportsResponse = {
    reports: [
      {
        name: `projects/${requestProjectNumber}/apps/${appId}/reports/appSummary`,
        displayName: "App Summary",
        usage: "High-level health summary.",
      },
      {
        name: `projects/${requestProjectNumber}/apps/${appId}/reports/releaseVersions`,
        displayName: "Release Versions",
        usage: "Metrics grouped by release version.",
      },
      {
        name: `projects/${requestProjectNumber}/apps/${appId}/reports/topIssues`,
        displayName: "Top Issues",
        usage: "Metrics grouped by issue.",
      },
      {
        name: `projects/${requestProjectNumber}/apps/${appId}/reports/topBrowsers`,
        displayName: "Top Browsers",
        usage: "Metrics grouped by browser.",
      },
      {
        name: `projects/${requestProjectNumber}/apps/${appId}/reports/topCustomKeys`,
        displayName: "Top Custom Keys",
        usage: "Metrics grouped by custom keys.",
      },
    ],
  };

  function mockListReports(targetAppId = appId, projectNumber = requestProjectNumber): void {
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${projectNumber}/apps/${targetAppId}/reports`)
      .reply(200, mockListReportsResponse);
  }

  beforeEach(() => {
    sinon.stub(ensureApiEnabled, "ensure").resolves();
  });

  afterEach(() => {
    sinon.restore();
    reportsCache.clear();
    nock.cleanAll();
  });

  it("should call listReports before the first getReport call and cache the response", async () => {
    const mockTopIssues = { groups: [{ issue: { id: "1" }, metrics: [], subgroups: [] }] };
    const mockAppSummary = { groups: [{ metrics: [{ eventsCount: 10 }], subgroups: [] }] };
    let listReportsCallCount = 0;

    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports`)
      .reply(200, () => {
        listReportsCallCount++;
        return mockListReportsResponse;
      });
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports/topIssues`)
      .query({ page_size: "10" })
      .reply(200, mockTopIssues);
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports/appSummary`)
      .query({ page_size: "10" })
      .reply(200, mockAppSummary);

    expect(reportsCache.get(appId)).to.be.undefined;

    const firstResult = await getReport("topIssues", appId, {});
    expect(firstResult).to.deep.equal(mockTopIssues);
    expect(listReportsCallCount).to.equal(1);
    expect(reportsCache.get(appId)).to.deep.equal(mockListReportsResponse);

    // Second call for the same appId should reuse the cached listReports response
    const secondResult = await getReport("appSummary", appId, {});
    expect(secondResult).to.deep.equal(mockAppSummary);
    expect(listReportsCallCount).to.equal(1);
    expect(nock.isDone()).to.be.true;
  });

  it("should resolve with the response body on success", async () => {
    const issueType = "FATAL";
    const pageSize = 5;
    const mockResponse = { issues: [{ id: "1" }] };

    mockListReports();
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports/topIssues`)
      .query({
        page_size: `${pageSize}`,
        "filter.issue.error_types": issueType,
      })
      .reply(200, mockResponse);

    const result = await getReport("topIssues", appId, { issueErrorTypes: [issueType] }, pageSize);

    expect(result).to.deep.equal(mockResponse);
    expect(nock.isDone()).to.be.true;
  });

  it("should resolve with topBrowsers report on success", async () => {
    const mockResponse = { groups: [{ browser: { displayName: "Chrome (123)" } }] };

    mockListReports();
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports/topBrowsers`)
      .query({ page_size: "10" })
      .reply(200, mockResponse);

    const result = await getReport("topBrowsers", appId, {});

    expect(result).to.deep.equal(mockResponse);
    expect(nock.isDone()).to.be.true;
  });

  it("should throw a FirebaseError if the appId is invalid", async () => {
    const invalidAppId = "invalid-app-id";

    await expect(getReport("topIssues", invalidAppId, {})).to.be.rejectedWith(
      FirebaseError,
      "Unable to get the projectId from the AppId.",
    );
  });

  const ALL_DESCRIPTIONS = [
    "  * appSummary - High-level health summary.",
    "  * releaseVersions - Metrics grouped by release version.",
    "  * topIssues - Metrics grouped by issue.",
    "  * topBrowsers - Metrics grouped by browser.",
    "  * topCustomKeys - Metrics grouped by custom keys.",
  ];

  async function invalidReportError(reportName: string): Promise<InvalidReportError> {
    const err = await getReport(reportName, appId, {}).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).to.be.instanceOf(InvalidReportError);
    expect(err).to.be.instanceOf(FirebaseError);
    return err as InvalidReportError;
  }

  it("should throw an app-scoped InvalidReportError listing report names without descriptions when reportName is invalid", async () => {
    mockListReports();

    const err = await invalidReportError("nonExistentReport");

    expect(err.message).to.equal(
      [
        `Invalid Crashlytics report 'nonExistentReport' for app ${appId}.`,
        "Valid reports for this app: appSummary, releaseVersions, topIssues, topBrowsers, topCustomKeys",
        "For more information on the usage of each report, pass an empty report name.",
      ].join("\n"),
    );
    expect(err.message).to.not.include("High-level health summary");
    expect(err.reportName).to.equal("nonExistentReport");
    expect(err.appId).to.equal(appId);
    expect(err.validReports.map((r) => r.name)).to.deep.equal([
      "appSummary",
      "releaseVersions",
      "topIssues",
      "topBrowsers",
      "topCustomKeys",
    ]);
    expect(nock.isDone()).to.be.true;
  });

  it("should add a 'Did you mean' suggestion alongside the valid report names", async () => {
    mockListReports();

    const err = await invalidReportError("topissue");

    expect(err.message).to.equal(
      [
        `Invalid Crashlytics report 'topissue' for app ${appId}.`,
        "Did you mean 'topIssues'?",
        "Valid reports for this app: appSummary, releaseVersions, topIssues, topBrowsers, topCustomKeys",
        "For more information on the usage of each report, pass an empty report name.",
      ].join("\n"),
    );
    expect(nock.isDone()).to.be.true;
  });

  it("should keep the report discovery message for an empty reportName unchanged", async () => {
    mockListReports();

    await expect(getReport("", appId, {})).to.be.rejectedWith(
      InvalidReportError,
      ["Invalid Crashlytics report: . Valid reports are:", ...ALL_DESCRIPTIONS].join("\n"),
    );
    expect(nock.isDone()).to.be.true;
  });

  it("should reject a report that exists on another platform without a misleading suggestion", async () => {
    const iosAppId = "1:1234567890:ios:abcdef1234567890";
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${iosAppId}/reports`)
      .reply(200, {
        reports: APPLE_REPORT_NAMES.map((n) => ({
          name: `projects/${requestProjectNumber}/apps/${iosAppId}/reports/${n}`,
          usage: `Usage for ${n}.`,
        })),
      });

    const err = await getReport("topBrowsers", iosAppId, { issueId: "1" }).then(
      () => undefined,
      (e: unknown) => e as InvalidReportError,
    );

    expect(err).to.be.instanceOf(InvalidReportError);
    expect(err?.message).to.equal(
      [
        `Invalid Crashlytics report 'topBrowsers' for app ${iosAppId}.`,
        `Valid reports for this app: ${APPLE_REPORT_NAMES.join(", ")}`,
        "For more information on the usage of each report, pass an empty report name.",
      ].join("\n"),
    );
    expect(err?.conciseMessage()).to.equal(
      [
        `Invalid Crashlytics report 'topBrowsers' for app ${iosAppId}.`,
        `Valid reports for this app: ${APPLE_REPORT_NAMES.join(", ")}`,
      ].join("\n"),
    );
    expect(nock.isDone()).to.be.true;
  });

  it("should resolve with appSummary report on success", async () => {
    const mockResponse = { groups: [{ metrics: [{ eventsCount: 10 }] }] };

    mockListReports();
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports/appSummary`)
      .query({ page_size: "10" })
      .reply(200, mockResponse);

    const result = await getReport("appSummary", appId, {});

    expect(result).to.deep.equal(mockResponse);
    expect(nock.isDone()).to.be.true;
  });

  it("should resolve with releaseVersions report on success", async () => {
    const mockResponse = { groups: [{ version: { displayName: "1.0.0 (1)" } }] };

    mockListReports();
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports/releaseVersions`)
      .query({ page_size: "10" })
      .reply(200, mockResponse);

    const result = await getReport("releaseVersions", appId, {});

    expect(result).to.deep.equal(mockResponse);
    expect(nock.isDone()).to.be.true;
  });

  it("should resolve with topCustomKeys report on success", async () => {
    const mockResponse = {
      groups: [{ customAttribute: { key: "env", value: "prod" }, metrics: [] }],
    };

    mockListReports();
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports/topCustomKeys`)
      .query({ page_size: "10", "filter.issue.id": "issue-1" })
      .reply(200, mockResponse);

    const result = await getReport("topCustomKeys", appId, {
      issueId: "issue-1",
    });

    expect(result).to.deep.equal(mockResponse);
    expect(nock.isDone()).to.be.true;
  });

  it("should include granularity in query params when provided", async () => {
    const mockResponse = { groups: [{ metrics: [{ eventsCount: 10 }] }] };

    mockListReports();
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports/appSummary`)
      .query({ page_size: "10", granularity: TimeGranularity.TIME_GRANULARITY_DAY })
      .reply(200, mockResponse);

    const result = await getReport(
      "appSummary",
      appId,
      {},
      10,
      TimeGranularity.TIME_GRANULARITY_DAY,
    );

    expect(result).to.deep.equal(mockResponse);
    expect(nock.isDone()).to.be.true;
  });

  it("should include filter_expression in query params when filterExpression is provided", async () => {
    const mockResponse = { groups: [{ metrics: [{ eventsCount: 5 }] }] };
    const filterExpression = 'custom_keys.env = "prod"';

    mockListReports();
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports/appSummary`)
      .query({ page_size: "10", filter_expression: filterExpression })
      .reply(200, mockResponse);

    const result = await getReport("appSummary", appId, {}, 10, undefined, filterExpression);

    expect(result).to.deep.equal(mockResponse);
    expect(nock.isDone()).to.be.true;
  });
});

describe("listReports", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const requestProjectNumber = "1234567890";

  beforeEach(() => {
    sinon.stub(ensureApiEnabled, "ensure").resolves();
  });

  afterEach(() => {
    sinon.restore();
    nock.cleanAll();
  });

  it("should resolve with available reports on success", async () => {
    const mockResponse = {
      reports: [
        {
          name: `projects/${requestProjectNumber}/apps/${appId}/reports/appSummary`,
          displayName: "App Summary",
          usage: "High-level health summary.",
        },
      ],
    };

    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports`)
      .reply(200, mockResponse);

    const result = await listReports(appId);
    expect(result).to.deep.equal(mockResponse);
    expect(nock.isDone()).to.be.true;
  });

  it("should default reports to an empty array when omitted in API response", async () => {
    nock(crashlyticsApiOrigin())
      .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/reports`)
      .reply(200, {});

    const result = await listReports(appId);
    expect(result).to.deep.equal({ reports: [] });
    expect(nock.isDone()).to.be.true;
  });

  it("should throw a FirebaseError if the appId is invalid", async () => {
    await expect(listReports("invalid-app-id")).to.be.rejectedWith(
      FirebaseError,
      "Unable to get the projectId from the AppId.",
    );
  });
});

// Report names served for Apple, Android, and web apps by the Crashlytics API.
const APPLE_REPORT_NAMES = [
  "topIssues",
  "topVersions",
  "topOperatingSystems",
  "topAppleDevices",
  "topVariants",
  "releaseVersions",
  "appSummary",
];
const ANDROID_REPORT_NAMES = [
  "topIssues",
  "topVersions",
  "topOperatingSystems",
  "topAndroidDevices",
  "topVariants",
  "releaseVersions",
  "appSummary",
];
const WEB_REPORT_NAMES = [
  "topIssues",
  "topVersions",
  "topOperatingSystems",
  "topBrowsers",
  "topCustomKeys",
  "appSummary",
];

const APPLE_REPORTS: readonly AvailableReport[] = APPLE_REPORT_NAMES.map((name) => ({ name }));
const ANDROID_REPORTS: readonly AvailableReport[] = ANDROID_REPORT_NAMES.map((name) => ({ name }));
const WEB_REPORTS: readonly AvailableReport[] = WEB_REPORT_NAMES.map((name) => ({ name }));

describe("suggestReportName", () => {
  it("should match names that differ only by case", () => {
    expect(suggestReportName("TOPISSUES", APPLE_REPORTS)).to.equal("topIssues");
    expect(suggestReportName("  topbrowsers ", WEB_REPORTS)).to.equal("topBrowsers");
  });

  it("should match names with small typos", () => {
    expect(suggestReportName("topissue", APPLE_REPORTS)).to.equal("topIssues");
    expect(suggestReportName("appSumary", ANDROID_REPORTS)).to.equal("appSummary");
    expect(suggestReportName("topVarients", APPLE_REPORTS)).to.equal("topVariants");
  });

  it("should match the platform-specific devices report for a generic devices name", () => {
    expect(suggestReportName("topDevices", APPLE_REPORTS)).to.equal("topAppleDevices");
    expect(suggestReportName("topdevices", ANDROID_REPORTS)).to.equal("topAndroidDevices");
  });

  it("should not suggest a different report for a report from another platform", () => {
    expect(suggestReportName("topBrowsers", APPLE_REPORTS)).to.be.undefined;
    expect(suggestReportName("topAppleDevices", ANDROID_REPORTS)).to.be.undefined;
    expect(suggestReportName("topVariants", WEB_REPORTS)).to.be.undefined;
  });

  it("should not suggest anything without a confident match", () => {
    expect(suggestReportName("foobar", APPLE_REPORTS)).to.be.undefined;
    expect(suggestReportName("top", APPLE_REPORTS)).to.be.undefined;
    expect(suggestReportName("", APPLE_REPORTS)).to.be.undefined;
    expect(suggestReportName("topIssues", [])).to.be.undefined;
  });
});

describe("InvalidReportError", () => {
  it("conciseMessage should handle an empty report name", () => {
    const iosAppId = "1:1234567890:ios:abcdef1234567890";
    const err = new InvalidReportError("", iosAppId, [
      { name: "topIssues" },
      { name: "appSummary" },
    ]);
    expect(err.conciseMessage()).to.equal(
      [
        `Invalid Crashlytics report: a report name is required for app ${iosAppId}.`,
        "Valid reports for this app: topIssues, appSummary",
      ].join("\n"),
    );
  });
});
