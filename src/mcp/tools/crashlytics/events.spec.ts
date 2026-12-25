import { expect } from "chai";
import { load } from "js-yaml";
import * as sinon from "sinon";
import * as events from "../../../crashlytics/events";
import { ErrorType, Event, Frame } from "../../../crashlytics/types";
import { McpContext } from "../../types";
import { batch_get_events, list_events } from "./events";

const APP_ID = "1:1234567890:android:abcdef1234567890";
const IOS_APP_ID = "1:1234567890:ios:abcdef1234567890";
const WEB_APP_ID = "1:1234567890:web:abcdef1234567890";
const ISSUE_ID = "issue-123";
const VARIANT_ID = "variant-456";
const MOCK_CONTEXT = {} as McpContext;

describe("crashlytics events MCP tools", () => {
  let sandbox: sinon.SinonSandbox;
  let listEventsStub: sinon.SinonStub;
  let batchGetEventsStub: sinon.SinonStub;

  const sampleEvent: Event = {
    name: `projects/1234567890/apps/${IOS_APP_ID}/events/evt-1`,
    platform: "IOS",
    eventId: "evt-1",
    device: { manufacturer: "Apple", model: "iPhone16,2" },
    issue: { id: ISSUE_ID, errorType: ErrorType.FATAL },
    blameFrame: { symbol: "App.crash", file: "App.swift", line: 42 },
    threads: [
      {
        name: "main",
        crashed: true,
        frames: [
          { symbol: "App.crash", file: "App.swift", line: 42 },
          { symbol: "App.main", file: "App.swift", line: 10 },
        ],
      },
    ],
  };

  function eventWithFrames(count: number): Event {
    const frames: Frame[] = Array.from({ length: count }, (_, i) => ({
      symbol: `frame${i + 1}`,
      file: "Main.kt",
      line: i + 1,
    }));
    return {
      exceptions: [{ type: "java.lang.RuntimeException", exceptionMessage: "boom", frames }],
    };
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    listEventsStub = sandbox.stub(events, "listEvents");
    batchGetEventsStub = sandbox.stub(events, "batchGetEvents");
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("list_events", () => {
    it("requires appId", async () => {
      const result = await list_events.fn(
        { appId: "", filter: { issueId: ISSUE_ID }, pageSize: 1 },
        MOCK_CONTEXT,
      );

      expect(result.isError).to.be.true;
      expect(result.content[0]).to.deep.equal({
        type: "text",
        text: "Must specify 'appId' parameter",
      });
      expect(listEventsStub.called).to.be.false;
    });

    it("requires filter.issueId when filter is omitted", async () => {
      const result = await list_events.fn({ appId: APP_ID, pageSize: 1 }, MOCK_CONTEXT);

      expect(result.isError).to.be.true;
      expect(result.content).to.deep.equal([
        {
          type: "text",
          text: "Must specify 'filter.issueId' parameter (required even when 'filter.issueVariantId' is set; look up the parent issue ID via 'crashlytics_get_report' with 'topIssues' or from the Firebase console URL).",
        },
      ]);
      expect(listEventsStub.called).to.be.false;
    });

    it("rejects filter.issueVariantId when filter.issueId is omitted", async () => {
      const result = await list_events.fn(
        {
          appId: APP_ID,
          filter: { issueVariantId: VARIANT_ID },
          pageSize: 1,
        },
        MOCK_CONTEXT,
      );

      expect(result.isError).to.be.true;
      expect(result.content).to.deep.equal([
        {
          type: "text",
          text: "Must specify 'filter.issueId' parameter (required even when 'filter.issueVariantId' is set; look up the parent issue ID via 'crashlytics_get_report' with 'topIssues' or from the Firebase console URL).",
        },
      ]);
      expect(listEventsStub.called).to.be.false;
    });

    it("returns an error when filter validation fails", async () => {
      const result = await list_events.fn(
        {
          appId: APP_ID,
          filter: {
            issueId: ISSUE_ID,
            versionDisplayNames: ["1.0.0"],
          },
          pageSize: 1,
        },
        MOCK_CONTEXT,
      );

      expect(result.isError).to.be.true;
      expect(result.content[0]).to.deep.include({
        type: "text",
      });
      expect((result.content[0] as { text: string }).text).to.include(
        "Error: versionDisplayNames must match pattern 'version (build)'",
      );
      expect(listEventsStub.called).to.be.false;
    });

    it("calls listEvents with filter, pageSize, and filterExpression when filter.issueId is provided", async () => {
      listEventsStub.resolves({
        events: [{ eventId: "evt-1", issue: { id: ISSUE_ID } }],
      });
      const filterExpression = 'custom_keys.env = "prod"';

      const result = await list_events.fn(
        {
          appId: WEB_APP_ID,
          filter: {
            issueId: ISSUE_ID,
            versionDisplayNames: ["1.0.0"],
          },
          filterExpression,
          pageSize: 2,
        },
        MOCK_CONTEXT,
      );

      expect(result.isError).to.be.undefined;
      expect(
        listEventsStub.calledOnceWithExactly(
          WEB_APP_ID,
          { issueId: ISSUE_ID, versionDisplayNames: ["1.0.0"] },
          2,
          filterExpression,
        ),
      ).to.be.true;
      expect((result.content[0] as { text: string }).text).to.include("evt-1");
    });

    it("emits valid nested YAML mappings and inline scalars without block-scalar wrapping", async () => {
      listEventsStub.resolves({ events: [sampleEvent] });

      const result = await list_events.fn(
        { appId: IOS_APP_ID, filter: { issueId: ISSUE_ID }, pageSize: 1 },
        MOCK_CONTEXT,
      );

      expect(result.isError).to.be.undefined;
      const text = (result.content[0] as { text: string }).text;
      expect(text).to.not.include("name: |");
      expect(text).to.not.include("platform: |");
      expect(text).to.not.include("device: |");
      expect(text).to.not.include("issue: |");
      expect(text).to.not.include("blameFrame: |");

      const parsed = load(text) as Array<Record<string, unknown>>;
      expect(parsed).to.have.length(1);
      expect(parsed[0].name).to.equal(sampleEvent.name);
      expect(parsed[0].platform).to.equal("IOS");
      expect(parsed[0].device).to.deep.equal({ manufacturer: "Apple", model: "iPhone16,2" });
      expect(parsed[0].issue).to.deep.equal({ id: ISSUE_ID, errorType: ErrorType.FATAL });
      expect(parsed[0].blameFrame).to.deep.equal({
        symbol: "App.crash",
        file: "App.swift",
        line: 42,
      });
      expect(parsed[0].threads).to.equal(
        "Thread: main (crashed)\nat App.crash (App.swift:42)\nat App.main (App.swift:10)",
      );
    });
  });

  describe("batch_get_events", () => {
    it("requires appId and names", async () => {
      const result = await batch_get_events.fn({ appId: "", names: [] }, MOCK_CONTEXT);

      expect(result.isError).to.be.true;
      expect(result.content[0]).to.deep.equal({
        type: "text",
        text: "Must specify 'appId' parameter.",
      });
      expect(result.content[2]).to.deep.equal({
        type: "text",
        text: "Must provide event resource names in name parameter.",
      });
      expect(batchGetEventsStub.called).to.be.false;
    });

    it("fetches events by resource names on success", async () => {
      const names = [`projects/1234567890/apps/${APP_ID}/events/evt-1`];
      batchGetEventsStub.resolves({
        events: [{ eventId: "evt-1" }],
      });

      const result = await batch_get_events.fn({ appId: APP_ID, names }, MOCK_CONTEXT);

      expect(result.isError).to.be.undefined;
      expect(batchGetEventsStub.calledOnceWithExactly(APP_ID, names)).to.be.true;
      expect((result.content[0] as { text: string }).text).to.include("evt-1");
    });

    it("emits valid nested YAML mappings and inline scalars without block-scalar wrapping", async () => {
      const names = [`projects/1234567890/apps/${IOS_APP_ID}/events/evt-1`];
      batchGetEventsStub.resolves({ events: [sampleEvent] });

      const result = await batch_get_events.fn({ appId: IOS_APP_ID, names }, MOCK_CONTEXT);

      expect(result.isError).to.be.undefined;
      const text = (result.content[0] as { text: string }).text;
      expect(text).to.not.include("name: |");
      expect(text).to.not.include("platform: |");
      expect(text).to.not.include("device: |");
      expect(text).to.not.include("issue: |");

      const parsed = load(text) as Array<Record<string, unknown>>;
      expect(parsed).to.have.length(1);
      expect(parsed[0].name).to.equal(sampleEvent.name);
      expect(parsed[0].platform).to.equal("IOS");
      expect(parsed[0].device).to.deep.equal({ manufacturer: "Apple", model: "iPhone16,2" });
      expect(parsed[0].threads).to.equal(
        "Thread: main (crashed)\nat App.crash (App.swift:42)\nat App.main (App.swift:10)",
      );
    });
  });

  describe("maxFrames", () => {
    it("truncates stack traces to 20 frames by default", async () => {
      listEventsStub.resolves({ events: [eventWithFrames(25)] });

      const result = await list_events.fn(
        { appId: APP_ID, filter: { issueId: ISSUE_ID }, pageSize: 1 },
        MOCK_CONTEXT,
      );

      const text = (result.content[0] as { text: string }).text;
      expect(text).to.include("at frame20 ");
      expect(text).to.not.include("at frame21 ");
      expect(text).to.include("... frames omitted ...");
    });

    it("includes more frames when maxFrames is raised", async () => {
      listEventsStub.resolves({ events: [eventWithFrames(25)] });

      const result = await list_events.fn(
        { appId: APP_ID, filter: { issueId: ISSUE_ID }, pageSize: 1, maxFrames: 100 },
        MOCK_CONTEXT,
      );

      const text = (result.content[0] as { text: string }).text;
      expect(text).to.include("at frame25 ");
      expect(text).to.not.include("... frames omitted ...");
    });

    it("passes maxFrames through when batch getting events", async () => {
      const names = [`projects/1234567890/apps/${APP_ID}/events/evt-1`];
      batchGetEventsStub.resolves({ events: [eventWithFrames(25)] });

      const result = await batch_get_events.fn(
        { appId: APP_ID, names, maxFrames: 5 },
        MOCK_CONTEXT,
      );

      const text = (result.content[0] as { text: string }).text;
      expect(text).to.include("at frame5 ");
      expect(text).to.not.include("at frame6 ");
      expect(text).to.include("... frames omitted ...");
    });
  });
});
