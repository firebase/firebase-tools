import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as sinon from "sinon";

import { command } from "./crashlytics-notes-list";
import * as commandUtils from "../crashlytics/commandUtils";
import * as notes from "../crashlytics/notes";
import { ListNotesResponse } from "../crashlytics/types";
import { FirebaseError } from "../error";
import { logger } from "../logger";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("crashlytics:notes:list", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const webAppId = "1:1234567890:web:abcdef1234567890";
  const issueId = "issue_123";
  const noteId = "2c1f7e3a-9b1d-4c5e-8f7a-1234567890ab";
  const sampleResponse: ListNotesResponse = {
    notes: [
      {
        name: `projects/1234567890/apps/${appId}/issues/${issueId}/notes/${noteId}`,
        author: "dev@example.com",
        createTime: "2026-12-11T19:27:03.123Z",
        body: "Root cause: null user.\nFixed in PR #123.",
      },
    ],
  };

  let listNotesStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;

  function loggedOutput(): string {
    return loggerInfoStub.args.map((args: unknown[]) => args.join(" ")).join("\n");
  }

  beforeEach(() => {
    sinon.stub(command, "prepare").resolves();
    (command as unknown as { befores: unknown[] }).befores = [];
    listNotesStub = sinon.stub(notes, "listNotes").resolves(sampleResponse);
    loggerInfoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
    sinon.restore();
  });

  describe("validation", () => {
    it("should throw FirebaseError when --app is missing", async () => {
      await expect(command.runner()({ issueId })).to.be.rejectedWith(
        FirebaseError,
        "Must specify '--app <appId>'",
      );
      expect(listNotesStub.called).to.be.false;
    });

    it("should throw FirebaseError with a topIssues hint when --issue-id is missing", async () => {
      await expect(command.runner()({ app: appId })).to.be.rejectedWith(
        FirebaseError,
        `Must specify '--issue-id <id>'. Run 'firebase crashlytics:reports:get --app ${appId} topIssues' to find issue IDs.`,
      );
      expect(listNotesStub.called).to.be.false;
    });

    it("should reject web apps", async () => {
      await expect(command.runner()({ app: webAppId, issueId })).to.be.rejectedWith(
        FirebaseError,
        `'crashlytics:notes:list' is only supported for Android and Apple apps, but ${webAppId} is a web app.`,
      );
      expect(listNotesStub.called).to.be.false;
    });

    for (const limit of ["0", "-1", "101", "abc"]) {
      it(`should reject --limit '${limit}'`, async () => {
        await expect(command.runner()({ app: appId, issueId, limit })).to.be.rejectedWith(
          FirebaseError,
          "'--limit'",
        );
        expect(listNotesStub.called).to.be.false;
      });
    }
  });

  it("should trim inputs and use the default limit of 20", async () => {
    await command.runner()({ app: `  ${appId}  `, issueId: `  ${issueId}  ` });

    expect(listNotesStub.calledOnceWithExactly(appId, issueId, 20)).to.be.true;
  });

  it("should pass --limit to the API", async () => {
    await command.runner()({ app: appId, issueId, limit: "50" });

    expect(listNotesStub.calledOnceWithExactly(appId, issueId, 50)).to.be.true;
  });

  it("should print a table with the short note ID, author, time, and body, and return the raw response", async () => {
    const result = (await command.runner()({ app: appId, issueId })) as ListNotesResponse;

    const output = loggedOutput();
    expect(output).to.include("Note ID");
    expect(output).to.include(noteId);
    expect(output).to.not.include("projects/1234567890");
    expect(output).to.include("dev@example.com");
    expect(output).to.include("2026-12-11T19:27:03.123Z");
    expect(output).to.include("Root cause: null user.");
    expect(output).to.include("Fixed in PR #123.");
    expect(output).to.not.include("Showing the");
    expect(result).to.deep.equal(sampleResponse);
  });

  it("should log an empty-state message with a notes:create hint when there are no notes", async () => {
    listNotesStub.resolves({ notes: [] });

    const result = (await command.runner()({ app: appId, issueId })) as ListNotesResponse;

    expect(loggedOutput()).to.equal(
      `No notes found for issue ${issueId}. Run 'firebase crashlytics:notes:create --app ${appId} --issue-id ${issueId} --note "<text>"' to add one.`,
    );
    expect(result).to.deep.equal({ notes: [] });
  });

  it("should suggest --limit when more notes exist", async () => {
    listNotesStub.resolves({ ...sampleResponse, nextPageToken: "next" });

    await command.runner()({ app: appId, issueId });

    expect(loggedOutput()).to.include(
      "Showing the 1 most recent notes. Use '--limit <number>' to show more (up to 100).",
    );
  });

  it("should not suggest --limit when it is already at the maximum", async () => {
    listNotesStub.resolves({ ...sampleResponse, nextPageToken: "next" });

    await command.runner()({ app: appId, issueId, limit: 100 });

    const output = loggedOutput();
    expect(output).to.include("Showing the 1 most recent notes. Older notes are not shown.");
    expect(output).to.not.include("--limit");
  });

  it("should write raw JSON and skip the table when --output is set", async () => {
    const writeStub = sinon.stub(commandUtils, "writeOutputFileIfRequested").resolves(true);

    const result = (await command.runner()({
      app: appId,
      issueId,
      output: "/tmp/notes.json",
    })) as ListNotesResponse;

    expect(
      writeStub.calledOnceWithExactly(sampleResponse, sinon.match({ output: "/tmp/notes.json" })),
    ).to.be.true;
    expect(loggerInfoStub.called).to.be.false;
    expect(result).to.deep.equal(sampleResponse);
  });

  it("should propagate API errors", async () => {
    listNotesStub.rejects(new FirebaseError("Request failed with status 404", { status: 404 }));

    await expect(command.runner()({ app: appId, issueId })).to.be.rejectedWith(
      FirebaseError,
      "404",
    );
    expect(loggerInfoStub.called).to.be.false;
  });
});
