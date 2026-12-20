import * as express from "express";
import * as supertest from "supertest";
import { tmpdir } from "os";

import { createFirebaseEndpoints } from "./firebase";
import { StorageEmulator } from "../index";
import { StorageLayer } from "../files";
import { Persistence } from "../persistence";
import { UploadService } from "../upload";
import { StorageCloudFunctions } from "../cloudFunctions";
import { FakeEmulator } from "../../testing/fakeEmulator";
import { Emulators } from "../../types";
import { EmulatorRegistry } from "../../registry";

describe("Firebase Storage API", () => {
  // The storage emulator uses EmulatorRegistry to generate links in metadata.
  before(async () => {
    const emu = await FakeEmulator.create(Emulators.STORAGE);
    await EmulatorRegistry.start(emu);
  });
  after(async () => {
    await EmulatorRegistry.stop(Emulators.STORAGE);
  });

  describe("GET /b/:bucketId/o/:objectId", () => {
    it("should return 404 for ?alt=media if the object is deleted during the rules check", async () => {
      const persistence = new Persistence(`${tmpdir()}/firebase/storage/blobs`);
      const uploadService = new UploadService(persistence);
      let deleteOnValidate = false;
      const storageLayer: StorageLayer = new StorageLayer(
        "project",
        new Map(),
        new Map(),
        {
          validate: async () => {
            if (deleteOnValidate) {
              deleteOnValidate = false;
              await storageLayer.deleteObject({ bucketId: "bucket", decodedObjectId: "file.txt" });
            }
            return true;
          },
        },
        { validate: () => true },
        persistence,
        new StorageCloudFunctions("project"),
      );
      await storageLayer.uploadObject(
        uploadService.multipartUpload({
          bucketId: "bucket",
          objectId: "file.txt",
          dataRaw: Buffer.from("hello world"),
          metadata: {},
        }),
      );
      // Only the parts of StorageEmulator the Firebase endpoints touch.
      const emulator = {
        storageLayer,
        uploadService,
        rulesManager: { getRuleset: () => ({}) },
      } as unknown as StorageEmulator;
      const app = express();
      app.use("/v0", createFirebaseEndpoints(emulator));

      deleteOnValidate = true;
      await supertest(app).get("/v0/b/bucket/o/file.txt?alt=media").expect(404);
    });
  });
});
