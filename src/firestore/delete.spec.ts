import { expect } from "chai";
import * as nock from "nock";

import { FirestoreDelete } from "./delete";

const URL_PREFIX = "https://firestore.googleapis.com";

describe("FirestoreDelete", () => {
  afterEach(() => {
    nock.cleanAll();
  });

  // Document IDs can contain "+", which the server reads as a space if it isn't encoded (#5228).
  it("should encode only the URL when recursively deleting a collection", async () => {
    const root = "projects/my-project/databases/(default)/documents";
    const collection = `${root}/users/test+test/locationHistory`;
    const docName = `${collection}/doc+1`;
    const queryBodies: any[] = [];
    let commitBody: any;

    // The first page returns a document. The second is empty, which ends the delete.
    nock(URL_PREFIX)
      .post(`/v1/${root}/users/test%2Btest:runQuery`)
      .reply(200, (_uri, body) => {
        queryBodies.push(body);
        return [{ document: { name: docName } }];
      })
      .post(`/v1/${root}/users/test%2Btest:runQuery`)
      .reply(200, (_uri, body) => {
        queryBodies.push(body);
        return [];
      })
      .post(`/v1/${root}:commit`)
      .reply(200, (_uri, body) => {
        commitBody = body;
        return { writeResults: [{}] };
      });

    const deleteOp = new FirestoreDelete("my-project", "/users/test+test/locationHistory", {
      recursive: true,
      databaseId: "(default)",
      urlPrefix: URL_PREFIX,
    });

    await deleteOp.execute();
    expect(nock.isDone()).to.be.true;

    // Resource names in the JSON bodies must stay unencoded.
    expect(queryBodies).to.have.length(2);
    const [lower, upper] = queryBodies[0].structuredQuery.where.compositeFilter.filters;
    expect(lower.fieldFilter.value.referenceValue).to.match(/^[^%]*$/);
    expect(lower.fieldFilter.value.referenceValue.startsWith(`${collection}/`)).to.be.true;
    expect(upper.fieldFilter.value.referenceValue.startsWith(`${collection}\0/`)).to.be.true;
    expect(queryBodies[1].structuredQuery.startAt.values).to.deep.equal([
      { referenceValue: docName },
    ]);
    expect(commitBody).to.deep.equal({ writes: [{ delete: docName }] });
  });

  it("should encode the document name when deleting a single document", async () => {
    // execute() queries for children before the delete, and again for descendants after it.
    nock(URL_PREFIX)
      .post("/v1/projects/my-project/databases/(default)/documents/users/test%2Btest:runQuery")
      .times(2)
      .reply(200, [])
      .delete("/v1/projects/my-project/databases/(default)/documents/users/test%2Btest")
      .reply(200, {});

    const deleteOp = new FirestoreDelete("my-project", "users/test+test", {
      databaseId: "(default)",
      urlPrefix: URL_PREFIX,
    });

    await deleteOp.execute();
    expect(nock.isDone()).to.be.true;
  });
});
