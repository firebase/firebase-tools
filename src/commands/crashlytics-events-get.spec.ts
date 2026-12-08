import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import { load } from "js-yaml";
import * as sinon from "sinon";

import { command } from "./crashlytics-events-get";
import * as commandUtils from "../crashlytics/commandUtils";
import * as events from "../crashlytics/events";
import { BatchGetEventsResponse, ErrorType, Event } from "../crashlytics/types";
import { FirebaseError } from "../error";
import { logger } from "../logger";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("crashlytics:events:get", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const sampleEvent: Event = {
    name: `projects/1234567890/apps/${appId}/events/evt_1`,
    platform: "ANDROID",
    eventId: "evt_1",
    device: { manufacturer: "Google", model: "Pixel 9" },
    issue: { id: "issue_1", errorType: ErrorType.FATAL },
    threads: [
      {
        name: "main",
        crashed: true,
        frames: [{ symbol: "com.example.Main.crash", file: "Main.kt", line: 10 }],
      },
    ],
  };
  const sampleResponse: BatchGetEventsResponse = {
    events: [sampleEvent],
  };

  let batchGetEventsStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;

  beforeEach(() => {
    sinon.stub(command, "prepare").resolves();
    (command as unknown as { befores: unknown[] }).befores = [];
    batchGetEventsStub = sinon.stub(events, "batchGetEvents").resolves(sampleResponse);
    loggerInfoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
    sinon.restore();
  });

  it("should expand short event IDs and pass full resource names to batchGetEvents", async () => {
    const fullName = `projects/1234567890/apps/${appId}/events/evt_2`;
    const result = await command.runner()(["evt_1", fullName], { app: appId });

    expect(
      batchGetEventsStub.calledOnceWithExactly(appId, [
        `projects/1234567890/apps/${appId}/events/evt_1`,
        fullName,
      ]),
    ).to.be.true;
    expect(result).to.deep.equal(sampleResponse);
    expect(loggerInfoStub.calledOnce).to.be.true;
    const output = String(loggerInfoStub.firstCall.args[0]);
    expect(output).to.not.include("name: |");
    expect(output).to.not.include("platform: |");
    expect(output).to.not.include("device: |");
    expect(output).to.not.include("issue: |");
    const parsed = load(output) as Array<Record<string, unknown>>;
    expect(parsed).to.have.length(1);
    expect(parsed[0].name).to.equal(sampleEvent.name);
    expect(parsed[0].platform).to.equal("ANDROID");
    expect(parsed[0].device).to.deep.equal({ manufacturer: "Google", model: "Pixel 9" });
    expect(parsed[0].issue).to.deep.equal({ id: "issue_1", errorType: ErrorType.FATAL });
    expect(parsed[0].threads).to.equal(
      "Thread: main (crashed)\nat com.example.Main.crash (Main.kt:10)",
    );
  });

  it("should throw FirebaseError when no event IDs are provided", async () => {
    await expect(command.runner()([], { app: appId })).to.be.rejectedWith(
      FirebaseError,
      "Must specify at least one '<eventId>'.",
    );
  });

  it("should throw FirebaseError when more than 100 event IDs are provided", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `evt_${i}`);
    await expect(command.runner()(ids, { app: appId })).to.be.rejectedWith(
      FirebaseError,
      "A maximum of 100 events can be retrieved in a batch (got 101). Split the event IDs across multiple 'crashlytics:events:get' calls.",
    );
    expect(batchGetEventsStub.called).to.be.false;
  });

  it("should accept exactly 100 event IDs", async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `evt_${i}`);
    await command.runner()(ids, { app: appId });
    expect(batchGetEventsStub.calledOnce).to.be.true;
    expect(batchGetEventsStub.firstCall.args[1]).to.have.length(100);
  });

  it("should add a <sessionId>_<eventId> hint when the API rejects a bare numeric mobile ID", async () => {
    batchGetEventsStub.rejects(
      new FirebaseError("Request contains an invalid argument.", { status: 400 }),
    );

    const err: unknown = await command
      .runner()(["2288567459715834720"], { app: appId })
      .then(
        () => undefined,
        (e: unknown) => e,
      );

    expect(batchGetEventsStub.calledOnce).to.be.true;
    expect(err).to.be.instanceOf(FirebaseError);
    const fbErr = err as FirebaseError;
    expect(fbErr.message).to.equal(
      "Request contains an invalid argument.\n" +
        "Android and Apple event IDs have the form '<sessionId>_<eventId>' (the last segment of " +
        "the event's 'name' from 'crashlytics:events:list'), not the numeric 'eventId' field " +
        "alone: 2288567459715834720.",
    );
    expect(fbErr.status).to.equal(400);
  });

  it("should pass API errors through unchanged when no hint applies", async () => {
    const badRequest = new FirebaseError("Request contains an invalid argument.", { status: 400 });

    // Not a bare numeric ID.
    batchGetEventsStub.rejects(badRequest);
    await expect(command.runner()(["abc_123"], { app: appId })).to.be.rejectedWith(badRequest);

    // Web apps use web event IDs, which can be numeric.
    await expect(
      command.runner()(["2288567459715834720"], { app: "1:1234567890:web:abcdef1234567890" }),
    ).to.be.rejectedWith(badRequest);

    // Not an invalid-argument error.
    const notFound = new FirebaseError("Requested entity was not found.", { status: 404 });
    batchGetEventsStub.rejects(notFound);
    await expect(command.runner()(["2288567459715834720"], { app: appId })).to.be.rejectedWith(
      notFound,
    );
  });

  it("should document the 100-ID limit and accepted ID formats in --help", () => {
    const helpText = Reflect.get(command, "helpText") as string;
    expect(helpText).to.include("Gets up to 100 Crashlytics events per call");
    expect(helpText).to.include("Android/Apple apps:  <sessionId>_<eventId>");
    expect(helpText).to.include('The numeric "eventId"');
    expect(helpText).to.include("Web apps:            the web event ID");
    expect(helpText).to.include("projects/<project>/apps/<appId>/events/<id>");
    expect(helpText).to.include("crashlytics:events:list --app <appId> --issue-id <issueId>");
    expect(helpText).to.include("--json");
  });

  it("should write raw JSON and skip terminal output when --output is set", async () => {
    const writeStub = sinon.stub(commandUtils, "writeOutputFileIfRequested").resolves(true);

    const result = await command.runner()(["evt_1"], {
      app: appId,
      output: "/tmp/events.json",
    });

    expect(writeStub.calledOnce).to.be.true;
    expect(loggerInfoStub.called).to.be.false;
    expect(result).to.deep.equal(sampleResponse);
  });

  it("should pass --max-frames and --full to events.toText", async () => {
    const toTextStub = sinon.stub(events, "toText").returns("eventId: evt_1\n");

    await command.runner()(["evt_1"], {
      app: appId,
      maxFrames: "7",
      full: true,
    });

    expect(
      toTextStub.calledOnceWithExactly([sampleEvent], {
        maxFrames: 7,
        full: true,
      }),
    ).to.be.true;
  });
});
