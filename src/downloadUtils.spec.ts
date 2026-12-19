import { expect } from "chai";
import * as crypto from "crypto";
import { readFileSync, writeFileSync } from "fs-extra";
import * as path from "path";
import * as tmp from "tmp";
import { gunzipSync, gzipSync } from "zlib";

import { downloadToTmp, validateChecksum } from "./downloadUtils";
import { FirebaseError } from "./error";
import nock from "./test/helpers/nock";

describe("downloadToTmp", () => {
  afterEach(() => {
    nock.cleanAll();
  });

  it("should download a file", async () => {
    const content = "hello world";
    const gzipContent = gzipSync(content);

    nock("https://example.com").get("/foo.gzip").reply(200, gzipContent);

    const fName = await downloadToTmp("https://example.com/foo.gzip");
    const fileContent = readFileSync(fName);
    const gunzipFileContent = gunzipSync(fileContent).toString("utf-8");

    expect(gunzipFileContent).to.equal(content);
    expect(nock.isDone()).to.be.true;
  });

  it("should throw an error on non-200 code", async () => {
    nock("https://example.com").get("/foo.gzip").reply(404, "Not Found");

    await expect(downloadToTmp("https://example.com/foo.gzip")).to.eventually.be.rejectedWith(
      FirebaseError,
      /Not Found/,
    );

    expect(nock.isDone()).to.be.true;
  });
});

describe("validateChecksum", () => {
  let tmpFile: tmp.FileResult;
  const content = "test emulator payload";
  const expectedSha256 = crypto.createHash("sha256").update(content).digest("hex");
  const expectedMd5 = crypto.createHash("md5").update(content).digest("hex");

  beforeEach(() => {
    tmpFile = tmp.fileSync();
    writeFileSync(tmpFile.name, content);
  });

  afterEach(() => {
    tmpFile.removeCallback();
  });

  it("should resolve when the MD5 checksum matches (default algorithm)", async () => {
    await expect(validateChecksum(tmpFile.name, expectedMd5)).to.eventually.be.fulfilled;
  });

  it("should resolve when the SHA-256 checksum matches (explicit sha256)", async () => {
    await expect(validateChecksum(tmpFile.name, expectedSha256, "sha256")).to.eventually.be
      .fulfilled;
  });

  it("should reject with FirebaseError when the SHA-256 checksum mismatches", async () => {
    const wrongChecksum = "0".repeat(64);
    try {
      await validateChecksum(tmpFile.name, wrongChecksum, "sha256");
      expect.fail("Expected validateChecksum to reject");
    } catch (err: unknown) {
      expect(err).to.be.instanceOf(FirebaseError);
      const fbErr = err as FirebaseError;
      expect(fbErr.exit).to.equal(1);
      expect(fbErr.message).to.equal(
        `download failed, expected sha256 checksum ${wrongChecksum} but got ${expectedSha256}`,
      );
    }
  });

  it("should reject with FirebaseError when the MD5 checksum mismatches", async () => {
    await expect(
      validateChecksum(tmpFile.name, "0".repeat(32), "md5"),
    ).to.eventually.be.rejectedWith(FirebaseError, /expected md5 checksum/);
  });

  it("should reject when the file cannot be read", async () => {
    const missingPath = path.join(path.dirname(tmpFile.name), "does-not-exist-checksum-test");
    await expect(validateChecksum(missingPath, expectedSha256, "sha256")).to.eventually.be.rejected;
  });
});
