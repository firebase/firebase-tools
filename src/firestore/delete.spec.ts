import { expect } from "chai";
import { FirestoreDelete } from "./delete";
import nock from "../test/helpers/nock";

describe("FirestoreDelete", () => {
  const urlPrefix = "https://example.com";
  const databaseId = "(default)";
  const path = "/v1/projects/test/databases/(default)/documents/users/alice";

  function deleteUser(recursive = true): Promise<unknown> {
    return new FirestoreDelete("test", "users/alice", {
      databaseId,
      urlPrefix,
      recursive,
      shallow: !recursive,
    }).execute();
  }

  afterEach(() => {
    nock.cleanAll();
  });

  it("retries a transient document deletion failure before deleting descendants", async () => {
    nock(urlPrefix).delete(path).reply(503, {});
    nock(urlPrefix).delete(path).reply(200, {});
    nock(urlPrefix)
      .post(path + ":runQuery")
      .reply(200, []);

    await deleteUser();
    expect(nock.isDone()).to.be.true;
  }).timeout(5000);

  it("stops a recursive delete if the document cannot be deleted", async () => {
    const deleteScope = nock(urlPrefix).delete(path).reply(403, {});
    const runQueryScope = nock(urlPrefix)
      .post(path + ":runQuery")
      .reply(200, []);

    await expect(deleteUser()).to.be.rejectedWith("Unable to delete users/alice");
    expect(deleteScope.isDone()).to.be.true;
    expect(runQueryScope.isDone()).to.be.false;
  });

  it("still looks for descendants of a missing document", async () => {
    nock(urlPrefix).delete(path).reply(404, {});
    nock(urlPrefix)
      .post(path + ":runQuery")
      .reply(200, []);

    await deleteUser();
    expect(nock.isDone()).to.be.true;
  });

  it("reports a missing document on a shallow delete", async () => {
    nock(urlPrefix).delete(path).reply(404, {});

    await expect(deleteUser(false)).to.be.rejectedWith("Unable to delete users/alice");
    expect(nock.isDone()).to.be.true;
  });
});
