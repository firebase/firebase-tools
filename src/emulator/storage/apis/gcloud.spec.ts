import { expect } from "chai";
import * as express from "express";
import * as supertest from "supertest";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import * as sinon from "sinon";

import { createCloudEndpoints, parseContentRange } from "./gcloud";
import { StorageEmulator } from "../index";
import { Persistence } from "../persistence";
import { UploadService } from "../upload";
import { StorageLayer } from "../files";
import { StorageCloudFunctions } from "../cloudFunctions";
import { getAdminCredentialValidator, getAdminOnlyFirebaseRulesValidator } from "../rules/utils";
import { EmulatorRegistry } from "../../registry";
import { Emulators } from "../../types";

const BUCKET = "bucket";
const OBJECT = "large.bin";

describe("parseContentRange", () => {
  it("returns undefined when the header is absent", () => {
    expect(parseContentRange(undefined)).to.equal(undefined);
  });

  it("parses a chunk with an unknown total", () => {
    expect(parseContentRange("bytes 0-262143/*")).to.deep.equal({ start: 0, end: 262143 });
  });

  it("parses a chunk with a known total", () => {
    expect(parseContentRange("bytes 262144-786431/786432")).to.deep.equal({
      start: 262144,
      end: 786431,
      total: 786432,
    });
  });

  it("parses a status check", () => {
    expect(parseContentRange("bytes */786432")).to.deep.equal({ total: 786432 });
    expect(parseContentRange("bytes */*")).to.deep.equal({});
  });

  for (const header of ["bytes 10-5/*", "bytes 0-10/10", "0-10/20", "bytes 0-/*", "garbage"]) {
    it(`rejects ${JSON.stringify(header)}`, () => {
      expect(parseContentRange(header)).to.equal("invalid");
    });
  }
});

describe("GCS resumable upload PUT", () => {
  const persistence = new Persistence(`${tmpdir()}/${randomUUID()}`);
  let uploadService: UploadService;
  let app: express.Express;

  beforeEach(() => {
    // Object and bucket metadata build self links from the registered address.
    sinon
      .stub(EmulatorRegistry, "getInfo")
      .returns({ name: Emulators.STORAGE, host: "127.0.0.1", port: 9199 });
    uploadService = new UploadService(persistence);
    const adminStorageLayer = new StorageLayer(
      "demo-project",
      new Map(),
      new Map(),
      getAdminOnlyFirebaseRulesValidator(),
      getAdminCredentialValidator(),
      persistence,
      new StorageCloudFunctions("demo-project"),
    );
    const emulator = { adminStorageLayer, uploadService } as unknown as StorageEmulator;
    app = express();
    app.use(createCloudEndpoints(emulator));
  });

  afterEach(() => {
    sinon.restore();
  });

  after(async () => {
    await persistence.deleteAll();
  });

  function startUpload(): string {
    return uploadService.startResumableUpload({
      bucketId: BUCKET,
      objectId: OBJECT,
      metadata: {},
    }).id;
  }

  function put(uploadId: string, contentRange: string | undefined, body: Buffer): supertest.Test {
    return supertest(app)
      .put(`/upload/storage/v1/b/${BUCKET}/o?uploadType=resumable&upload_id=${uploadId}`)
      .set("Content-Type", "application/octet-stream")
      .set(contentRange ? { "Content-Range": contentRange } : {})
      .send(body);
  }

  async function download(): Promise<Buffer> {
    const res = await supertest(app)
      .get(`/storage/v1/b/${BUCKET}/o/${OBJECT}?alt=media`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on("data", (c: Buffer) => chunks.push(c));
        r.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    return res.body as Buffer;
  }

  const chunk = (fill: number): Buffer => Buffer.alloc(4, fill);

  it("finalizes a single PUT without Content-Range", async () => {
    const id = startUpload();
    await put(id, undefined, chunk(0x61)).expect(200);
    expect(await download()).to.deep.equal(chunk(0x61));
  });

  it("returns 308 for chunks with an unknown total and finalizes on the last one", async () => {
    const id = startUpload();

    const first = await put(id, "bytes 0-3/*", chunk(0x61)).expect(308);
    expect(first.get("Range")).to.equal("bytes=0-3");
    const second = await put(id, "bytes 4-7/*", chunk(0x62)).expect(308);
    expect(second.get("Range")).to.equal("bytes=0-7");
    const last = await put(id, "bytes 8-11/12", chunk(0x63)).expect(200);
    expect((last.body as { size: string }).size).to.equal("12");

    expect(await download()).to.deep.equal(Buffer.concat([chunk(0x61), chunk(0x62), chunk(0x63)]));
  });

  it("returns 308 for non-final chunks when the total is known", async () => {
    const id = startUpload();
    await put(id, "bytes 0-3/8", chunk(0x61)).expect(308);
    await put(id, "bytes 4-7/8", chunk(0x62)).expect(200);
    expect(await download()).to.deep.equal(Buffer.concat([chunk(0x61), chunk(0x62)]));
  });

  it("finalizes on an empty 'bytes */total' end marker", async () => {
    const id = startUpload();
    await put(id, "bytes 0-3/*", chunk(0x61)).expect(308);
    await put(id, "bytes */4", Buffer.alloc(0)).expect(200);
    expect(await download()).to.deep.equal(chunk(0x61));
  });

  it("reports progress on a status check without a Range for an empty upload", async () => {
    const id = startUpload();
    const empty = await put(id, "bytes */*", Buffer.alloc(0)).expect(308);
    expect(empty.get("Range")).to.equal(undefined);

    await put(id, "bytes 0-3/*", chunk(0x61)).expect(308);
    const status = await put(id, "bytes */*", Buffer.alloc(0)).expect(308);
    expect(status.get("Range")).to.equal("bytes=0-3");
  });

  it("ignores bytes it already has when a chunk is resent", async () => {
    const id = startUpload();
    await put(id, "bytes 0-3/*", chunk(0x61)).expect(308);
    const resent = await put(id, "bytes 0-3/*", chunk(0x61)).expect(308);
    expect(resent.get("Range")).to.equal("bytes=0-3");
    await put(id, "bytes 4-7/8", chunk(0x62)).expect(200);
    expect(await download()).to.deep.equal(Buffer.concat([chunk(0x61), chunk(0x62)]));
  });

  it("returns the object metadata for a status check after completion", async () => {
    const id = startUpload();
    await put(id, "bytes 0-3/4", chunk(0x61)).expect(200);
    const res = await put(id, "bytes */4", Buffer.alloc(0)).expect(200);
    const metadata = res.body as { name: string; size: string };
    expect(metadata.name).to.equal(OBJECT);
    expect(metadata.size).to.equal("4");
  });

  it("rejects a chunk that leaves a gap", async () => {
    const id = startUpload();
    await put(id, "bytes 4-7/*", chunk(0x61)).expect(400);
  });

  it("rejects a chunk whose length does not match its range", async () => {
    const id = startUpload();
    await put(id, "bytes 0-7/*", chunk(0x61)).expect(400);
  });

  it("rejects a malformed Content-Range", async () => {
    const id = startUpload();
    await put(id, "bytes nope", chunk(0x61)).expect(400);
  });

  it("returns 404 for an unknown upload", async () => {
    await put("missing", "bytes 0-3/*", chunk(0x61)).expect(404);
  });
});
