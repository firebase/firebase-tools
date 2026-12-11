import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as sinon from "sinon";

import { command, NotesDeleteResult } from "./crashlytics-notes-delete";
import * as notes from "../crashlytics/notes";
import { FirebaseError } from "../error";
import { logger } from "../logger";
import * as prompt from "../prompt";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("crashlytics:notes:delete", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const webAppId = "1:1234567890:web:abcdef1234567890";
  const issueId = "issue_123";
  const noteId = "2c1f7e3a-9b1d-4c5e-8f7a-1234567890ab";
  const listHint = `Run 'firebase crashlytics:notes:list --app ${appId} --issue-id ${issueId}' to find note IDs.`;

  let deleteNoteStub: sinon.SinonStub;
  let confirmStub: sinon.SinonStub;
  let isNonInteractiveStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;

  function loggedOutput(): string {
    return loggerInfoStub.args
      .map((args: unknown[]) => args.filter((a) => a !== undefined).join(" "))
      .join("\n");
  }

  beforeEach(() => {
    sinon.stub(command, "prepare").resolves();
    (command as unknown as { befores: unknown[] }).befores = [];
    deleteNoteStub = sinon.stub(notes, "deleteNote").resolves(`Deleted note ${noteId}`);
    confirmStub = sinon.stub(prompt, "confirm").resolves(true);
    isNonInteractiveStub = sinon.stub(prompt, "isNonInteractive").returns(false);
    loggerInfoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
    sinon.restore();
  });

  describe("validation", () => {
    it("should throw FirebaseError when --app is missing", async () => {
      await expect(command.runner()(noteId, { issueId })).to.be.rejectedWith(
        FirebaseError,
        "Must specify '--app <appId>'",
      );
      expect(deleteNoteStub.called).to.be.false;
    });

    it("should throw FirebaseError when --issue-id is missing", async () => {
      await expect(command.runner()(noteId, { app: appId })).to.be.rejectedWith(
        FirebaseError,
        "Must specify '--issue-id <id>'",
      );
      expect(deleteNoteStub.called).to.be.false;
    });

    it("should reject web apps", async () => {
      await expect(command.runner()(noteId, { app: webAppId, issueId })).to.be.rejectedWith(
        FirebaseError,
        `'crashlytics:notes:delete' is only supported for Android and Apple apps, but ${webAppId} is a web app.`,
      );
      expect(deleteNoteStub.called).to.be.false;
    });

    it("should throw FirebaseError with a notes:list hint when noteId is blank", async () => {
      await expect(command.runner()("   ", { app: appId, issueId })).to.be.rejectedWith(
        FirebaseError,
        `Must specify '<noteId>'. ${listHint}`,
      );
      expect(deleteNoteStub.called).to.be.false;
    });

    it("should reject a full note resource name", async () => {
      const name = `projects/1234567890/apps/${appId}/issues/${issueId}/notes/${noteId}`;

      await expect(command.runner()(name, { app: appId, issueId })).to.be.rejectedWith(
        FirebaseError,
        `Invalid note ID '${name}'. Pass only the note ID`,
      );
      expect(confirmStub.called).to.be.false;
      expect(deleteNoteStub.called).to.be.false;
    });
  });

  describe("confirmation", () => {
    it("should prompt, defaulting to no, and delete when confirmed", async () => {
      await command.runner()(`  ${noteId}  `, { app: appId, issueId: `  ${issueId}  ` });

      expect(confirmStub.calledOnce).to.be.true;
      expect(confirmStub.firstCall.args[0]).to.deep.include({
        message: `Delete note ${noteId} from issue ${issueId}? This cannot be undone.`,
        default: false,
      });
      expect(deleteNoteStub.calledOnceWithExactly(appId, issueId, noteId)).to.be.true;
    });

    it("should not delete when the user declines", async () => {
      confirmStub.resolves(false);

      await expect(command.runner()(noteId, { app: appId, issueId })).to.be.rejectedWith(
        FirebaseError,
        "Note deletion canceled.",
      );
      expect(deleteNoteStub.called).to.be.false;
    });

    it("should skip the prompt with --force", async () => {
      await command.runner()(noteId, { app: appId, issueId, force: true });

      expect(confirmStub.called).to.be.false;
      expect(deleteNoteStub.calledOnceWithExactly(appId, issueId, noteId)).to.be.true;
    });

    it("should require --force with --non-interactive", async () => {
      await expect(
        command.runner()(noteId, { app: appId, issueId, nonInteractive: true }),
      ).to.be.rejectedWith(
        FirebaseError,
        `Deleting a note requires confirmation. Pass --force to delete note ${noteId} without prompting.`,
      );
      expect(confirmStub.called).to.be.false;
      expect(deleteNoteStub.called).to.be.false;
    });

    it("should require --force when the CLI is globally non-interactive (e.g. --json)", async () => {
      isNonInteractiveStub.returns(true);

      await expect(command.runner()(noteId, { app: appId, issueId })).to.be.rejectedWith(
        FirebaseError,
        "Pass --force",
      );
      expect(deleteNoteStub.called).to.be.false;

      await command.runner()(noteId, { app: appId, issueId, force: true });
      expect(deleteNoteStub.calledOnce).to.be.true;
    });
  });

  it("should log success and return the deleted note's IDs", async () => {
    const result = (await command.runner()(noteId, {
      app: appId,
      issueId,
      force: true,
    })) as NotesDeleteResult;

    expect(loggedOutput()).to.include(`Deleted note ${noteId} from issue ${issueId}.`);
    expect(result).to.deep.equal({ appId, issueId, noteId });
  });

  for (const status of [400, 404]) {
    it(`should add a notes:list hint to ${status} API errors`, async () => {
      deleteNoteStub.rejects(new FirebaseError("Note not found", { status }));

      const err: unknown = await command
        .runner()(noteId, { app: appId, issueId, force: true })
        .then(
          () => undefined,
          (e: unknown) => e,
        );

      expect(err).to.be.instanceOf(FirebaseError);
      const fbErr = err as FirebaseError;
      expect(fbErr.message).to.equal(`Note not found\n${listHint}`);
      expect(fbErr.status).to.equal(status);
      expect(loggerInfoStub.called).to.be.false;
    });
  }

  it("should pass other API errors through unchanged", async () => {
    const forbidden = new FirebaseError("Permission denied", { status: 403 });
    deleteNoteStub.rejects(forbidden);

    await expect(command.runner()(noteId, { app: appId, issueId, force: true })).to.be.rejectedWith(
      forbidden,
    );
  });
});
