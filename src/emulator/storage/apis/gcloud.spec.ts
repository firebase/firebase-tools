import { expect } from "chai";
import { createHash } from "crypto";
import * as express from "express";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as supertest from "supertest";
import { gzipSync } from "zlib";

import { FakeEmulator } from "../../testing/fakeEmulator";
import { EmulatorRegistry } from "../../registry";
import { Emulators } from "../../types";
import { StorageCloudFunctions } from "../cloudFunctions";
import { crc32c, crc32cToString } from "../crc";
import { ForbiddenError } from "../errors";
import { StorageLayer } from "../files";
import { StorageEmulator } from "../index";
import { Persistence } from "../persistence";
import { createApp } from "../server";
import { UploadService } from "../upload";
import { createCloudEndpoints } from "./gcloud";

describe("Google Cloud Storage API", () => {
  let persistenceDir: string;
  let persistence: Persistence;
  let uploadService: UploadService;
  let adminStorageLayer: StorageLayer;
  let app: express.Express;

  before(async () => {
    const emu = await FakeEmulator.create(Emulators.STORAGE);
    await EmulatorRegistry.start(emu);
  });

  after(async () => {
    await EmulatorRegistry.stop(Emulators.STORAGE);
  });

  beforeEach(() => {
    persistenceDir = mkdtempSync(path.join(tmpdir(), "storage-gcloud-spec-"));
    persistence = new Persistence(persistenceDir);
    uploadService = new UploadService(persistence);
    adminStorageLayer = new StorageLayer(
      "project",
      new Map(),
      new Map(),
      { validate: () => Promise.resolve(true) },
      { validate: () => true },
      persistence,
      new StorageCloudFunctions("project"),
    );

    app = express();
    app.use("/", createCloudEndpoints({ adminStorageLayer, uploadService }));
  });

  afterEach(() => {
    sinon.restore();
    rmSync(persistenceDir, { recursive: true, force: true });
  });

  describe("PUT /:bucketId/:objectId(**)", () => {
    it("should upload an object via its publicUrl path and allow reading it back", async () => {
      const payload = Buffer.from("hello publicUrl put");
      const putRes = await supertest(app)
        .put("/test-bucket/hello.txt")
        .set("Content-Type", "text/plain")
        .send(payload)
        .expect(200);

      expect(putRes.text).to.equal("");
      expect(putRes.header["etag"]).to.be.a("string");
      expect(putRes.header["x-goog-generation"]).to.be.a("string");
      expect(putRes.header["x-goog-metageneration"]).to.equal("1");
      expect(putRes.header["x-goog-hash"]).to.include("crc32c=").and.include("md5=");

      const getRes = await supertest(app).get("/test-bucket/hello.txt").expect(200);
      expect(getRes.text).to.equal("hello publicUrl put");
      expect(getRes.header["content-type"]).to.equal("text/plain");
    });

    it("should handle URL-encoded nested object paths returned by file.publicUrl()", async () => {
      const objectName = "nested/dir/my file.txt";
      const encodedPath = `/test-bucket/${encodeURIComponent(objectName)}`;
      const payload = Buffer.from("nested content");

      await supertest(app)
        .put(encodedPath)
        .set("Content-Type", "text/plain")
        .send(payload)
        .expect(200);

      const getRes = await supertest(app).get(encodedPath).expect(200);
      expect(getRes.text).to.equal("nested content");

      const metaRes = await supertest(app)
        .get(`/storage/v1/b/test-bucket/o/${encodeURIComponent(objectName)}`)
        .expect(200);
      expect(metaRes.body.name).to.equal(objectName);
    });

    it("should handle unencoded nested object paths", async () => {
      await supertest(app)
        .put("/test-bucket/a/b/c.txt")
        .set("Content-Type", "text/plain")
        .send(Buffer.from("slash content"))
        .expect(200);

      const getRes = await supertest(app).get("/test-bucket/a/b/c.txt").expect(200);
      expect(getRes.text).to.equal("slash content");
    });

    it("should store standard and x-goog-meta-* metadata headers", async () => {
      await supertest(app)
        .put("/test-bucket/meta.txt")
        .set("Content-Type", "text/plain")
        .set("Cache-Control", "public, max-age=60")
        .set("Content-Disposition", "inline")
        .set("Content-Language", "en-US")
        .set("x-goog-meta-color", "blue")
        .set("x-goog-meta-source", "public-url")
        .send(Buffer.from("with metadata"))
        .expect(200);

      const metaRes = await supertest(app).get("/storage/v1/b/test-bucket/o/meta.txt").expect(200);
      expect(metaRes.body.contentType).to.equal("text/plain");
      expect(metaRes.body.cacheControl).to.equal("public, max-age=60");
      expect(metaRes.body.contentDisposition).to.equal("inline");
      expect(metaRes.body.contentLanguage).to.equal("en-US");
      expect(metaRes.body.metadata).to.deep.equal({
        color: "blue",
        source: "public-url",
      });
    });

    it("should preserve gzip-compressed bytes when Content-Encoding is gzip", async () => {
      const original = Buffer.from("compressed payload");
      const gzipped = gzipSync(original);

      await supertest(app)
        .put("/test-bucket/data.txt.gz")
        .set("Content-Type", "text/plain")
        .set("Content-Encoding", "gzip")
        .send(gzipped)
        .expect(200);

      const getRes = await supertest(app).get("/test-bucket/data.txt.gz").expect(200);
      expect(getRes.text).to.equal("compressed payload");
    });

    it("should handle empty body PUT uploads", async () => {
      await supertest(app)
        .put("/test-bucket/empty-buf.txt")
        .set("Content-Type", "text/plain")
        .send(Buffer.alloc(0))
        .expect(200);

      const metaRes = await supertest(app)
        .get("/storage/v1/b/test-bucket/o/empty-buf.txt")
        .expect(200);
      expect(metaRes.body.size).to.equal("0");

      await supertest(app).put("/test-bucket/empty-nobody.txt").expect(200);

      const noBodyMetaRes = await supertest(app)
        .get("/storage/v1/b/test-bucket/o/empty-nobody.txt")
        .expect(200);
      expect(noBodyMetaRes.body.size).to.equal("0");
    });

    it("should overwrite an existing object on subsequent PUT", async () => {
      await supertest(app)
        .put("/test-bucket/overwrite.txt")
        .set("Content-Type", "text/plain")
        .send(Buffer.from("first"))
        .expect(200);

      await supertest(app)
        .put("/test-bucket/overwrite.txt")
        .set("Content-Type", "application/json")
        .send('{"ok":true}')
        .expect(200);

      const getRes = await supertest(app).get("/test-bucket/overwrite.txt").expect(200);
      expect(getRes.text).to.equal('{"ok":true}');
      expect(getRes.header["content-type"]).to.equal("application/json");
    });

    it("should create the bucket so it appears in bucket listings", async () => {
      await supertest(app).put("/auto-bucket/file.txt").send(Buffer.from("data")).expect(200);

      const listRes = await supertest(app).get("/b").expect(200);
      expect(listRes.body.items.map((b: { id: string }) => b.id)).to.include("auto-bucket");
    });

    it("should return 400 when objectId is empty", async () => {
      await supertest(app).put("/test-bucket/").send(Buffer.from("data")).expect(400);
    });

    it("should return 403 when uploadObject throws ForbiddenError", async () => {
      sinon.stub(adminStorageLayer, "uploadObject").rejects(new ForbiddenError());

      await supertest(app).put("/test-bucket/forbidden.txt").send(Buffer.from("data")).expect(403);
    });

    it("should not shadow the JSON API resumable PUT /upload/storage/v1/b/:bucketId/o route", async () => {
      await supertest(app)
        .put("/upload/storage/v1/b/test-bucket/o")
        .send(Buffer.from("chunk"))
        .expect(400);
    });

    it("should preserve 501 for unsupported JSON API PUT paths without writing unrelated objects", async () => {
      await supertest(app)
        .put("/photos/avatar.jpg")
        .set("Content-Type", "image/jpeg")
        .send(Buffer.from("original-avatar"))
        .expect(200);

      const unsupportedPaths = [
        "/storage/v1/b/photos/o/avatar.jpg",
        "/storage/v1/b/photos",
        "/b/photos/o/avatar.jpg",
        "/upload/storage/v1/b/photos/o/avatar.jpg",
        "/download/storage/v1/b/photos/o/avatar.jpg",
      ];
      for (const reqPath of unsupportedPaths) {
        await supertest(app)
          .put(reqPath)
          .set("Content-Type", "application/json")
          .send('{"contentType":"text/plain"}')
          .expect(501);
      }

      const bucketsRes = await supertest(app).get("/b").expect(200);
      const bucketIds = bucketsRes.body.items.map((b: { id: string }) => b.id);
      expect(bucketIds).to.deep.equal(["photos"]);

      const storageObjects = await adminStorageLayer.listObjects({
        bucketId: "storage",
        prefix: "",
        delimiter: "",
      });
      expect(storageObjects.items ?? []).to.deep.equal([]);

      const avatarRes = await supertest(app).get("/photos/avatar.jpg").expect(200);
      expect(avatarRes.body).to.deep.equal(Buffer.from("original-avatar"));
    });

    it("should still allow uploads to buckets named storage for non-JSON-API paths", async () => {
      await supertest(app)
        .put("/storage/hello.txt")
        .set("Content-Type", "text/plain")
        .send(Buffer.from("ordinary object"))
        .expect(200);

      const getRes = await supertest(app).get("/storage/hello.txt").expect(200);
      expect(getRes.text).to.equal("ordinary object");

      const encodedPath = `/storage/${encodeURIComponent("v1/b/photos")}`;
      await supertest(app)
        .put(encodedPath)
        .set("Content-Type", "text/plain")
        .send(Buffer.from("encoded object"))
        .expect(200);

      const encodedGetRes = await supertest(app).get(encodedPath).expect(200);
      expect(encodedGetRes.text).to.equal("encoded object");
    });

    for (const contentType of [
      "application/x-www-form-urlencoded",
      "multipart/related; boundary=test-boundary",
    ]) {
      it(`should preserve gzip-compressed bytes for ${contentType} through the full server`, async () => {
        const fullApp = await createApp("project", {
          storageLayer: adminStorageLayer,
          adminStorageLayer,
          uploadService,
        } as unknown as StorageEmulator);
        const original = Buffer.from("compressed payload repeated compressed payload");
        const gzipped = gzipSync(original);
        expect(gzipped.byteLength).to.not.equal(original.byteLength);
        const expectedMd5 = createHash("md5").update(gzipped).digest("base64");
        const expectedCrc32c = crc32cToString(`${crc32c(gzipped)}`);
        const binaryParser = (
          res: supertest.Response,
          callback: (err: Error | null, body: Buffer) => void,
        ): void => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => callback(null, Buffer.concat(chunks)));
        };

        // Use write() instead of send() so superagent transmits raw gzipped bytes
        // without form-encoding Buffer indices for application/x-www-form-urlencoded.
        const putReq = supertest(fullApp)
          .put("/test-bucket/data.gz")
          .set("Content-Type", contentType)
          .set("Content-Encoding", "gzip")
          .set("Content-Length", String(gzipped.byteLength));
        void putReq.write(gzipped);
        const putRes = await putReq.expect(200);

        expect(putRes.header["x-goog-hash"]).to.equal(
          `crc32c=${expectedCrc32c},md5=${expectedMd5}`,
        );

        const metaRes = await supertest(fullApp)
          .get("/storage/v1/b/test-bucket/o/data.gz")
          .expect(200);
        expect(metaRes.body.size).to.equal(String(gzipped.byteLength));
        expect(metaRes.body.md5Hash).to.equal(expectedMd5);
        expect(metaRes.body.crc32c).to.equal(expectedCrc32c);
        expect(metaRes.body.contentEncoding).to.equal("gzip");

        const stored = await adminStorageLayer.getObject({
          bucketId: "test-bucket",
          decodedObjectId: "data.gz",
        });
        expect(stored.data).to.deep.equal(gzipped);

        const getGzipRes = await supertest(fullApp)
          .get("/test-bucket/data.gz")
          .set("Accept-Encoding", "gzip")
          .buffer(true)
          .parse(binaryParser)
          .expect(200);
        expect(getGzipRes.header["content-encoding"]).to.equal("gzip");
        expect(getGzipRes.body).to.deep.equal(original);

        const getIdentityRes = await supertest(fullApp)
          .get("/test-bucket/data.gz")
          .set("Accept-Encoding", "identity")
          .buffer(true)
          .parse(binaryParser)
          .expect(200);
        expect(getIdentityRes.header["content-encoding"]).to.be.undefined;
        expect(getIdentityRes.body).to.deep.equal(original);
      });
    }
  });
});
