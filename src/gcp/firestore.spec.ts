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

      const result = await queryCollection(
        projectId,
        structuredQuery,
        "custom-db",
        undefined,
        "trips/trip1",
      );

      expect(scope.isDone()).to.be.true;
      expect(result.documents).to.deep.equal([sampleDoc]);
    });

    it("normalizes leading and trailing slashes on parentDocumentPath and supports emulatorUrl", async () => {
      const emulatorUrl = "http://127.0.0.1:8080";
      const scope = nock(emulatorUrl)
        .post(`/v1/projects/${projectId}/databases/(default)/documents/trips/trip1:runQuery`)
        .reply(200, [{ document: sampleDoc }]);

      const result = await queryCollection(
        projectId,
        structuredQuery,
        undefined,
        emulatorUrl,
        "/trips/trip1/",
      );

      expect(scope.isDone()).to.be.true;
      expect(result.documents).to.deep.equal([sampleDoc]);
    });
  });
});
