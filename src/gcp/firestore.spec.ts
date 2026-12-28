import { expect } from "chai";
import * as sinon from "sinon";
import nock from "../test/helpers/nock";

import { firestoreOrigin } from "../api";
import { FirestoreDocument, queryCollection, StructuredQuery } from "./firestore";

describe("firestore", () => {
  const projectId = "test-project";

  afterEach(() => {
    sinon.restore();
    nock.cleanAll();
  });

  describe("queryCollection", () => {
    const sampleDoc: FirestoreDocument = {
      name: `projects/${projectId}/databases/(default)/documents/trips/trip1/transactions/tx1`,
      fields: { amount: { integerValue: "42" } },
      createTime: "2026-01-01T00:00:00Z",
      updateTime: "2026-01-01T00:00:00Z",
    };

    const structuredQuery: StructuredQuery = {
      from: [{ collectionId: "transactions", allDescendants: false }],
      limit: 10,
    };

    it("queries a root collection under /documents:runQuery", async () => {
      const scope = nock(firestoreOrigin())
        .post(
          `/v1/projects/${projectId}/databases/(default)/documents:runQuery`,
          (body: { structuredQuery?: StructuredQuery }) => {
            expect(body.structuredQuery).to.deep.equal(structuredQuery);
            return true;
          },
        )
        .reply(200, [{ document: sampleDoc }]);

      const result = await queryCollection(projectId, structuredQuery);

      expect(scope.isDone()).to.be.true;
      expect(result.documents).to.deep.equal([sampleDoc]);
    });

    it("queries a subcollection under the parent document :runQuery path", async () => {
      const scope = nock(firestoreOrigin())
        .post(
          `/v1/projects/${projectId}/databases/custom-db/documents/trips/trip1:runQuery`,
          (body: { structuredQuery?: StructuredQuery }) => {
            expect(body.structuredQuery).to.deep.equal(structuredQuery);
            return true;
          },
        )
        .reply(200, [{ document: sampleDoc }, { readTime: "2026-01-01T00:00:00Z" }]);

      const result = await queryCollection(projectId, structuredQuery, {
        databaseId: "custom-db",
        parentDocumentPath: "trips/trip1",
      });

      expect(scope.isDone()).to.be.true;
      expect(result.documents).to.deep.equal([sampleDoc]);
    });

    it("normalizes leading and trailing slashes on parentDocumentPath and supports emulatorUrl", async () => {
      const emulatorUrl = "http://127.0.0.1:8080";
      const scope = nock(emulatorUrl)
        .post(`/v1/projects/${projectId}/databases/(default)/documents/trips/trip1:runQuery`)
        .reply(200, [{ document: sampleDoc }]);

      const result = await queryCollection(projectId, structuredQuery, {
        emulatorUrl,
        parentDocumentPath: "/trips/trip1/",
      });

      expect(scope.isDone()).to.be.true;
      expect(result.documents).to.deep.equal([sampleDoc]);
    });

    it("percent-encodes # in parentDocumentPath segments and keeps raw leaf collectionId in the body", async () => {
      const queryWithSpecialLeaf: StructuredQuery = {
        from: [{ collectionId: "transactions#1", allDescendants: false }],
        limit: 10,
      };
      let requestBody: { structuredQuery?: StructuredQuery } | undefined;
      const scope = nock(firestoreOrigin())
        .post(
          `/v1/projects/${projectId}/databases/(default)/documents/trips/trip%231:runQuery`,
          (body: { structuredQuery?: StructuredQuery }) => {
            requestBody = body;
            return true;
          },
        )
        .reply(200, [{ document: sampleDoc }]);

      const result = await queryCollection(projectId, queryWithSpecialLeaf, {
        parentDocumentPath: "trips/trip#1",
      });

      expect(scope.isDone()).to.be.true;
      expect(requestBody?.structuredQuery).to.deep.equal(queryWithSpecialLeaf);
      expect(result.documents).to.deep.equal([sampleDoc]);
    });

    it("percent-encodes ?, literal %, colons, and spaces in parentDocumentPath segments while preserving slashes", async () => {
      const scope = nock(firestoreOrigin())
        .post(
          `/v1/projects/${projectId}/databases/(default)/documents/trips%20/doc%3Fa%3D1%26b%3D100%2525%3A2:runQuery`,
        )
        .reply(200, []);

      const result = await queryCollection(projectId, structuredQuery, {
        parentDocumentPath: "trips /doc?a=1&b=100%25:2",
      });

      expect(scope.isDone()).to.be.true;
      expect(result.documents).to.deep.equal([]);
    });
  });
});
