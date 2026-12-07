import { expect } from "chai";
import { load } from "js-yaml";
import * as sinon from "sinon";
import * as events from "../../../crashlytics/events";
import { ErrorType, Event, Frame } from "../../../crashlytics/types";
import { McpContext } from "../../types";
import { batch_get_events, list_events } from "./events";

const APP_ID = "1:1234567890:ios:abcdef1234567890";
const ISSUE_ID = "issue-123";
const MOCK_CONTEXT = {} as McpContext;

describe("crashlytics events MCP tools", () => {
  let sandbox: sinon.SinonSandbox;
  let listEventsStub: sinon.SinonStub;
  let batchGetEventsStub: sinon.SinonStub;

  const sampleEvent: Event = {
    name: `projects/1234567890/apps/${APP_ID}/events/evt-1`,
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
    it("emits valid nested YAML mappings and inline scalars without block-scalar wrapping", async () => {
      listEventsStub.resolves({ events: [sampleEvent] });

      const result = await list_events.fn(
        { appId: APP_ID, filter: { issueId: ISSUE_ID }, pageSize: 1 },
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
    it("emits valid nested YAML mappings and inline scalars without block-scalar wrapping", async () => {
      const names = [`projects/1234567890/apps/${APP_ID}/events/evt-1`];
      batchGetEventsStub.resolves({ events: [sampleEvent] });

      const result = await batch_get_events.fn({ appId: APP_ID, names }, MOCK_CONTEXT);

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

      const result = await batch_get_events.fn({ appId: APP_ID, names, maxFrames: 5 }, MOCK_CONTEXT);

      const text = (result.content[0] as { text: string }).text;
      expect(text).to.include("at frame5 ");
      expect(text).to.not.include("at frame6 ");
      expect(text).to.include("... frames omitted ...");
    });
  });
});
