import { expect } from "chai";

import * as util from "./util";

describe("Database name parsing", () => {
  it("should parse a database other than (default) correctly", () => {
    const name = "projects/myproject/databases/named-db";
    expect(util.parseDatabaseName(name)).to.eql({
      projectId: "myproject",
      databaseId: "named-db",
    });
  });

  it("should parse the (default) database name correctly", () => {
    const name = "projects/myproject/databases/(default)";
    expect(util.parseDatabaseName(name)).to.eql({
      projectId: "myproject",
      databaseId: "(default)",
    });
  });

  it("should work even if the name has a trailing slash", () => {
    const name = "projects/myproject/databases/with-trailing-slash/";
    expect(util.parseDatabaseName(name)).to.eql({
      projectId: "myproject",
      databaseId: "with-trailing-slash",
    });
  });
});

describe("IndexNameParsing", () => {
  it("should parse an index name correctly", () => {
    const name =
      "/projects/myproject/databases/(default)/collectionGroups/collection/indexes/abc123/";
    expect(util.parseIndexName(name)).to.eql({
      projectId: "myproject",
      databaseId: "(default)",
      collectionGroupId: "collection",
      indexId: "abc123",
    });
  });

  it("should parse a field name correctly", () => {
    const name =
      "/projects/myproject/databases/(default)/collectionGroups/collection/fields/abc123/";
    expect(util.parseFieldName(name)).to.eql({
      projectId: "myproject",
      databaseId: "(default)",
      collectionGroupId: "collection",
      fieldPath: "abc123",
    });
  });

  it("should parse an index name from a named database correctly", () => {
    const name =
      "/projects/myproject/databases/named-db/collectionGroups/collection/indexes/abc123/";
    expect(util.parseIndexName(name)).to.eql({
      projectId: "myproject",
      databaseId: "named-db",
      collectionGroupId: "collection",
      indexId: "abc123",
    });
  });

  it("should parse a field name from a named database correctly", () => {
    const name =
      "/projects/myproject/databases/named-db/collectionGroups/collection/fields/abc123/";
    expect(util.parseFieldName(name)).to.eql({
      projectId: "myproject",
      databaseId: "named-db",
      collectionGroupId: "collection",
      fieldPath: "abc123",
    });
  });
});

describe("encodeResourcePath", () => {
  it("should leave a plain path unchanged", () => {
    const path = "projects/p/databases/(default)/documents/users/alice";
    expect(util.encodeResourcePath(path)).to.equal(path);
  });

  it("should encode reserved characters in each segment but keep the slashes", () => {
    expect(
      util.encodeResourcePath("projects/p/databases/(default)/documents/users/test+test"),
    ).to.equal("projects/p/databases/(default)/documents/users/test%2Btest");
    expect(util.encodeResourcePath("users/a b/items/50%?#")).to.equal(
      "users/a%20b/items/50%25%3F%23",
    );
  });
});

describe("Get current minute", () => {
  it("should be a string in ISO 8601 format with no second or millisecond component", () => {
    const currentMinuteString = util.getCurrentMinuteAsIsoString();
    expect(currentMinuteString.endsWith("Z")).to.eql(true);
    const asDate = new Date(Date.parse(currentMinuteString));
    expect(asDate.getSeconds()).to.eql(0);
    expect(asDate.getMilliseconds()).to.eql(0);
  });
});
