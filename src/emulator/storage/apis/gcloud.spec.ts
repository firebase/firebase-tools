import { expect } from "chai";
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
import { ForbiddenError } from "../errors";
import { StorageLayer } from "../files";
import { StorageEmulator } from "../index";
import { Persistence } from "../persistence";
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

    const emulator = {
      adminStorageLayer,
      uploadService,
    } as unknown as StorageEmulator;
    app = express();
    app.use("/", createCloudEndpoints(emulator));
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
  });
});
