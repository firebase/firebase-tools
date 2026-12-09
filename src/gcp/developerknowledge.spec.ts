import { expect } from "chai";
import * as sinon from "sinon";
import nock from "../test/helpers/nock";

import { developerKnowledgeOrigin } from "../api";
import * as ensureApiEnabled from "../ensureApiEnabled";
import { FirebaseError } from "../error";
import {
  answerQuery,
  batchGetDocuments,
  DEFAULT_DATA_SOURCE_FILTER,
  normalizeDocumentName,
  parseDocumentView,
  searchDocumentChunks,
} from "./developerknowledge";

describe("gcp/developerknowledge", () => {
  let ensureStub: sinon.SinonStub;

  beforeEach(() => {
    ensureStub = sinon.stub(ensureApiEnabled, "ensure").resolves();
  });

  afterEach(() => {
    sinon.restore();
    nock.cleanAll();
  });

  describe("normalizeDocumentName", () => {
    it("keeps canonical documents/ resource names unchanged", () => {
      expect(normalizeDocumentName("documents/firebase.google.com/docs/cli")).to.equal(
        "documents/firebase.google.com/docs/cli",
      );
    });

    it("normalizes https URLs and strips query parameters and fragments", () => {
      expect(
        normalizeDocumentName("https://firebase.google.com/docs/cli#install-cli-mac-linux"),
      ).to.equal("documents/firebase.google.com/docs/cli");
      expect(
        normalizeDocumentName("https://firebase.google.com/docs/cli?hl=en#install-cli-mac-linux"),
      ).to.equal("documents/firebase.google.com/docs/cli");
      expect(normalizeDocumentName("https://firebase.google.com/docs/cli?hl=ja")).to.equal(
        "documents/firebase.google.com/docs/cli",
      );
    });

    it("prefixes bare host/path strings with documents/", () => {
      expect(normalizeDocumentName("firebase.google.com/docs/cli")).to.equal(
        "documents/firebase.google.com/docs/cli",
      );
    });

    it("rejects empty or invalid document names", () => {
      expect(() => normalizeDocumentName("   ")).to.throw(FirebaseError, "must not be empty");
      expect(() => normalizeDocumentName("documents/")).to.throw(
        FirebaseError,
        "Invalid document name",
      );
      expect(() => normalizeDocumentName(`documents/${"a".repeat(500)}`)).to.throw(
        FirebaseError,
        "maximum length",
      );
    });
  });

  describe("parseDocumentView", () => {
    it("defaults to DOCUMENT_VIEW_FULL when omitted", () => {
      expect(parseDocumentView(undefined)).to.equal("DOCUMENT_VIEW_FULL");
    });

    it("maps basic and full case-insensitively", () => {
      expect(parseDocumentView("basic")).to.equal("DOCUMENT_VIEW_BASIC");
      expect(parseDocumentView("Full")).to.equal("DOCUMENT_VIEW_FULL");
    });

    it("throws on invalid values", () => {
      expect(() => parseDocumentView("content")).to.throw(FirebaseError, "Invalid --view value");
      expect(() => parseDocumentView("summary")).to.throw(FirebaseError, "Invalid --view value");
    });
  });

  describe("searchDocumentChunks", () => {
    it("defaults filter to firebase.google.com and omits project header when projectId is omitted", async () => {
      const req = nock(developerKnowledgeOrigin())
        .get("/v1/documents:searchDocumentChunks")
        .query({
          query: "Firestore rules",
          pageSize: "5",
          filter: DEFAULT_DATA_SOURCE_FILTER,
        })
        .matchHeader("x-goog-user-project", (val: unknown) => val === undefined)
        .reply(200, {
          results: [
            {
              parent: "documents/firebase.google.com/docs/firestore/security/get-started",
              id: "chunk-1",
              content: "Security rules content",
              relevanceScore: 0.92,
            },
          ],
        });

      const chunks = await searchDocumentChunks("Firestore rules");

      expect(req.isDone()).to.be.true;
      expect(ensureStub).to.not.have.been.called;
      expect(chunks).to.have.length(1);
      expect(chunks[0].parent).to.equal(
        "documents/firebase.google.com/docs/firestore/security/get-started",
      );
    });

    it("omits filter query param when filter is explicitly empty string", async () => {
      const req = nock(developerKnowledgeOrigin())
        .get("/v1/documents:searchDocumentChunks")
        .query({ query: "Cloud Run", pageSize: "5" })
        .reply(200, { results: [] });

      const chunks = await searchDocumentChunks("Cloud Run", { filter: "" });

      expect(req.isDone()).to.be.true;
      expect(chunks).to.deep.equal([]);
    });

    it("ensures API, passes x-goog-user-project, filter, and paginates up to limit", async () => {
      const page1 = nock(developerKnowledgeOrigin())
        .get("/v1/documents:searchDocumentChunks")
        .query({
          query: "Cloud Functions",
          pageSize: "3",
          filter: 'data_source = "firebase.google.com"',
        })
        .matchHeader("x-goog-user-project", "my-project")
        .reply(200, {
          results: [
            { parent: "documents/firebase.google.com/a", id: "1", content: "A" },
            { parent: "documents/firebase.google.com/b", id: "2", content: "B" },
          ],
          nextPageToken: "tok-2",
        });

      const page2 = nock(developerKnowledgeOrigin())
        .get("/v1/documents:searchDocumentChunks")
        .query({
          query: "Cloud Functions",
          pageSize: "1",
          filter: 'data_source = "firebase.google.com"',
          pageToken: "tok-2",
        })
        .matchHeader("x-goog-user-project", "my-project")
        .reply(200, {
          results: [
            { parent: "documents/firebase.google.com/c", id: "3", content: "C" },
            { parent: "documents/firebase.google.com/d", id: "4", content: "D" },
          ],
        });

      const chunks = await searchDocumentChunks("Cloud Functions", {
        filter: 'data_source = "firebase.google.com"',
        limit: 3,
        projectId: "my-project",
      });

      expect(page1.isDone()).to.be.true;
      expect(page2.isDone()).to.be.true;
      expect(ensureStub).to.have.been.calledOnceWithExactly(
        "my-project",
        developerKnowledgeOrigin(),
        "developerknowledge",
        true,
      );
      expect(chunks.map((c) => c.id)).to.deep.equal(["1", "2", "3"]);
    });

    it("adds a helpful project hint on 403 quota project error without projectId", async () => {
      nock(developerKnowledgeOrigin())
        .get("/v1/documents:searchDocumentChunks")
        .query({
          query: "Firestore",
          pageSize: "5",
          filter: DEFAULT_DATA_SOURCE_FILTER,
        })
        .reply(403, {
          error: {
            code: 403,
            message: "The developerknowledge.googleapis.com API requires a quota project",
            status: "PERMISSION_DENIED",
          },
        });

      await expect(searchDocumentChunks("Firestore")).to.be.rejectedWith(
        FirebaseError,
        /Try passing --project <project_id>/,
      );
    });

    it("validates empty or oversized query and filter", async () => {
      await expect(searchDocumentChunks("   ")).to.be.rejectedWith(
        FirebaseError,
        "must not be empty",
      );
      await expect(searchDocumentChunks("a".repeat(501))).to.be.rejectedWith(
        FirebaseError,
        "maximum length of 500",
      );
      await expect(searchDocumentChunks("ok", { filter: "a".repeat(501) })).to.be.rejectedWith(
        FirebaseError,
        "Filter exceeds the maximum length of 500",
      );
    });
  });

  describe("batchGetDocuments", () => {
    it("defaults view to DOCUMENT_VIEW_FULL when omitted", async () => {
      const req = nock(developerKnowledgeOrigin())
        .get("/v1/documents:batchGet")
        .query({
          names: "documents/firebase.google.com/docs/cli",
          view: "DOCUMENT_VIEW_FULL",
        })
        .reply(200, {
          documents: [{ name: "documents/firebase.google.com/docs/cli", title: "Firebase CLI" }],
        });

      const resp = await batchGetDocuments(["documents/firebase.google.com/docs/cli"]);

      expect(req.isDone()).to.be.true;
      expect(resp.documents).to.have.length(1);
    });

    it("sends repeated names query params and view", async () => {
      const req = nock(developerKnowledgeOrigin())
        .get("/v1/documents:batchGet")
        .query((q: Record<string, unknown>) => {
          const names = q.names;
          return (
            Array.isArray(names) &&
            names.length === 2 &&
            names[0] === "documents/firebase.google.com/docs/cli" &&
            names[1] === "documents/firebase.google.com/docs/firestore" &&
            q.view === "DOCUMENT_VIEW_BASIC"
          );
        })
        .matchHeader("x-goog-user-project", "my-project")
        .reply(200, {
          documents: [
            { name: "documents/firebase.google.com/docs/cli", title: "Firebase CLI" },
            { name: "documents/firebase.google.com/docs/firestore", title: "Firestore" },
          ],
        });

      const resp = await batchGetDocuments(
        ["https://firebase.google.com/docs/cli", "documents/firebase.google.com/docs/firestore"],
        { view: "DOCUMENT_VIEW_BASIC", projectId: "my-project" },
      );

      expect(req.isDone()).to.be.true;
      expect(ensureStub).to.have.been.calledOnce;
      expect(resp.documents).to.have.length(2);
    });

    it("rejects empty or > 20 names", async () => {
      await expect(batchGetDocuments([])).to.be.rejectedWith(
        FirebaseError,
        "Must specify at least one",
      );
      const names = Array.from({ length: 21 }, (_, i) => `documents/firebase.google.com/${i}`);
      await expect(batchGetDocuments(names)).to.be.rejectedWith(
        FirebaseError,
        "more than 20 documents",
      );
    });
  });

  describe("answerQuery", () => {
    it("defaults filter to firebase.google.com when omitted", async () => {
      const req = nock(developerKnowledgeOrigin())
        .post("/v1:answerQuery", {
          query: "How do I deploy rules?",
          filter: DEFAULT_DATA_SOURCE_FILTER,
        })
        .matchHeader("x-goog-user-project", "my-project")
        .reply(200, {
          answer: {
            answerText: "Run `firebase deploy --only firestore:rules`.",
          },
        });

      const resp = await answerQuery("How do I deploy rules?", {
        projectId: "my-project",
      });

      expect(req.isDone()).to.be.true;
      expect(resp.answer?.answerText).to.include("firebase deploy --only firestore:rules");
    });

    it("omits filter field when filter is explicitly empty string", async () => {
      const req = nock(developerKnowledgeOrigin())
        .post("/v1:answerQuery", {
          query: "How do Cloud Run and Firebase integrate?",
        })
        .matchHeader("x-goog-user-project", "my-project")
        .reply(200, {
          answer: { answerText: "Use Firebase Hosting rewrites to Cloud Run." },
        });

      const resp = await answerQuery("How do Cloud Run and Firebase integrate?", {
        filter: "",
        projectId: "my-project",
      });

      expect(req.isDone()).to.be.true;
      expect(resp.answer?.answerText).to.include("Cloud Run");
    });

    it("posts to /v1:answerQuery with x-goog-user-project and custom filter", async () => {
      const req = nock(developerKnowledgeOrigin())
        .post("/v1:answerQuery", {
          query: "How do I deploy rules?",
          filter: 'data_source = "docs.cloud.google.com"',
        })
        .matchHeader("x-goog-user-project", "my-project")
        .reply(200, {
          answer: {
            answerText: "Run `firebase deploy --only firestore:rules`.",
            references: [
              {
                documentReference: {
                  documentChunk: {
                    parent: "documents/firebase.google.com/docs/firestore/security/get-started",
                  },
                },
              },
            ],
          },
        });

      const resp = await answerQuery("How do I deploy rules?", {
        filter: 'data_source = "docs.cloud.google.com"',
        projectId: "my-project",
      });

      expect(req.isDone()).to.be.true;
      expect(ensureStub).to.have.been.calledOnceWithExactly(
        "my-project",
        developerKnowledgeOrigin(),
        "developerknowledge",
        true,
      );
      expect(resp.answer?.answerText).to.include("firebase deploy --only firestore:rules");
    });

    it("validates query length up to 2000 chars", async () => {
      await expect(answerQuery("", { projectId: "my-project" })).to.be.rejectedWith(
        FirebaseError,
        "must not be empty",
      );
      await expect(answerQuery("a".repeat(2001), { projectId: "my-project" })).to.be.rejectedWith(
        FirebaseError,
        "maximum length of 2000",
      );
    });
  });
});
