import { expect } from "chai";
import * as express from "express";
import * as supertest from "supertest";
import { tmpdir } from "os";
import * as path from "path";
import { randomUUID } from "crypto";
import * as sinon from "sinon";

import { createCloudEndpoints, parseContentRange } from "./gcloud";
import { Persistence } from "../persistence";
import { UploadService } from "../upload";
import { StorageLayer } from "../files";
import { StorageCloudFunctions } from "../cloudFunctions";
import { getAdminCredentialValidator, getAdminOnlyFirebaseRulesValidator } from "../rules/utils";
import { EmulatorRegistry } from "../../registry";
import { Emulators } from "../../types";

const BUCKET = "bucket";
const OBJECT = "weather/gfs.grib";

interface ObjectMetadataBody {
  name?: string;
  size?: string;
  generation?: string;
  md5Hash?: string;
  crc32c?: string;
}

describe("parseContentRange", () => {
  it("returns undefined when the header is absent", () => {
    expect(parseContentRange(undefined)).to.equal(undefined);
  });

  it("parses a chunk with an unknown total", () => {
    expect(parseContentRange("bytes 0-262143/*")).to.deep.equal({
      hasRange: true,
      start: 0,
      end: 262143,
    });
  });

  it("parses a chunk with a known total", () => {
    expect(parseContentRange("bytes 262144-786431/786432")).to.deep.equal({
      hasRange: true,
      start: 262144,
      end: 786431,
      total: 786432,
    });
  });

  it("parses streaming wildcard end ranges", () => {
    expect(parseContentRange("bytes 0-*/*")).to.deep.equal({
      hasRange: true,
      start: 0,
    });
    expect(parseContentRange("bytes 0-*/786432")).to.deep.equal({
      hasRange: true,
      start: 0,
      total: 786432,
    });
  });

  it("parses a status check or zero-byte finalize marker", () => {
    expect(parseContentRange("bytes */786432")).to.deep.equal({
      hasRange: false,
      total: 786432,
    });
    expect(parseContentRange("bytes */*")).to.deep.equal({
      hasRange: false,
    });
    expect(parseContentRange("bytes 0--1/0")).to.deep.equal({
      hasRange: false,
      total: 0,
    });
  });

  for (const header of [
    "bytes 10-5/*",
    "bytes 0-10/10",
    "bytes 11-*/10",
    "0-10/20",
    "bytes 0-/*",
    "bytes 0--2/0",
    "bytes 1--1/0",
    "bytes 0--1/*",
    "bytes 0--1/1",
    "bytes -1-0/1",
    "bytes 0-0/9007199254740992",
    "bytes 9007199254740992-9007199254740993/*",
    "bytes 0-9007199254740992/*",
    `bytes 0-0/${"9".repeat(400)}`,
    `bytes */${"9".repeat(400)}`,
    "garbage",
  ]) {
    it(`rejects ${JSON.stringify(header)}`, () => {
      expect(parseContentRange(header)).to.equal("invalid");
    });
  }
});

describe("GCS resumable uploads", () => {
  const persistence = new Persistence(path.join(tmpdir(), randomUUID()));
  let uploadService: UploadService;
  let adminStorageLayer: StorageLayer;
  let app: express.Express;

  beforeEach(() => {
    sinon
      .stub(EmulatorRegistry, "getInfo")
      .returns({ name: Emulators.STORAGE, host: "127.0.0.1", port: 9199 });
    uploadService = new UploadService(persistence);
    adminStorageLayer = new StorageLayer(
      "demo-project",
      new Map(),
      new Map(),
      getAdminOnlyFirebaseRulesValidator(),
      getAdminCredentialValidator(),
      persistence,
      new StorageCloudFunctions("demo-project"),
    );
    app = express();
    app.use("/", createCloudEndpoints({ adminStorageLayer, uploadService }));
  });

  afterEach(() => {
    sinon.restore();
  });

  after(async () => {
    await persistence.deleteAll();
  });

  async function startUpload(name = OBJECT): Promise<string> {
    const res = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", name })
      .send({ contentType: "application/octet-stream" })
      .expect(200);
    const locationHeader = res.get("location");
    expect(locationHeader).to.be.a("string").and.not.empty;
    const location = new URL(locationHeader ?? "");
    const uploadId = location.searchParams.get("upload_id");
    expect(uploadId).to.be.a("string").and.not.empty;
    return uploadId ?? "";
  }

  it("handles Go-style multi-chunk POST uploads with X-GUploader-No-308", async () => {
    const uploadId = await startUpload();
    const chunk1 = Buffer.alloc(1024, 0x41);
    const chunk2 = Buffer.alloc(1024, 0x42);
    const chunk3 = Buffer.alloc(500, 0x43);
    const total = chunk1.length + chunk2.length + chunk3.length;

    const r1 = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ name: OBJECT, uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", `bytes 0-${chunk1.length - 1}/*`)
      .set("X-GUploader-No-308", "yes")
      .set("Content-Type", "application/octet-stream")
      .send(chunk1)
      .expect(200);
    expect(r1.get("x-http-status-code-override")).to.equal("308");
    expect(r1.get("range")).to.equal(`bytes=0-${chunk1.length - 1}`);

    const r2 = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ name: OBJECT, uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", `bytes ${chunk1.length}-${chunk1.length + chunk2.length - 1}/*`)
      .set("X-GUploader-No-308", "yes")
      .set("Content-Type", "application/octet-stream")
      .send(chunk2)
      .expect(200);
    expect(r2.get("x-http-status-code-override")).to.equal("308");
    expect(r2.get("range")).to.equal(`bytes=0-${chunk1.length + chunk2.length - 1}`);

    const r3 = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ name: OBJECT, uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", `bytes ${chunk1.length + chunk2.length}-${total - 1}/${total}`)
      .set("X-GUploader-No-308", "yes")
      .set("Content-Type", "application/octet-stream")
      .send(chunk3)
      .expect(200);
    expect(r3.get("x-http-status-code-override")).to.equal(undefined);
    const r3Body = r3.body as ObjectMetadataBody;
    expect(r3Body.name).to.equal(OBJECT);
    expect(r3Body.size).to.equal(String(total));

    const stored = await adminStorageLayer.getObject({
      bucketId: BUCKET,
      decodedObjectId: OBJECT,
    });
    expect(stored.data).to.deep.equal(Buffer.concat([chunk1, chunk2, chunk3]));
  });

  it("finalizes Go-style exact-chunk-multiple uploads with bytes */total", async () => {
    const uploadId = await startUpload();
    const chunk1 = Buffer.alloc(1024, 0x5a);

    const r1 = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ name: OBJECT, uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", `bytes 0-${chunk1.length - 1}/*`)
      .set("X-GUploader-No-308", "yes")
      .send(chunk1)
      .expect(200);
    expect(r1.get("x-http-status-code-override")).to.equal("308");

    const r2 = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ name: OBJECT, uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", `bytes */${chunk1.length}`)
      .set("X-GUploader-No-308", "yes")
      .expect(200);
    expect(r2.get("x-http-status-code-override")).to.equal(undefined);
    expect((r2.body as ObjectMetadataBody).size).to.equal(String(chunk1.length));

    const stored = await adminStorageLayer.getObject({
      bucketId: BUCKET,
      decodedObjectId: OBJECT,
    });
    expect(stored.data).to.deep.equal(chunk1);
  });

  it("handles multi-chunk PUT uploads returning 308 Resume Incomplete", async () => {
    const uploadId = await startUpload();
    const chunk1 = Buffer.alloc(512, 0x31);
    const chunk2 = Buffer.alloc(256, 0x32);
    const total = chunk1.length + chunk2.length;

    const r1 = await supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ upload_id: uploadId })
      .set("Content-Range", `bytes 0-${chunk1.length - 1}/*`)
      .set("Content-Type", "application/octet-stream")
      .send(chunk1)
      .expect(308);
    expect(r1.get("range")).to.equal(`bytes=0-${chunk1.length - 1}`);

    const r2 = await supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ upload_id: uploadId })
      .set("Content-Range", `bytes ${chunk1.length}-${total - 1}/${total}`)
      .set("Content-Type", "application/octet-stream")
      .send(chunk2)
      .expect(200);
    expect((r2.body as ObjectMetadataBody).size).to.equal(String(total));

    const stored = await adminStorageLayer.getObject({
      bucketId: BUCKET,
      decodedObjectId: OBJECT,
    });
    expect(stored.data).to.deep.equal(Buffer.concat([chunk1, chunk2]));
  });

  it("handles single-PUT streaming uploads with wildcard Content-Range", async () => {
    const uploadId = await startUpload();
    const body = Buffer.from("streaming-payload");

    const res = await supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ upload_id: uploadId })
      .set("Content-Range", "bytes 0-*/*")
      .set("Content-Type", "application/octet-stream")
      .send(body)
      .expect(200);
    expect((res.body as ObjectMetadataBody).size).to.equal(String(body.length));

    const stored = await adminStorageLayer.getObject({
      bucketId: BUCKET,
      decodedObjectId: OBJECT,
    });
    expect(stored.data).to.deep.equal(body);
  });

  it("handles zero-byte resumable uploads", async () => {
    const uploadId = await startUpload();

    const res = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", "bytes */0")
      .set("X-GUploader-No-308", "yes")
      .expect(200);
    expect((res.body as ObjectMetadataBody).size).to.equal("0");

    const stored = await adminStorageLayer.getObject({
      bucketId: BUCKET,
      decodedObjectId: OBJECT,
    });
    expect(stored.data).to.deep.equal(Buffer.alloc(0));
  });

  it("handles zero-byte chunked PUT uploads with bytes 0--1/0", async () => {
    const uploadId = await startUpload();

    const res = await supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ upload_id: uploadId })
      .set("Content-Range", "bytes 0--1/0")
      .set("Content-Length", "0")
      .expect(200);
    expect((res.body as ObjectMetadataBody).size).to.equal("0");

    const stored = await adminStorageLayer.getObject({
      bucketId: BUCKET,
      decodedObjectId: OBJECT,
    });
    expect(stored.data).to.deep.equal(Buffer.alloc(0));
  });

  it("rejects bytes 0--1/0 on non-empty bodies or sessions and other negative ranges", async () => {
    const uploadId = await startUpload();

    await supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ upload_id: uploadId })
      .set("Content-Range", "bytes 0--1/0")
      .send(Buffer.from("x"))
      .expect(400);

    for (const header of ["bytes 0--2/0", "bytes 1--1/0", "bytes 0--1/1", "bytes 0--1/*"]) {
      await supertest(app)
        .put(`/upload/storage/v1/b/${BUCKET}/o`)
        .query({ upload_id: uploadId })
        .set("Content-Range", header)
        .set("Content-Length", "0")
        .expect(400);
    }

    await supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ upload_id: uploadId })
      .set("Content-Range", "bytes 0-0/*")
      .send(Buffer.from("a"))
      .expect(308);

    await supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ upload_id: uploadId })
      .set("Content-Range", "bytes 0--1/0")
      .set("Content-Length", "0")
      .expect(400);
  });

  it("skips already-received bytes when a chunk is resent", async () => {
    const uploadId = await startUpload();
    const chunk1 = Buffer.from("hello ");
    const chunk2 = Buffer.from("world");
    const total = chunk1.length + chunk2.length;

    await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", `bytes 0-${chunk1.length - 1}/*`)
      .set("X-GUploader-No-308", "yes")
      .send(chunk1)
      .expect(200);

    // Resend overlapping bytes [3..10]
    const overlap = Buffer.concat([chunk1.subarray(3), chunk2]);
    const res = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", `bytes 3-${total - 1}/${total}`)
      .set("X-GUploader-No-308", "yes")
      .send(overlap)
      .expect(200);
    expect((res.body as ObjectMetadataBody).size).to.equal(String(total));

    const stored = await adminStorageLayer.getObject({
      bucketId: BUCKET,
      decodedObjectId: OBJECT,
    });
    expect(stored.data.toString()).to.equal("hello world");
  });

  it("answers status checks before and after upload completion", async () => {
    const uploadId = await startUpload();
    const chunk1 = Buffer.from("abc");
    const chunk2 = Buffer.from("def");
    const total = chunk1.length + chunk2.length;

    await supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ upload_id: uploadId })
      .set("Content-Range", `bytes 0-${chunk1.length - 1}/*`)
      .send(chunk1)
      .expect(308);

    const statusDuring = await supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ upload_id: uploadId })
      .set("Content-Range", "bytes */*")
      .expect(308);
    expect(statusDuring.get("range")).to.equal("bytes=0-2");

    await supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ upload_id: uploadId })
      .set("Content-Range", `bytes ${chunk1.length}-${total - 1}/${total}`)
      .send(chunk2)
      .expect(200);

    const statusAfter = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", "bytes */*")
      .expect(200);
    expect((statusAfter.body as ObjectMetadataBody).size).to.equal(String(total));
  });

  it("returns the original upload's metadata when retrying after an overwrite", async () => {
    let now = 1_700_000_000_000;
    sinon.stub(Date, "now").callsFake(() => now);

    const uploadA = await startUpload();
    const chunkA1 = Buffer.from("hello ");
    const chunkA2 = Buffer.from("world");
    const totalA = chunkA1.length + chunkA2.length;

    await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadA })
      .set("Content-Range", `bytes 0-${chunkA1.length - 1}/*`)
      .set("X-GUploader-No-308", "yes")
      .send(chunkA1)
      .expect(200);

    const resA = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadA })
      .set("Content-Range", `bytes ${chunkA1.length}-${totalA - 1}/${totalA}`)
      .set("X-GUploader-No-308", "yes")
      .send(chunkA2)
      .expect(200);
    const bodyA = resA.body as ObjectMetadataBody;

    now += 1_000;
    const uploadB = await startUpload();
    const payloadB = Buffer.from("replacement payload");
    const resB = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadB })
      .set("Content-Range", `bytes 0-${payloadB.length - 1}/${payloadB.length}`)
      .set("X-GUploader-No-308", "yes")
      .send(payloadB)
      .expect(200);
    const bodyB = resB.body as ObjectMetadataBody;

    expect(bodyB.generation).to.not.equal(bodyA.generation);
    expect(bodyB.size).to.not.equal(bodyA.size);
    expect(bodyB.md5Hash).to.not.equal(bodyA.md5Hash);
    expect(bodyB.crc32c).to.not.equal(bodyA.crc32c);

    const getObjectSpy = sinon.spy(adminStorageLayer, "getObject");

    const retryA = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadA })
      .set("Content-Range", `bytes ${chunkA1.length}-${totalA - 1}/${totalA}`)
      .set("X-GUploader-No-308", "yes")
      .send(chunkA2)
      .expect(200);
    expect(retryA.body).to.deep.equal(bodyA);
    expect(getObjectSpy.called).to.equal(false);

    const statusA = await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadA })
      .set("Content-Range", "bytes */*")
      .expect(200);
    expect(statusA.body).to.deep.equal(bodyA);
    expect(getObjectSpy.called).to.equal(false);

    const stored = await adminStorageLayer.getObject({
      bucketId: BUCKET,
      decodedObjectId: OBJECT,
    });
    expect(stored.data).to.deep.equal(payloadB);
  });

  it("rejects gaps, length mismatches, malformed headers, and unknown upload IDs", async () => {
    const uploadId = await startUpload();

    await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", "bytes 10-19/*")
      .send(Buffer.alloc(10))
      .expect(400);

    await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", "bytes 0-9/*")
      .send(Buffer.alloc(5))
      .expect(400);

    await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: uploadId })
      .set("Content-Range", "invalid-header")
      .send(Buffer.alloc(5))
      .expect(400);

    await supertest(app)
      .post(`/upload/storage/v1/b/${BUCKET}/o`)
      .query({ uploadType: "resumable", upload_id: "nonexistent-id" })
      .send(Buffer.alloc(5))
      .expect(404);
  });
});
