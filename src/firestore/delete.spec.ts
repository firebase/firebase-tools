import { expect } from "chai";
import * as nock from "nock";

import { FirestoreDelete } from "./delete";

const URL_PREFIX = "https://firestore.googleapis.com";

describe("FirestoreDelete", () => {
  afterEach(() => {
    nock.cleanAll();
  });

  // Document IDs can contain "+", which the server reads as a space if it isn't encoded (#5228).
  it("should encode the parent document path in the runQuery URL", async () => {
    nock(URL_PREFIX)
      .post("/v1/projects/my-project/databases/(default)/documents/users/test%2Btest:runQuery")
      .reply(200, [{ document: { name: "irrelevant" } }]);

    const deleteOp = new FirestoreDelete("my-project", "/users/test+test/locationHistory", {
      recursive: true,
      databaseId: "(default)",
      urlPrefix: URL_PREFIX,
    });

    expect(await deleteOp.checkHasChildren()).to.be.true;
    expect(nock.isDone()).to.be.true;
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
