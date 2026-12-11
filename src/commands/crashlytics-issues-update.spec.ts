import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as sinon from "sinon";

import { command } from "./crashlytics-issues-update";
import * as issues from "../crashlytics/issues";
import { ErrorType, Issue, State } from "../crashlytics/types";
import { FirebaseError } from "../error";
import { logger } from "../logger";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("crashlytics:issues:update", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const webAppId = "1:1234567890:web:abcdef1234567890";
  const issueId = "issue_123";

  let updateIssueStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;

  function loggedText(): string {
    return loggerInfoStub
      .getCalls()
      .map((call) => call.args.filter((a) => a !== undefined).join(" "))
      .join("\n");
  }

  beforeEach(() => {
    sinon.stub(command, "prepare").resolves();
    (command as unknown as { befores: unknown[] }).befores = [];
    // Mobile apps return only `name` and `state`.
    updateIssueStub = sinon.stub(issues, "updateIssue").callsFake((_appId, _issueId, state) =>
      Promise.resolve({
        name: `projects/1234567890/apps/${appId}/issues/${issueId}`,
        state,
      } as Issue),
    );
    loggerInfoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
    sinon.restore();
  });

  describe("validation", () => {
    it("should throw FirebaseError when --app is missing", async () => {
      await expect(command.runner()(issueId, { state: "CLOSED" })).to.be.rejectedWith(
        FirebaseError,
        "Must specify '--app <appId>'",
      );
      expect(updateIssueStub.called).to.be.false;
    });

    it("should throw FirebaseError when issueId is empty", async () => {
      await expect(command.runner()("   ", { app: appId, state: "CLOSED" })).to.be.rejectedWith(
        FirebaseError,
        "Must specify '<issueId>'.",
      );
      expect(updateIssueStub.called).to.be.false;
    });

    it("should throw FirebaseError listing valid states when --state is missing", async () => {
      await expect(command.runner()(issueId, { app: appId })).to.be.rejectedWith(
        FirebaseError,
        "Must specify '--state <state>'. Valid values are: OPEN, CLOSED, MUTED.",
      );
      expect(updateIssueStub.called).to.be.false;
    });

    it("should treat a blank --state as missing", async () => {
      await expect(command.runner()(issueId, { app: appId, state: "  " })).to.be.rejectedWith(
        FirebaseError,
        "Must specify '--state <state>'",
      );
      expect(updateIssueStub.called).to.be.false;
    });

    for (const invalid of ["RESOLVED", "STATE_UNSPECIFIED", "state_unspecified", "close"]) {
      it(`should reject invalid --state '${invalid}'`, async () => {
        await expect(command.runner()(issueId, { app: appId, state: invalid })).to.be.rejectedWith(
          FirebaseError,
          `Invalid value '${invalid}' for '--state'. Valid values are: OPEN, CLOSED, MUTED.`,
        );
        expect(updateIssueStub.called).to.be.false;
      });
    }
  });

  describe("state normalization", () => {
    const cases: Array<[string, State]> = [
      ["CLOSED", State.CLOSED],
      ["closed", State.CLOSED],
      ["Closed", State.CLOSED],
      ["  closed  ", State.CLOSED],
      ["OPEN", State.OPEN],
      ["open", State.OPEN],
      ["MUTED", State.MUTED],
      ["muted", State.MUTED],
    ];
    for (const [input, expected] of cases) {
      it(`should send ${expected} for --state '${input}'`, async () => {
        await command.runner()(issueId, { app: appId, state: input });

        expect(updateIssueStub.calledOnceWithExactly(appId, issueId, expected)).to.be.true;
      });
    }
  });

  describe("output", () => {
    it("should return the raw API response and log a success line for a minimal mobile response", async () => {
      const result = (await command.runner()(issueId, { app: appId, state: "closed" })) as Issue;

      expect(result).to.deep.equal({
        name: `projects/1234567890/apps/${appId}/issues/${issueId}`,
        state: State.CLOSED,
      });
      const text = loggedText();
      expect(text).to.include(`Updated issue ${issueId} to state CLOSED.`);
      expect(text).to.include(
        `Run 'firebase crashlytics:issues:get --app ${appId} ${issueId}' to see the full issue details.`,
      );
      expect(text).to.not.include("undefined");
    });

    it("should return the full Issue unchanged for a web response", async () => {
      const webIssue: Issue = {
        name: `projects/my-project/apps/${webAppId}/issues/CLz__7a-tdeEwAE`,
        id: "CLz__7a-tdeEwAE",
        title: "TypeError: Cannot read properties of undefined",
        errorType: ErrorType.FATAL,
        state: State.MUTED,
        signals: [],
      };
      updateIssueStub.resolves(webIssue);

      const result = (await command.runner()("CLz__7a-tdeEwAE", {
        app: webAppId,
        state: "MUTED",
      })) as Issue;

      expect(updateIssueStub.calledOnceWithExactly(webAppId, "CLz__7a-tdeEwAE", State.MUTED)).to.be
        .true;
      expect(result).to.deep.equal(webIssue);
      expect(loggedText()).to.include("Updated issue CLz__7a-tdeEwAE to state MUTED.");
    });

    it("should trim the issue ID before calling the API", async () => {
      await command.runner()(`  ${issueId}  `, { app: appId, state: "OPEN" });

      expect(updateIssueStub.calledOnceWithExactly(appId, issueId, State.OPEN)).to.be.true;
    });

    it("should propagate API errors", async () => {
      updateIssueStub.rejects(new FirebaseError("Request failed with status 404", { status: 404 }));

      await expect(command.runner()(issueId, { app: appId, state: "CLOSED" })).to.be.rejectedWith(
        FirebaseError,
        "404",
      );
      expect(loggerInfoStub.called).to.be.false;
    });
  });
});
