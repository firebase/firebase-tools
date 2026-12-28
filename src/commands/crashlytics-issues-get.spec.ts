import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as sinon from "sinon";

import { command } from "./crashlytics-issues-get";
import * as commandUtils from "../crashlytics/commandUtils";
import * as issues from "../crashlytics/issues";
import { ErrorType, Issue, Signal, State } from "../crashlytics/types";
import { FirebaseError } from "../error";
import { logger } from "../logger";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("crashlytics:issues:get", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const sampleIssue: Issue = {
    id: "issue_123",
    title: "MainActivity.kt:42",
    subtitle: "java.lang.NullPointerException",
    state: State.OPEN,
    errorType: ErrorType.FATAL,
    firstSeenVersion: "1.0.0",
    lastSeenVersion: "1.2.0",
    signals: [{ signal: Signal.SIGNAL_FRESH, description: "New issue" }],
    notesCount: 2,
    sampleEvent: "projects/1234567890/apps/1:1234567890:android:abcdef1234567890/events/evt_1",
    uri: "https://console.firebase.google.com/project/_/crashlytics",
  };

  let getIssueStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;

  beforeEach(() => {
    sinon.stub(command, "prepare").resolves();
    (command as unknown as { befores: unknown[] }).befores = [];
    getIssueStub = sinon.stub(issues, "getIssue").resolves(sampleIssue);
    loggerInfoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
    sinon.restore();
  });

  it("should throw FirebaseError when --app is missing", async () => {
    await expect(command.runner()("issue_123", {})).to.be.rejectedWith(
      FirebaseError,
      "Must specify '--app <appId>'",
    );
    expect(getIssueStub.called).to.be.false;
  });

  it("should throw FirebaseError when issueId is empty", async () => {
    await expect(command.runner()("   ", { app: appId })).to.be.rejectedWith(
      FirebaseError,
      "Must specify '<issueId>'.",
    );
    expect(getIssueStub.called).to.be.false;
  });

  it("should fetch the issue, log a summary table, and return the raw Issue", async () => {
    const result = await command.runner()("issue_123", { app: appId });

    expect(getIssueStub.calledOnceWithExactly(appId, "issue_123")).to.be.true;
    expect(result).to.deep.equal(sampleIssue);
    expect(loggerInfoStub.calledTwice).to.be.true;
    const output = String(loggerInfoStub.firstCall.args[0]);
    expect(output).to.include("issue_123");
    expect(output).to.include("MainActivity.kt:42");
    expect(output).to.include("SIGNAL_FRESH");
  });

  it("should show the short mobile sample event ID and an events:get hint", async () => {
    const mobileSampleEvent = `projects/1234567890/apps/${appId}/events/69a1b2c3d4e5_abc123def456`;
    getIssueStub.resolves({ ...sampleIssue, sampleEvent: mobileSampleEvent });

    const result = (await command.runner()("issue_123", { app: appId })) as Issue;

    const table = String(loggerInfoStub.firstCall.args[0]);
    expect(table).to.include("Sample Event");
    expect(table).to.include("69a1b2c3d4e5_abc123def456");
    expect(table).to.not.include("projects/1234567890");
    expect(String(loggerInfoStub.secondCall.args[0])).to.equal(
      `Run 'firebase crashlytics:events:get --app ${appId} 69a1b2c3d4e5_abc123def456' to inspect the sample event.`,
    );
    // The returned value (used for --json) keeps the full resource name.
    expect(result.sampleEvent).to.equal(mobileSampleEvent);
  });

  it("should show the short web sample event ID without the sessionEventKey query", async () => {
    const webAppId = "1:914768189450:web:1fbe45dd73540bc6daa7f3";
    const webSampleEvent = `projects/trace-test-project-42039/apps/${webAppId}/events/1tsuq1we3blj5?sessionEventKey=sess-abc`;
    const webIssue: Issue = {
      id: "CLz__7a-tdeEwAE",
      title: "TypeError: Cannot read properties of undefined",
      state: State.OPEN,
      signals: [],
      sampleEvent: webSampleEvent,
    };
    getIssueStub.resolves(webIssue);

    const result = (await command.runner()("CLz__7a-tdeEwAE", { app: webAppId })) as Issue;

    const table = String(loggerInfoStub.firstCall.args[0]);
    expect(table).to.include("1tsuq1we3blj5");
    expect(table).to.not.include("trace-test-project-42039");
    expect(table).to.not.include("sessionEventKey");
    expect(String(loggerInfoStub.secondCall.args[0])).to.equal(
      `Run 'firebase crashlytics:events:get --app ${webAppId} 1tsuq1we3blj5' to inspect the sample event.`,
    );
    expect(result).to.deep.equal(webIssue);
  });

  it("should omit the Sample Event row and events:get hint when there is no sample event", async () => {
    getIssueStub.resolves({ ...sampleIssue, sampleEvent: undefined });

    await command.runner()("issue_123", { app: appId });

    expect(loggerInfoStub.calledOnce).to.be.true;
    const output = String(loggerInfoStub.firstCall.args[0]);
    expect(output).to.not.include("Sample Event");
    expect(output).to.not.include("crashlytics:events:get");
  });

  it("should write raw JSON to file and skip table output when --output is set", async () => {
    const writeStub = sinon.stub(commandUtils, "writeOutputFileIfRequested").resolves(true);

    const result = await command.runner()("issue_123", {
      app: appId,
      output: "/tmp/issue.json",
    });

    expect(writeStub.calledOnceWithExactly(sampleIssue, sinon.match({ output: "/tmp/issue.json" })))
      .to.be.true;
    expect(loggerInfoStub.called).to.be.false;
    expect(result).to.deep.equal(sampleIssue);
  });

  it("should skip empty rows when issue only has an id", async () => {
    const minimalIssue: Issue = { id: "issue_minimal", signals: [] };
    getIssueStub.resolves(minimalIssue);

    const result = await command.runner()("issue_minimal", { app: appId });

    expect(result).to.deep.equal(minimalIssue);
    expect(loggerInfoStub.calledOnce).to.be.true;
    const output = String(loggerInfoStub.firstCall.args[0]);
    expect(output).to.include("Issue ID");
    expect(output).to.include("issue_minimal");
    expect(output).to.not.include("Title");
    expect(output).to.not.include("Subtitle");
    expect(output).to.not.include("Signals");
    expect(output).to.not.include("Notes Count");
    expect(output).to.not.include("Console URI");
  });
});
