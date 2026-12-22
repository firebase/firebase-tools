import { expect } from "chai";
import * as sinon from "sinon";

import { Emulators } from "../../../emulator/types";
import * as firestore from "../../../gcp/firestore";
import { McpContext } from "../../types";
import { mcpError, toContent } from "../../util";
import { query_collection } from "./query_collection";

describe("query_collection tool", () => {
  const projectId = "test-project";

  let queryCollectionStub: sinon.SinonStub;
  let getEmulatorUrlStub: sinon.SinonStub;
  let ctx: McpContext;

  beforeEach(() => {
    queryCollectionStub = sinon.stub(firestore, "queryCollection");
    getEmulatorUrlStub = sinon.stub();
    ctx = {
      projectId,
      host: {
        getEmulatorUrl: getEmulatorUrlStub,
      },
    } as unknown as McpContext;
  });

  afterEach(() => {
    sinon.restore();
  });

  it("queries a top-level collection", async () => {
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
        where: { compositeFilter: { op: "AND", filters: [] } },
        limit: 10,
      },
      undefined,
      undefined,
      undefined,
    );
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
        where: { compositeFilter: { op: "AND", filters: [] } },
        limit: 10,
      },
      undefined,
      undefined,
      undefined,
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
      "my-db",
      undefined,
      "trips/0NK4xpv3AMbbdUq9ypIc",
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

  it("supports deeply nested subcollections and emulator mode", async () => {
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
        where: { compositeFilter: { op: "AND", filters: [] } },
        limit: 10,
      },
      undefined,
      "http://127.0.0.1:8080",
      "orgs/org1/trips/trip1",
    );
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
