import * as chai from "chai";
import * as sinon from "sinon";
import nock from "../test/helpers/nock";
import * as chaiAsPromised from "chai-as-promised";
import { load } from "js-yaml";

import {
  EventFormatOptions,
  listEvents,
  batchGetEvents,
  normalizeEventResourceName,
  formatFrames,
  toText,
} from "./events";
import * as ensureApiEnabled from "../ensureApiEnabled";
import { FirebaseError } from "../error";
import { crashlyticsApiOrigin } from "../api";
import { ErrorType, Event, Frame } from "./types";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("events", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const requestProjectNumber = "1234567890";
  const issueId = "test_issue_id";
  const variantId = "test_variant_id";
  const pageSize = 2;

  beforeEach(() => {
    sinon.stub(ensureApiEnabled, "ensure").resolves();
  });

  afterEach(() => {
    sinon.restore();
    nock.cleanAll();
  });

  describe("listEvents", () => {
    it("should resolve with the response body on success", async () => {
      const mockResponse = { events: [{ event_id: "1" }] };

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/events`)
        .query({
          "filter.issue.id": issueId,
          page_size: String(pageSize),
        })
        .reply(200, mockResponse);

      const result = await listEvents(appId, { issueId: issueId }, { pageSize });

      expect(result).to.deep.equal(mockResponse);
      expect(nock.isDone()).to.be.true;
    });

    it("should resolve with the response body on success with variantId", async () => {
      const mockResponse = { events: [{ event_id: "1" }] };

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/events`)
        .query({
          "filter.issue.id": issueId,
          "filter.issue.variant_id": variantId,
          page_size: String(pageSize),
        })
        .reply(200, mockResponse);

      const result = await listEvents(
        appId,
        { issueId: issueId, issueVariantId: variantId },
        { pageSize },
      );

      expect(result).to.deep.equal(mockResponse);
      expect(nock.isDone()).to.be.true;
    });

    it("should throw a FirebaseError if the appId is invalid", async () => {
      const invalidAppId = "invalid-app-id";

      await expect(
        listEvents(invalidAppId, { issueId: issueId, issueVariantId: variantId }),
      ).to.be.rejectedWith(FirebaseError, "Unable to get the projectId from the AppId.");
    });

    it("should include filter_expression when filterExpression is provided", async () => {
      const mockResponse = { events: [{ eventId: "1" }] };
      const filterExpression = 'custom_keys.env = "prod"';

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/events`)
        .query({
          "filter.issue.id": issueId,
          page_size: String(pageSize),
          filter_expression: filterExpression,
        })
        .reply(200, mockResponse);

      const result = await listEvents(appId, { issueId }, { pageSize, filterExpression });
      expect(result).to.deep.equal(mockResponse);
      expect(nock.isDone()).to.be.true;
    });

    it("propagates an invalid page token error", async () => {
      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/events`)
        .query({ "filter.issue.id": issueId, page_size: "1", page_token: "expired" })
        .reply(400, { error: { code: 400, message: "Invalid page token" } });

      await expect(listEvents(appId, { issueId }, { pageToken: "expired" })).to.be.rejectedWith(
        FirebaseError,
        "Invalid page token",
      );
      expect(nock.isDone()).to.be.true;
    });

    it("should include page_token when pageToken is provided", async () => {
      const mockResponse = { events: [{ eventId: "1" }], nextPageToken: "next-token" };

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/events`)
        .query({
          "filter.issue.id": issueId,
          page_size: String(pageSize),
          page_token: "page-2",
        })
        .reply(200, mockResponse);

      const result = await listEvents(appId, { issueId }, { pageSize, pageToken: "page-2" });
      expect(result).to.deep.equal(mockResponse);
      expect(nock.isDone()).to.be.true;
    });
  });

  describe("normalizeEventResourceName", () => {
    const webAppId = "1:1234567890:web:abcdef1234567890";

    it("should expand a short event ID into a full resource name", () => {
      expect(normalizeEventResourceName(appId, "event_123")).to.equal(
        `projects/${requestProjectNumber}/apps/${appId}/events/event_123`,
      );
    });

    it("should pass through an existing valid event resource name unchanged", () => {
      const fullName = `projects/${requestProjectNumber}/apps/${appId}/events/event_123`;
      expect(normalizeEventResourceName(appId, fullName)).to.equal(fullName);
    });

    it("should pass through Web sampleEvent strings with a project ID and sessionEventKey", () => {
      const webSampleEvent = `projects/my-project-id/apps/${webAppId}/events/event_123?sessionEventKey=session_456`;
      expect(normalizeEventResourceName(webAppId, `  ${webSampleEvent}  `)).to.equal(
        webSampleEvent,
      );
    });

    it("should escape regex metacharacters in appId when matching resource names", () => {
      const dottedAppId = "1:1234567890:web:a.b";
      expect(() =>
        normalizeEventResourceName(
          dottedAppId,
          "projects/my-project-id/apps/1:1234567890:web:axb/events/event_123",
        ),
      ).to.throw(FirebaseError, "Invalid event resource name");
    });

    it("should throw FirebaseError for empty or malformed resource names", () => {
      expect(() => normalizeEventResourceName(appId, "   ")).to.throw(
        FirebaseError,
        "Event ID cannot be empty.",
      );
      expect(() => normalizeEventResourceName(appId, "projects/123/events/456")).to.throw(
        FirebaseError,
        "Invalid event resource name",
      );
      expect(() =>
        normalizeEventResourceName(webAppId, `projects//apps/${webAppId}/events/event_123`),
      ).to.throw(FirebaseError, "Invalid event resource name");
      expect(() =>
        normalizeEventResourceName(webAppId, `projects/my-project-id/apps/${webAppId}/events/`),
      ).to.throw(FirebaseError, "Invalid event resource name");
      expect(() =>
        normalizeEventResourceName(
          webAppId,
          `projects/my-project-id/apps/${webAppId}/events/event_123/extra`,
        ),
      ).to.throw(FirebaseError, "Invalid event resource name");
      expect(() =>
        normalizeEventResourceName(webAppId, `projects/my-project-id/apps/${appId}/events/evt_1`),
      ).to.throw(FirebaseError, "Invalid event resource name");
    });
  });

  describe("formatFrames", () => {
    const makeFrames = (count: number): Frame[] =>
      Array.from({ length: count }, (_, idx) => ({
        symbol: `com.example.App.fn${idx}`,
        file: "App.kt",
        line: idx + 1,
      }));

    it("should truncate to 20 frames with an omission marker by default", () => {
      const formatted = formatFrames(makeFrames(25));
      expect(formatted).to.have.length(21);
      expect(formatted[0]).to.equal("at com.example.App.fn0 (App.kt:1)");
      expect(formatted[19]).to.equal("at com.example.App.fn19 (App.kt:20)");
      expect(formatted[20]).to.equal("... frames omitted ...");
    });

    it("should respect a custom maxFrames", () => {
      const formatted = formatFrames(makeFrames(25), 5);
      expect(formatted).to.have.length(6);
      expect(formatted[0]).to.equal("at com.example.App.fn0 (App.kt:1)");
      expect(formatted[4]).to.equal("at com.example.App.fn4 (App.kt:5)");
      expect(formatted[5]).to.equal("... frames omitted ...");
    });

    it("should truncate to 1 frame with an omission marker when maxFrames is 1", () => {
      const formatted = formatFrames(makeFrames(5), 1);
      expect(formatted).to.deep.equal([
        "at com.example.App.fn0 (App.kt:1)",
        "... frames omitted ...",
      ]);
    });

    it("should omit all frames when maxFrames is 0 or negative", () => {
      expect(formatFrames(makeFrames(5), 0)).to.deep.equal(["... frames omitted ..."]);
      expect(formatFrames(makeFrames(5), -1)).to.deep.equal(["... frames omitted ..."]);
      expect(formatFrames([], 0)).to.deep.equal([]);
    });

    it("should preserve all frames when frame count does not exceed maxFrames", () => {
      const exact = formatFrames(makeFrames(5), 5);
      expect(exact).to.have.length(5);
      expect(exact[4]).to.equal("at com.example.App.fn4 (App.kt:5)");

      const under = formatFrames(makeFrames(3), 5);
      expect(under).to.have.length(3);
      expect(under[2]).to.equal("at com.example.App.fn2 (App.kt:3)");

      const formatted = formatFrames(makeFrames(25), Infinity);
      expect(formatted).to.have.length(25);
      expect(formatted[24]).to.equal("at com.example.App.fn24 (App.kt:25)");
    });
  });

  describe("toText", () => {
    const makeFrames = (count: number): Frame[] =>
      Array.from({ length: count }, (_, idx) => ({
        symbol: `com.example.App.fn${idx}`,
        file: "App.kt",
        line: idx + 1,
      }));

    const makeFatalEvent = (): Event => ({
      eventId: "evt_1",
      issue: { id: "iss_1", errorType: ErrorType.FATAL },
      threads: [
        { name: "main", crashed: true, frames: makeFrames(22) },
        { name: "worker-1", crashed: false, blamed: false, frames: makeFrames(3) },
      ],
      logs: Array.from({ length: 105 }, (_, i) => ({
        logTime: "2026-10-27T00:00:00Z",
        message: `log-${i}`,
      })),
      breadcrumbs: Array.from({ length: 12 }, (_, i) => ({
        eventTime: "2026-10-27T00:00:00Z",
        title: `crumb-${i}`,
        params: { step: `${i}` },
      })),
    });

    // Formats a single event and parses the YAML back so tests can inspect individual fields.
    const formatOne = (event: Event, options?: EventFormatOptions): Record<string, unknown> =>
      (load(toText([event], options)) as Array<Record<string, unknown>>)[0];

    it("should format unnamed, whitespace, and threadId thread headers without extra spaces", () => {
      const event: Event = {
        eventId: "evt_threads",
        threads: [
          { crashed: true, frames: makeFrames(1) },
          { name: "", crashed: true, frames: makeFrames(1) },
          { name: "   ", crashed: true, frames: makeFrames(1) },
          { name: "  main  ", crashed: true, frames: makeFrames(1) },
          { crashed: false, frames: makeFrames(1) },
          { threadId: 42, crashed: true, frames: makeFrames(1) },
          { threadId: 0, crashed: true, frames: makeFrames(1) },
          { name: "   ", threadId: 7, crashed: false, frames: makeFrames(1) },
          { name: "worker-1", threadId: 99, crashed: false, frames: makeFrames(1) },
          { title: "EXC_BAD_ACCESS", crashed: true, frames: makeFrames(1) },
        ],
      };

      const text = formatOne(event, { full: true });
      const frame = "at com.example.App.fn0 (App.kt:1)";
      expect(text.threads).to.equal(
        [
          `Thread: (crashed)\n${frame}`,
          `Thread: (crashed)\n${frame}`,
          `Thread: (crashed)\n${frame}`,
          `Thread: main (crashed)\n${frame}`,
          `Thread:\n${frame}`,
          `Thread: 42 (crashed)\n${frame}`,
          `Thread: 0 (crashed)\n${frame}`,
          `Thread: 7\n${frame}`,
          `Thread: worker-1\n${frame}`,
          `Thread: (crashed)\n${frame}`,
        ].join("\n\n"),
      );
    });

    it("should only include crashed or blamed threads for FATAL events", () => {
      const text = formatOne(makeFatalEvent());
      expect(text.threads).to.include("Thread: main (crashed)");
      expect(text.threads).to.not.include("worker-1");
      expect(text.threads).to.include("... frames omitted ...");
    });

    it("should keep only the most recent 100 logs", () => {
      const text = formatOne(makeFatalEvent());
      expect(text.logs).to.be.a("string");
      expect((text.logs as string).split("\n")).to.have.length(100);
      expect(text.logs).to.include("log-104");
      expect(text.logs).to.not.include("log-0\n");
    });

    it("should keep only the most recent 10 breadcrumbs", () => {
      const text = formatOne(makeFatalEvent());
      expect(text.breadcrumbs).to.be.a("string");
      expect((text.breadcrumbs as string).split("\n")).to.have.length(10);
      expect(text.breadcrumbs).to.include("crumb-11 { step: 11 }");
    });

    it("should include all threads, frames, logs, and breadcrumbs when full is true", () => {
      const text = formatOne(makeFatalEvent(), { full: true });
      expect(text.threads).to.include("Thread: worker-1");
      expect(text.threads).to.not.include("... frames omitted ...");
      expect((text.logs as string).split("\n")).to.have.length(105);
      expect((text.breadcrumbs as string).split("\n")).to.have.length(12);
    });

    it("should preserve scalar and nested object fields for clean single-pass YAML serialization", () => {
      const eventName = "projects/894118895927/apps/1:894118895927:ios:abc/events/evt_1";
      const event: Event = {
        name: eventName,
        platform: "IOS",
        eventId: "evt_1",
        eventTime: "2026-11-20T18:35:04Z",
        device: { manufacturer: "Apple", model: "iPhone16,2" },
        memory: { used: 1024, free: 2048 },
        issue: { id: "iss_1", errorType: ErrorType.FATAL },
        customKeys: { env: "prod" },
        blameFrame: { symbol: "com.example.App.fn0", file: "App.kt", line: 1, blamed: true },
        threads: [{ name: "main", crashed: true, frames: makeFrames(2) }],
        exceptions: [
          {
            type: "java.lang.IllegalStateException",
            exceptionMessage: "boom",
            frames: makeFrames(2),
          },
        ],
        errors: [{ title: "NSCocoaErrorDomain", frames: makeFrames(2) }],
        logs: [
          { logTime: "2026-11-20T18:35:00Z", message: "first log" },
          { logTime: "2026-11-20T18:35:03Z", message: "second log" },
        ],
        breadcrumbs: [
          {
            eventTime: "2026-11-20T18:35:01Z",
            title: "tap",
            params: { button: "submit" },
          },
        ],
      };

      const yamlText = toText([event]);
      expect(yamlText).to.include(`- name: ${eventName}\n`);
      expect(yamlText).to.include("  platform: IOS\n");
      expect(yamlText).to.include("  device:\n    manufacturer: Apple\n    model: iPhone16,2\n");
      expect(yamlText).to.not.include("name: |");
      expect(yamlText).to.not.include("platform: |");
      expect(yamlText).to.not.include("device: |");
      expect(yamlText).to.not.include("issue: |");
      expect(yamlText).to.not.include("blameFrame: |");

      const parsed = load(yamlText) as Array<Record<string, unknown>>;
      expect(parsed).to.have.length(1);
      expect(parsed[0].name).to.equal(eventName);
      expect(parsed[0].platform).to.equal("IOS");
      expect(parsed[0].device).to.deep.equal({ manufacturer: "Apple", model: "iPhone16,2" });
      expect(parsed[0].memory).to.deep.equal({ used: 1024, free: 2048 });
      expect(parsed[0].issue).to.deep.equal({ id: "iss_1", errorType: ErrorType.FATAL });
      expect(parsed[0].customKeys).to.deep.equal({ env: "prod" });
      expect(parsed[0].blameFrame).to.deep.equal(event.blameFrame);
      expect(parsed[0].threads).to.equal(
        "Thread: main (crashed)\nat com.example.App.fn0 (App.kt:1)\nat com.example.App.fn1 (App.kt:2)",
      );
      expect(parsed[0].exceptions).to.equal(
        "java.lang.IllegalStateException: boom\nat com.example.App.fn0 (App.kt:1)\nat com.example.App.fn1 (App.kt:2)",
      );
      expect(parsed[0].errors).to.equal(
        "Error: NSCocoaErrorDomain\nat com.example.App.fn0 (App.kt:1)\nat com.example.App.fn1 (App.kt:2)",
      );
      expect(parsed[0].logs).to.equal(
        "[2026-11-20T18:35:00Z] first log\n[2026-11-20T18:35:03Z] second log",
      );
      expect(parsed[0].breadcrumbs).to.equal("[2026-11-20T18:35:01Z] tap { button: submit }");
    });

    it("should serialize events with undefined optional fields cleanly", () => {
      const event: Event = { eventId: "evt_1", device: undefined };
      const yamlText = toText([event]);
      const parsed = load(yamlText) as Array<Record<string, unknown>>;
      expect(parsed).to.deep.equal([{ eventId: "evt_1" }]);
    });

    it("should include exact maxFrames frames before the omission marker", () => {
      const text = formatOne(makeFatalEvent(), { maxFrames: 5 });
      expect(text.threads).to.be.a("string");
      const lines = (text.threads as string).split("\n");
      expect(lines).to.have.length(7);
      expect(lines[0]).to.equal("Thread: main (crashed)");
      expect(lines[5]).to.equal("at com.example.App.fn4 (App.kt:5)");
      expect(lines[6]).to.equal("... frames omitted ...");
    });
  });

  describe("batchGetEvents", () => {
    const eventNames = [
      "projects/1234567890/apps/1:1234567890:android:abcdef1234567890/events/test_event_id_1",
      "projects/1234567890/apps/1:1234567890:android:abcdef1234567890/events/test_event_id_2",
    ];

    it("should resolve with the response body on success", async () => {
      const mockResponse = {
        events: [{ id: "test_event_id_1" }, { id: "test_event_id_2" }],
      };

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/events:batchGet`)
        .query({
          names: eventNames,
        })
        .reply(200, mockResponse);

      const result = await batchGetEvents(appId, eventNames);

      expect(result).to.deep.equal(mockResponse);
      expect(nock.isDone()).to.be.true;
    });

    it("should throw a FirebaseError if there are too many events", async () => {
      const tooManyEventNames = Array.from(Array(101).keys()).map(
        (i) =>
          `projects/1234567890/apps/1:1234567890:android:abcdef1234567890/events/test_event_id_${i}`,
      );
      await expect(batchGetEvents(appId, tooManyEventNames)).to.be.rejectedWith(
        FirebaseError,
        "Too many events in batchGet request",
      );
    });
  });
});
