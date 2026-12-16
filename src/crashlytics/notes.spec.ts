import * as chai from "chai";
import * as sinon from "sinon";
import nock from "../test/helpers/nock";
import * as chaiAsPromised from "chai-as-promised";

import { createNote, deleteNote, listNotes } from "./notes";
import * as ensureApiEnabled from "../ensureApiEnabled";
import { FirebaseError } from "../error";
import { crashlyticsApiOrigin } from "../api";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("notes", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const requestProjectNumber = "1234567890";
  const issueId = "test-issue-id";
  const noteId = "test-note-id";
  const noteBody = "This is a test note.";

  beforeEach(() => {
    sinon.stub(ensureApiEnabled, "ensure").resolves();
  });

  afterEach(() => {
    sinon.restore();
    nock.cleanAll();
  });

  describe("createNote", () => {
    it("should resolve with the response body on success", async () => {
      const mockResponse = { name: `notes/${noteId}`, body: noteBody };

      nock(crashlyticsApiOrigin())
        .post(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/issues/${issueId}/notes`, {
          body: noteBody,
        })
        .reply(200, mockResponse);

      const result = await createNote(appId, issueId, noteBody);

      expect(result).to.deep.equal(mockResponse);
      expect(nock.isDone()).to.be.true;
    });

    it("should throw a FirebaseError if the appId is invalid", async () => {
      const invalidAppId = "invalid-app-id";

      await expect(createNote(invalidAppId, issueId, noteBody)).to.be.rejectedWith(
        FirebaseError,
        "Unable to get the projectId from the AppId.",
      );
    });

    it("should include the API error message and status when the request fails", async () => {
      nock(crashlyticsApiOrigin())
        .post(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/issues/${issueId}/notes`)
        .reply(400, {
          error: { code: 400, message: "Body exceeds maximum size", status: "INVALID_ARGUMENT" },
        });

      const err: unknown = await createNote(appId, issueId, noteBody).then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(err).to.be.instanceOf(FirebaseError);
      const fbErr = err as FirebaseError;
      expect(fbErr.message).to.include(`Failed to create note for issue ${issueId}, app ${appId}:`);
      expect(fbErr.message).to.include("Body exceeds maximum size");
      expect(fbErr.status).to.equal(400);
    });
  });

  describe("deleteNote", () => {
    it("should resolve on success", async () => {
      nock(crashlyticsApiOrigin())
        .delete(
          `/v1alpha/projects/${requestProjectNumber}/apps/${appId}/issues/${issueId}/notes/${noteId}`,
        )
        .reply(200, {});

      await deleteNote(appId, issueId, noteId);

      expect(nock.isDone()).to.be.true;
    });

    it("should throw a FirebaseError if the appId is invalid", async () => {
      const invalidAppId = "invalid-app-id";

      await expect(deleteNote(invalidAppId, issueId, noteId)).to.be.rejectedWith(
        FirebaseError,
        "Unable to get the projectId from the AppId.",
      );
    });
  });

  describe("listNotes", () => {
    it("should resolve with the full response body, including nextPageToken", async () => {
      const mockResponse = {
        notes: [{ name: "note1", body: "a note" }],
        nextPageToken: "next-page",
      };
      const pageSize = 10;

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/issues/${issueId}/notes`)
        .query({
          page_size: `${pageSize}`,
        })
        .reply(200, mockResponse);

      const result = await listNotes(appId, issueId, pageSize);

      expect(result).to.deep.equal(mockResponse);
      expect(nock.isDone()).to.be.true;
    });

    it("should default notes to an empty array when the issue has no notes", async () => {
      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/issues/${issueId}/notes`)
        .query({ page_size: "20" })
        .reply(200, {});

      const result = await listNotes(appId, issueId);

      expect(result).to.deep.equal({ notes: [] });
      expect(nock.isDone()).to.be.true;
    });

    it("should throw a FirebaseError if the appId is invalid", async () => {
      const invalidAppId = "invalid-app-id";
      const pageSize = 10;

      await expect(listNotes(invalidAppId, issueId, pageSize)).to.be.rejectedWith(
        FirebaseError,
        "Unable to get the projectId from the AppId.",
      );
    });
  });
});
