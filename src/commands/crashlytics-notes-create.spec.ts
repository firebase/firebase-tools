import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as sinon from "sinon";

import { command, MAX_NOTE_BYTES } from "./crashlytics-notes-create";
import * as notes from "../crashlytics/notes";
import { Note } from "../crashlytics/types";
import { FirebaseError } from "../error";
import { logger } from "../logger";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("crashlytics:notes:create", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const webAppId = "1:1234567890:web:abcdef1234567890";
  const issueId = "issue_123";
  const noteId = "2c1f7e3a-9b1d-4c5e-8f7a-1234567890ab";
  const createdNote: Note = {
    name: `projects/1234567890/apps/${appId}/issues/${issueId}/notes/${noteId}`,
    author: "dev@example.com",
    createTime: "2026-12-11T19:27:03.123Z",
    body: "Fixed in v2.4.1",
  };

  let createNoteStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;

  function loggedOutput(): string {
    return loggerInfoStub.args
      .map((args: unknown[]) => args.filter((a) => a !== undefined).join(" "))
      .join("\n");
  }

  beforeEach(() => {
    sinon.stub(command, "prepare").resolves();
    (command as unknown as { befores: unknown[] }).befores = [];
    createNoteStub = sinon.stub(notes, "createNote").resolves(createdNote);
    loggerInfoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
    sinon.restore();
  });

  describe("validation", () => {
    it("should throw FirebaseError when --app is missing", async () => {
      await expect(command.runner()({ issueId, note: "hi" })).to.be.rejectedWith(
        FirebaseError,
        "Must specify '--app <appId>'",
      );
      expect(createNoteStub.called).to.be.false;
    });

    it("should throw FirebaseError when --issue-id is missing", async () => {
      await expect(command.runner()({ app: appId, note: "hi" })).to.be.rejectedWith(
        FirebaseError,
        "Must specify '--issue-id <id>'",
      );
      expect(createNoteStub.called).to.be.false;
    });

    it("should reject web apps", async () => {
      await expect(command.runner()({ app: webAppId, issueId, note: "hi" })).to.be.rejectedWith(
        FirebaseError,
        `'crashlytics:notes:create' is only supported for Android and Apple apps, but ${webAppId} is a web app.`,
      );
      expect(createNoteStub.called).to.be.false;
    });

    for (const note of [undefined, "", "   ", "\n\t"]) {
      it(`should reject a missing or blank --note (${JSON.stringify(note)})`, async () => {
        await expect(command.runner()({ app: appId, issueId, note })).to.be.rejectedWith(
          FirebaseError,
          "Must specify '--note <text>'.",
        );
        expect(createNoteStub.called).to.be.false;
      });
    }

    it(`should accept a note of exactly ${MAX_NOTE_BYTES} bytes`, async () => {
      const note = "a".repeat(MAX_NOTE_BYTES);

      await command.runner()({ app: appId, issueId, note });

      expect(createNoteStub.calledOnceWithExactly(appId, issueId, note)).to.be.true;
    });

    it("should reject a note over the byte limit, counting multi-byte characters", async () => {
      // "é" is 2 bytes in UTF-8, so this is 4097 characters but 8194 bytes.
      const note = "é".repeat(4097);

      await expect(command.runner()({ app: appId, issueId, note })).to.be.rejectedWith(
        FirebaseError,
        `The note is 8194 bytes, but notes can be at most ${MAX_NOTE_BYTES} bytes (UTF-8).`,
      );
      expect(createNoteStub.called).to.be.false;
    });
  });

  it("should send the note text as typed, including line breaks", async () => {
    const note = "Root cause: null user.\nFixed in PR #123.";

    await command.runner()({ app: `  ${appId}  `, issueId: `  ${issueId}  `, note });

    expect(createNoteStub.calledOnceWithExactly(appId, issueId, note)).to.be.true;
  });

  it("should log the short note ID and a notes:list hint, and return the raw Note", async () => {
    const result = (await command.runner()({
      app: appId,
      issueId,
      note: "Fixed in v2.4.1",
    })) as Note;

    const output = loggedOutput();
    expect(output).to.include(`Created note ${noteId} on issue ${issueId}.`);
    expect(output).to.include(
      `Run 'firebase crashlytics:notes:list --app ${appId} --issue-id ${issueId}' to see all notes on the issue.`,
    );
    expect(output).to.not.include("projects/1234567890");
    expect(result).to.deep.equal(createdNote);
  });

  it("should not print 'undefined' when the response has no name", async () => {
    createNoteStub.resolves({ body: "Fixed in v2.4.1" });

    await command.runner()({ app: appId, issueId, note: "Fixed in v2.4.1" });

    const output = loggedOutput();
    expect(output).to.include(`Created a note on issue ${issueId}.`);
    expect(output).to.not.include("undefined");
  });

  it("should propagate API errors", async () => {
    createNoteStub.rejects(new FirebaseError("Failed to create note", { status: 404 }));

    await expect(
      command.runner()({ app: appId, issueId, note: "Fixed in v2.4.1" }),
    ).to.be.rejectedWith(FirebaseError, "Failed to create note");
    expect(loggerInfoStub.called).to.be.false;
  });
});
