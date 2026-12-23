import { expect } from "chai";
import { StoredFileMetadata, toSerializedDate } from "./metadata";
import { StorageCloudFunctions } from "./cloudFunctions";

describe("toSerializedDate", () => {
  it("correctly serializes date", () => {
    const testDate = new Date("2022-01-01T00:00:00.000Z");

    expect(toSerializedDate(testDate)).to.equal("2022-01-01T00:00:00.000Z");
  });
  it("correctly serializes date with different timezone", () => {
    const testDate = new Date("2022-01-01T00:00:00.000+07:00");

    expect(toSerializedDate(testDate)).to.equal("2021-12-31T17:00:00.000Z");
  });
});

describe("StoredFileMetadata.asRulesResource", () => {
  function newMetadata(customMetadata?: { [s: string]: string }): StoredFileMetadata {
    return new StoredFileMetadata(
      { name: "file", bucket: "bucket", customMetadata },
      {} as StorageCloudFunctions,
      Buffer.from("x"),
    );
  }

  it("has null metadata when there is no custom metadata", () => {
    expect(newMetadata().asRulesResource().metadata).to.equal(null);
    expect(newMetadata({}).asRulesResource().metadata).to.equal(null);
  });

  it("has null metadata when the only custom metadata is the download token", () => {
    const metadata = newMetadata({ firebaseStorageDownloadTokens: "token" });

    expect(metadata.asRulesResource().metadata).to.equal(null);
  });

  it("keeps custom metadata", () => {
    expect(newMetadata({ a: "b" }).asRulesResource().metadata).to.deep.equal({ a: "b" });
  });
});
