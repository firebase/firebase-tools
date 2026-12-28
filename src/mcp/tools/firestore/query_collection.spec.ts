import { expect } from "chai";
import * as sinon from "sinon";
import nock from "../../../test/helpers/nock";

import { firestoreOrigin } from "../../../api";
import { Config } from "../../../config";
import { Emulators } from "../../../emulator/types";
import * as firestore from "../../../gcp/firestore";
import { RC } from "../../../rc";
import { FirebaseMcpServer } from "../../index";
import { McpContext } from "../../types";
import { mcpError, toContent } from "../../util";
import { query_collection } from "./query_collection";

describe("query_collection tool", () => {
  const projectId = "test-project";

  let getEmulatorUrlStub: sinon.SinonStub<
    Parameters<FirebaseMcpServer["getEmulatorUrl"]>,
    ReturnType<FirebaseMcpServer["getEmulatorUrl"]>
  >;
  let ctx: McpContext;

  beforeEach(() => {
    const host = new FirebaseMcpServer({ projectRoot: "/test-dir" });
    getEmulatorUrlStub = sinon.stub(host, "getEmulatorUrl");
    ctx = {
      projectId,
      accountEmail: "test@example.com",
      config: new Config({}, { cwd: "/test-dir" }),
      host,
      rc: new RC(undefined, { projects: { default: projectId } }),
      firebaseCliCommand: "firebase",
      isBillingEnabled: true,
    };
  });

  afterEach(() => {
    sinon.restore();
    nock.cleanAll();
  });

  describe("query construction and validation", () => {
    let queryCollectionStub: sinon.SinonStub<
      Parameters<typeof firestore.queryCollection>,
      ReturnType<typeof firestore.queryCollection>
    >;

    beforeEach(() => {
      queryCollectionStub = sinon.stub(firestore, "queryCollection");
    });

    it("queries a top-level collection and omits where when filters is empty", async () => {
      const doc: firestore.FirestoreDocument = {
        name: `projects/${projectId}/databases/(default)/documents/trips/trip1`,
        fields: { destination: { stringValue: "Paris" } },
        createTime: "2026-01-01T00:00:00Z",
        updateTime: "2026-01-01T00:00:00Z",
      };
      queryCollectionStub.resolves({ documents: [doc] });

      const result = await query_collection.fn(
        {
          collection_path: "trips",
          filters: [],
          use_emulator: false,
        },
        ctx,
      );

      expect(queryCollectionStub).to.have.been.calledOnceWithExactly(
        projectId,
        {
          from: [{ collectionId: "trips", allDescendants: false }],
          limit: 10,
        },
        {
          databaseId: undefined,
          emulatorUrl: undefined,
          parentDocumentPath: undefined,
        },
      );
      expect(queryCollectionStub.firstCall.args[1]).to.not.have.property("where");
      expect(result).to.deep.equal(
        toContent({
          documents: [{ __path__: "trips/trip1", destination: "Paris" }],
        }),
      );
    });

    it("strips leading and trailing slashes from top-level collection paths", async () => {
      queryCollectionStub.resolves({ documents: [] });

      await query_collection.fn(
        {
          collection_path: "/trips/",
          filters: [],
          use_emulator: false,
        },
        ctx,
      );

      expect(queryCollectionStub).to.have.been.calledOnceWithExactly(
        projectId,
        {
          from: [{ collectionId: "trips", allDescendants: false }],
          limit: 10,
        },
        {
          databaseId: undefined,
          emulatorUrl: undefined,
          parentDocumentPath: undefined,
        },
      );
    });

    it("preserves whitespace while stripping only boundary slashes", async () => {
      queryCollectionStub.resolves({ documents: [] });

      await query_collection.fn(
        {
          collection_path: "trips ",
          filters: [],
          use_emulator: false,
        },
        ctx,
      );
      await query_collection.fn(
        {
          collection_path: "/trips /doc 1/transactions /",
          filters: [],
          use_emulator: false,
        },
        ctx,
      );

      expect(queryCollectionStub).to.have.been.calledTwice;
      expect(queryCollectionStub.firstCall).to.have.been.calledWithExactly(
        projectId,
        {
          from: [{ collectionId: "trips ", allDescendants: false }],
          limit: 10,
        },
        {
          databaseId: undefined,
          emulatorUrl: undefined,
          parentDocumentPath: undefined,
        },
      );
      expect(queryCollectionStub.secondCall).to.have.been.calledWithExactly(
        projectId,
        {
          from: [{ collectionId: "transactions ", allDescendants: false }],
          limit: 10,
        },
        {
          databaseId: undefined,
          emulatorUrl: undefined,
          parentDocumentPath: "trips /doc 1",
        },
      );
    });

    it("splits a subcollection path into parent document path and collectionId", async () => {
      const doc: firestore.FirestoreDocument = {
        name: `projects/${projectId}/databases/(default)/documents/trips/0NK4xpv3AMbbdUq9ypIc/transactions/tx1`,
        fields: { amount: { integerValue: "100" } },
        createTime: "2026-01-01T00:00:00Z",
        updateTime: "2026-01-01T00:00:00Z",
      };
      queryCollectionStub.resolves({ documents: [doc] });

      const result = await query_collection.fn(
        {
          collection_path: "trips/0NK4xpv3AMbbdUq9ypIc/transactions",
          filters: [
            {
              field: "currency",
              op: "EQUAL",
              compare_value: { string_value: "USD" },
            },
          ],
          order: { orderBy: "amount", orderByDirection: "DESCENDING" },
          limit: 5,
          database: "my-db",
          use_emulator: false,
        },
        ctx,
      );

      expect(queryCollectionStub).to.have.been.calledOnceWithExactly(
        projectId,
        {
          from: [{ collectionId: "transactions", allDescendants: false }],
          where: {
            compositeFilter: {
              op: "AND",
              filters: [
                {
                  fieldFilter: {
                    field: { fieldPath: "currency" },
                    op: "EQUAL",
                    value: { stringValue: "USD" },
                  },
                },
              ],
            },
          },
          orderBy: [{ field: { fieldPath: "amount" }, direction: "DESCENDING" }],
          limit: 5,
        },
        {
          databaseId: "my-db",
          emulatorUrl: undefined,
          parentDocumentPath: "trips/0NK4xpv3AMbbdUq9ypIc",
        },
      );
      expect(result).to.deep.equal(
        toContent({
          documents: [
            {
              __path__: "trips/0NK4xpv3AMbbdUq9ypIc/transactions/tx1",
              amount: 100,
            },
          ],
        }),
      );
    });

    it("supports deeply nested subcollections, emulator mode, and omits where when filters is empty", async () => {
      getEmulatorUrlStub.resolves("http://127.0.0.1:8080");
      queryCollectionStub.resolves({ documents: [] });

      await query_collection.fn(
        {
          collection_path: "/orgs/org1/trips/trip1/transactions/",
          filters: [],
          use_emulator: true,
        },
        ctx,
      );

      expect(getEmulatorUrlStub).to.have.been.calledOnceWithExactly(Emulators.FIRESTORE);
      expect(queryCollectionStub).to.have.been.calledOnceWithExactly(
        projectId,
        {
          from: [{ collectionId: "transactions", allDescendants: false }],
          limit: 10,
        },
        {
          databaseId: undefined,
          emulatorUrl: "http://127.0.0.1:8080",
          parentDocumentPath: "orgs/org1/trips/trip1",
        },
      );
      expect(queryCollectionStub.firstCall.args[1]).to.not.have.property("where");
    });

    it("returns an error when collection_path is empty or slashes only", async () => {
      const emptyResult = await query_collection.fn(
        { collection_path: "", filters: [], use_emulator: false },
        ctx,
      );
      const slashResult = await query_collection.fn(
        { collection_path: "///", filters: [], use_emulator: false },
        ctx,
      );

      expect(emptyResult).to.deep.equal(mcpError("Must supply at least one collection path."));
      expect(slashResult).to.deep.equal(mcpError("Must supply at least one collection path."));
      expect(queryCollectionStub).to.not.have.been.called;
    });

    it("returns an error when collection_path contains empty segments", async () => {
      const result = await query_collection.fn(
        {
          collection_path: "trips//transactions",
          filters: [],
          use_emulator: false,
        },
        ctx,
      );

      expect(result.isError).to.be.true;
      expect(result).to.deep.equal(
        mcpError('Invalid collection path "trips//transactions": path segments must not be empty.'),
      );
      expect(queryCollectionStub).to.not.have.been.called;
    });

    it("returns an error when collection_path points to a document (even segments)", async () => {
      const result = await query_collection.fn(
        {
          collection_path: "trips/0NK4xpv3AMbbdUq9ypIc",
          filters: [],
          use_emulator: false,
        },
        ctx,
      );

      expect(result.isError).to.be.true;
      expect(result).to.deep.equal(
        mcpError(
          'Invalid collection path "trips/0NK4xpv3AMbbdUq9ypIc": expected a collection path with an odd number of segments (e.g. "collection" or "parentCollection/parentDocument/collection"), got 2.',
        ),
      );
      expect(queryCollectionStub).to.not.have.been.called;
    });
  });

  describe("HTTP boundary", () => {
    it("omits where for unfiltered root collection queries", async () => {
      let requestBody: { structuredQuery?: firestore.StructuredQuery } | undefined;
      const scope = nock(firestoreOrigin())
        .post(
          `/v1/projects/${projectId}/databases/(default)/documents:runQuery`,
          (body: { structuredQuery?: firestore.StructuredQuery }) => {
            requestBody = body;
            return true;
          },
        )
        .reply(200, []);

      const result = await query_collection.fn(
        {
          collection_path: "trips",
          filters: [],
          use_emulator: false,
        },
        ctx,
      );

      expect(scope.isDone()).to.be.true;
      expect(requestBody?.structuredQuery).to.deep.equal({
        from: [{ collectionId: "trips", allDescendants: false }],
        limit: 10,
      });
      expect(requestBody?.structuredQuery).to.not.have.property("where");
      expect(result).to.deep.equal(toContent({ documents: [] }));
    });

    it("omits where, encodes parent segments, and keeps raw leaf collectionId for nested queries", async () => {
      const doc: firestore.FirestoreDocument = {
        name: `projects/${projectId}/databases/(default)/documents/trips/trip#1/transactions/tx1`,
        fields: { amount: { integerValue: "25" } },
        createTime: "2026-01-01T00:00:00Z",
        updateTime: "2026-01-01T00:00:00Z",
      };
      let requestBody: { structuredQuery?: firestore.StructuredQuery } | undefined;
      const scope = nock(firestoreOrigin())
        .post(
          `/v1/projects/${projectId}/databases/(default)/documents/trips/trip%231:runQuery`,
          (body: { structuredQuery?: firestore.StructuredQuery }) => {
            requestBody = body;
            return true;
          },
        )
        .reply(200, [{ document: doc }]);

      const result = await query_collection.fn(
        {
          collection_path: "trips/trip#1/transactions",
          filters: [],
          use_emulator: false,
        },
        ctx,
      );

      expect(scope.isDone()).to.be.true;
      expect(requestBody?.structuredQuery).to.deep.equal({
        from: [{ collectionId: "transactions", allDescendants: false }],
        limit: 10,
      });
      expect(requestBody?.structuredQuery).to.not.have.property("where");
      expect(result).to.deep.equal(
        toContent({
          documents: [{ __path__: "trips/trip#1/transactions/tx1", amount: 25 }],
        }),
      );
    });
  });
});
