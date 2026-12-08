import * as chai from "chai";
import * as sinon from "sinon";
import * as fs from "fs";
import * as path from "path";
import * as tmp from "tmp";

import { command } from "./crashlytics-sourcemap-upload";
import * as gcs from "../gcp/storage";
import { SourceMap } from "../crashlytics/sourcemap";
import * as projectUtils from "../projectUtils";
import * as getProjectNumber from "../getProjectNumber";
import { FirebaseError } from "../error";
import * as childProcess from "child_process";
import * as utils from "../utils";
import { Client } from "../apiv2";

const expect = chai.expect;

const PROJECT_ID = "test-project";
const PROJECT_NUMBER = "12345";
const BUCKET_NAME = "test-bucket";
const SIGNED_UPLOAD_URI =
  "https://storage.googleapis.com/tenant-bucket/unverified/mock-uuid.zip?X-Goog-Signature=sig";
const TENANT_FILE_URI = "gs://tenant-bucket/unverified/mock-uuid.zip";
const DIR_PATH = "src/test/fixtures/mapping-files";
const DIR_WITH_JS_PATH = "src/test/fixtures/mapping-files-with-js";
const FILE_PATH = "src/test/fixtures/mapping-files/mock_mapping.js.map";

describe("crashlytics:sourcemap:upload", () => {
  let sandbox: sinon.SinonSandbox;
  let gcsMock: sinon.SinonStubbedInstance<typeof gcs>;
  let projectUtilsMock: sinon.SinonStubbedInstance<typeof projectUtils>;
  let getProjectNumberMock: sinon.SinonStubbedInstance<typeof getProjectNumber>;
  let execSyncStub: sinon.SinonStub;
  let commandExistsSyncStub: sinon.SinonStub;
  let clientPostStub: sinon.SinonStub;
  let clientPatchStub: sinon.SinonStub;
  let logLabeledWarningStub: sinon.SinonStub;
  let logLabeledBulletStub: sinon.SinonStub;

  beforeEach(() => {
    (command as unknown as { befores: unknown[] }).befores = []; // Bypass pre-action hooks for unit testing action

    sandbox = sinon.createSandbox();
    gcsMock = sandbox.stub(gcs);
    projectUtilsMock = sandbox.stub(projectUtils);
    getProjectNumberMock = sandbox.stub(getProjectNumber);

    projectUtilsMock.needProjectId.returns(PROJECT_ID);
    getProjectNumberMock.getProjectNumber.resolves(PROJECT_NUMBER);
    gcsMock.upsertBucket.resolves(BUCKET_NAME);
    gcsMock.uploadObject.resolves({
      bucket: BUCKET_NAME,
      object: "test-object",
      generation: "1",
    });
    gcsMock.upload.resolves({
      generation: "1",
    });
    execSyncStub = sandbox.stub(childProcess, "execSync");
    commandExistsSyncStub = sandbox.stub(utils, "commandExistsSync");
    logLabeledWarningStub = sandbox.stub(utils, "logLabeledWarning");
    logLabeledBulletStub = sandbox.stub(utils, "logLabeledBullet");
    // Default to git working
    commandExistsSyncStub.withArgs("git").returns(true);
    execSyncStub.withArgs("git rev-parse HEAD").returns(Buffer.from("a".repeat(40)));
    clientPostStub = sandbox.stub(Client.prototype, "post").resolves({
      status: 200,
      response: {} as unknown as Response,
      body: {
        uploadUri: SIGNED_UPLOAD_URI,
        fileUri: TENANT_FILE_URI,
      },
    });
    clientPatchStub = sandbox.stub(Client.prototype, "patch").resolves({
      status: 200,
      response: {} as unknown as Response,
      body: {},
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("should throw an error if no app ID is provided", async () => {
    await expect(command.runner()("filename", {})).to.be.rejectedWith(
      FirebaseError,
      "set --app <appId> to a valid Firebase application id",
    );
  });

  it("should default to signed URI upload without creating a cloud storage bucket", async () => {
    await command.runner()(DIR_PATH, {
      app: "test-app",
    });
    expect(getProjectNumberMock.getProjectNumber).to.not.be.called;
    expect(gcsMock.upsertBucket).to.not.be.called;
    expect(gcsMock.uploadObject).to.not.be.called;
    expect(clientPostStub).to.be.calledTwice;
    expect(gcsMock.upload).to.be.calledTwice;
    expect(logLabeledBulletStub).to.be.calledWith(
      "crashlytics",
      "Uploaded 2 (0 failed) mapping files",
    );
  });

  it("should create and upload to a custom cloud storage bucket when --bucket-location is specified", async () => {
    const options = {
      app: "test-app",
      bucketLocation: "a-different-LoCaTiOn",
    };
    await command.runner()(DIR_PATH, options);
    expect(getProjectNumberMock.getProjectNumber).to.be.calledOnce;
    expect(gcsMock.upsertBucket).to.be.calledOnce;
    const args = gcsMock.upsertBucket.firstCall.args;
    expect(args[0].req.baseName).to.equal(
      "firebasecrashlytics-sourcemaps-12345-a-different-location",
    );
    expect(args[0].req.location).to.equal("A-DIFFERENT-LOCATION");
    expect(args[0].req.autoclass).to.deep.equal({ enabled: true });
    expect(clientPostStub).to.not.be.called;
    expect(gcsMock.upload).to.not.be.called;
    expect(gcsMock.uploadObject).to.be.calledTwice;
    const uploadedFiles = gcsMock.uploadObject
      .getCalls()
      .map((call) => call.args[0].file)
      .sort();
    expect(uploadedFiles[0]).to.match(/test-app-.*-mock_mapping\.js\.map\.zip/);
    expect(uploadedFiles[1]).to.match(/test-app-.*-subdir-subdir_mock_mapping\.js\.map\.zip/);
    const registeredFileUris = clientPatchStub
      .getCalls()
      .map((call) => (call.args[1] as SourceMap).fileUri);
    expect(registeredFileUris).to.deep.equal([
      `gs://${BUCKET_NAME}/test-object`,
      `gs://${BUCKET_NAME}/test-object`,
    ]);
    expect(logLabeledBulletStub).to.be.calledWith(
      "crashlytics",
      `Uploaded 2 (0 failed) mapping files to ${BUCKET_NAME}`,
    );
  });

  it("should throw an error if the mapping file path is invalid", async () => {
    await expect(
      command.runner()("invalid/path", {
        app: "test-app",
      }),
    ).to.be.rejectedWith(FirebaseError, "provide a valid directory to mapping file(s)");
  });

  it("should throw an error if the mapping file path is not a directory", async () => {
    await expect(
      command.runner()(FILE_PATH, {
        app: "test-app",
      }),
    ).to.be.rejectedWith(FirebaseError, "provide a valid directory to mapping file(s)");
  });

  it("should find and upload mapping files in a directory", async () => {
    await command.runner()(DIR_PATH, { app: "test-app" });
    expect(clientPostStub).to.be.calledTwice;
    expect(gcsMock.upload).to.be.calledTwice;
    expect(clientPatchStub).to.be.calledTwice;
    const apiPayloads = clientPatchStub
      .getCalls()
      .map((call) => (call.args[1] as SourceMap).obfuscatedFilePath)
      .sort();
    expect(apiPayloads).to.deep.equal([
      "/mock_mapping.js.map",
      "/subdir/subdir_mock_mapping.js.map",
    ]);
  });

  it("should find and upload mapping files in the current directory if no path is provided", async () => {
    const originalCwd = process.cwd();
    try {
      process.chdir("src/test");
      await command.runner()(undefined, { app: "test-app" });
      expect(gcsMock.upload).to.have.callCount(4);
      const apiPayloads = clientPatchStub
        .getCalls()
        .map((call) => (call.args[1] as SourceMap).obfuscatedFilePath)
        .sort();
      expect(apiPayloads).to.deep.equal([
        "/fixtures/mapping-files-with-js/main.js",
        "/fixtures/mapping-files-with-js/other.js.map",
        "/fixtures/mapping-files/mock_mapping.js.map",
        "/fixtures/mapping-files/subdir/subdir_mock_mapping.js.map",
      ]);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it("should find obfuscated mapping files linked by sourceMappingURL in a directory", async () => {
    await command.runner()(DIR_WITH_JS_PATH, {
      app: "test-app",
    });
    expect(gcsMock.upload).to.be.calledTwice;

    expect(clientPatchStub).to.be.calledTwice;
    const apiPayloads = clientPatchStub
      .getCalls()
      .map((call) => (call.args[1] as SourceMap).obfuscatedFilePath)
      .sort();

    expect(apiPayloads[0]).to.equal("/main.js");
    expect(apiPayloads[1]).to.equal("/other.js.map");
  });

  it("should strip build directory prefix when uploading from a build subdirectory while preserving .next", async () => {
    const tmpDir = tmp.dirSync({ unsafeCleanup: true });
    const angularBrowserDir = path.join(tmpDir.name, "dist", "apps", "ecp", "browser");
    const nextDir = path.join(tmpDir.name, ".next");
    const nextChunksDir = path.join(nextDir, "static", "chunks");
    fs.mkdirSync(angularBrowserDir, { recursive: true });
    fs.mkdirSync(nextChunksDir, { recursive: true });

    fs.writeFileSync(
      path.join(angularBrowserDir, "chunk-GNZJHBSG.js"),
      "console.log('app');\n//# sourceMappingURL=chunk-GNZJHBSG.js.map",
    );
    fs.writeFileSync(
      path.join(angularBrowserDir, "chunk-GNZJHBSG.js.map"),
      JSON.stringify({ version: 3, file: "chunk-GNZJHBSG.js", sources: [] }),
    );

    fs.writeFileSync(
      path.join(nextChunksDir, "main-123.js"),
      "console.log('next');\n//# sourceMappingURL=main-123.js.map",
    );
    fs.writeFileSync(
      path.join(nextChunksDir, "main-123.js.map"),
      JSON.stringify({ version: 3, file: "main-123.js", sources: [] }),
    );

    try {
      await command.runner()(angularBrowserDir, {
        app: "test-app",
        projectRoot: tmpDir.name,
      });
      expect(clientPatchStub).to.be.calledOnce;
      expect((clientPatchStub.firstCall.args[1] as SourceMap).obfuscatedFilePath).to.equal(
        "/chunk-GNZJHBSG.js",
      );

      clientPatchStub.resetHistory();
      await command.runner()(nextDir, {
        app: "test-app",
        projectRoot: tmpDir.name,
      });
      expect(clientPatchStub).to.be.calledOnce;
      expect((clientPatchStub.firstCall.args[1] as SourceMap).obfuscatedFilePath).to.equal(
        "/_next/static/chunks/main-123.js",
      );
    } finally {
      tmpDir.removeCallback();
    }
  });

  it("should find and upload hidden mapping files without sourceMappingURL in a directory", async () => {
    const tmpDir = tmp.dirSync({ unsafeCleanup: true });
    const jsFile = path.join(tmpDir.name, "index.js");
    const mapFile = path.join(tmpDir.name, "index.js.map");

    // No sourceMappingURL comment in JS file
    fs.writeFileSync(jsFile, "console.log('hidden');");
    fs.writeFileSync(mapFile, JSON.stringify({ version: 3, file: "index.js", sources: [] }));

    try {
      await command.runner()(tmpDir.name, {
        app: "test-app",
      });

      expect(gcsMock.upload).to.be.calledOnce;

      expect(clientPatchStub).to.be.calledOnce;
      const apiPayload = clientPatchStub.firstCall.args[1] as SourceMap;
      expect(apiPayload.obfuscatedFilePath).to.match(/index\.js$/);
      expect(apiPayload.obfuscatedFilePath).to.not.include(".js.map");
    } finally {
      tmpDir.removeCallback();
    }
  });

  it("should support mixed directories with traditional, hidden, and unlinked mapping files", async () => {
    const tmpDir = tmp.dirSync({ unsafeCleanup: true });

    // 1. Traditional sourcemap
    const tradJs = path.join(tmpDir.name, "trad.js");
    const tradMap = path.join(tmpDir.name, "trad.js.map");
    fs.writeFileSync(tradJs, "console.log('trad');\n//# sourceMappingURL=trad.js.map");
    fs.writeFileSync(tradMap, JSON.stringify({ version: 3, sources: [] }));

    // 2. Hidden sourcemap
    const hiddenJs = path.join(tmpDir.name, "hidden.js");
    const hiddenMap = path.join(tmpDir.name, "hidden.js.map");
    fs.writeFileSync(hiddenJs, "console.log('hidden');");
    fs.writeFileSync(hiddenMap, JSON.stringify({ version: 3, file: "hidden.js", sources: [] }));

    // 3. Standalone unlinked map file
    const unlinkedMap = path.join(tmpDir.name, "unlinked.js.map");
    fs.writeFileSync(unlinkedMap, JSON.stringify({ version: 3, sources: [] }));

    try {
      await command.runner()(tmpDir.name, {
        app: "test-app",
      });

      expect(gcsMock.upload).to.be.calledThrice;
      expect(clientPatchStub).to.be.calledThrice;

      const apiPayloads = clientPatchStub
        .getCalls()
        .map((call) => (call.args[1] as SourceMap).obfuscatedFilePath)
        .sort();

      expect(apiPayloads.some((p) => p.endsWith("hidden.js"))).to.be.true;
      expect(apiPayloads.some((p) => p.endsWith("trad.js"))).to.be.true;
      expect(apiPayloads.some((p) => p.endsWith("unlinked.js.map"))).to.be.true;
    } finally {
      tmpDir.removeCallback();
    }
  });

  it("should use the provided app version", async () => {
    await command.runner()(DIR_PATH, {
      app: "test-app",
      appVersion: "1.0.0",
    });
    const versions = clientPatchStub.getCalls().map((call) => (call.args[1] as SourceMap).version);
    expect(versions).to.deep.equal(["1.0.0", "1.0.0"]);
  });

  it("should fall back to the git commit for app version", async () => {
    await command.runner()(DIR_PATH, {
      app: "test-app",
    });
    const versions = clientPatchStub.getCalls().map((call) => (call.args[1] as SourceMap).version);
    expect(versions).to.deep.equal(["a".repeat(40), "a".repeat(40)]);
  });

  it("should fall back to the package version for app version", async () => {
    commandExistsSyncStub.withArgs("git").returns(true);
    execSyncStub.withArgs("git rev-parse HEAD").throws(new Error("git failed"));
    commandExistsSyncStub.withArgs("npm").returns(true);
    execSyncStub.withArgs("npm pkg get version").returns(Buffer.from("1.2.3"));

    await command.runner()(DIR_PATH, {
      app: "test-app",
    });
    const versions = clientPatchStub.getCalls().map((call) => (call.args[1] as SourceMap).version);
    expect(versions).to.deep.equal(["1.2.3", "1.2.3"]);
  });

  it("should fall back to the 'unset' for app version", async () => {
    commandExistsSyncStub.withArgs("git").returns(false);
    commandExistsSyncStub.withArgs("npm").returns(false);

    await command.runner()(DIR_PATH, {
      app: "test-app",
    });
    const versions = clientPatchStub.getCalls().map((call) => (call.args[1] as SourceMap).version);
    expect(versions).to.deep.equal(["unset", "unset"]);
  });

  it("should register the source map after upload", async () => {
    await command.runner()(DIR_PATH, {
      app: "test-app",
    });
    expect(clientPatchStub).to.be.calledTwice;
    const payloads = clientPatchStub
      .getCalls()
      .map((call) => call.args[1] as SourceMap)
      .sort((a, b) => a.obfuscatedFilePath.localeCompare(b.obfuscatedFilePath));
    const expectedUid = utils.murmurHashV3("mock_mapping.js.map");
    expect(payloads[0].name).to.equal(
      `projects/test-project/locations/global/mappingFiles/${expectedUid}`,
    );
    expect(payloads[0]).to.deep.equal({
      name: `projects/test-project/locations/global/mappingFiles/${expectedUid}`,
      appId: "test-app",
      version: "a".repeat(40),
      obfuscatedFilePath: "/mock_mapping.js.map",
      fileUri: TENANT_FILE_URI,
    });
    expect(
      (clientPatchStub.firstCall.args[2] as { queryParams: Record<string, string> }).queryParams,
    ).to.deep.equal({ allowMissing: "true" });
  });

  it("should register the source map using the specified --location option", async () => {
    await command.runner()(DIR_PATH, {
      app: "test-app",
      location: "us-east5",
    });
    expect(clientPatchStub).to.be.calledTwice;
    const payloads = clientPatchStub
      .getCalls()
      .map((call) => ({
        path: call.args[0] as string,
        body: call.args[1] as SourceMap,
      }))
      .sort((a, b) => a.body.obfuscatedFilePath.localeCompare(b.body.obfuscatedFilePath));
    const expectedUid = utils.murmurHashV3("mock_mapping.js.map");
    const expectedName = `projects/test-project/locations/us-east5/mappingFiles/${expectedUid}`;
    expect(payloads[0].path).to.equal(expectedName);
    expect(payloads[0].body.name).to.equal(expectedName);
    expect(clientPostStub.firstCall.args[0]).to.equal(
      "/projects/test-project/locations/us-east5/mappingFiles:generateUploadUri",
    );
    expect(gcsMock.upsertBucket).to.not.be.called;
  });

  it("should warn if registration fails", async () => {
    clientPatchStub.rejects(new Error("Registration failed"));
    await command.runner()(DIR_PATH, {
      app: "test-app",
      retryDelay: 10,
    });
    expect(clientPatchStub.callCount).to.equal(4);
    expect(logLabeledWarningStub).to.be.calledTwice;
    expect(logLabeledWarningStub).to.be.calledWith(
      "crashlytics",
      sinon.match(/Failed to upload mapping file/),
    );
  });

  it("should log failed files", async () => {
    clientPatchStub.rejects(new Error("Registration failed"));
    await command.runner()(DIR_PATH, { app: "test-app", retryDelay: 10 });

    // Should verify that logLabeledBullet is called with the specific failed files
    expect(logLabeledBulletStub).to.be.calledWith(
      "crashlytics",
      sinon.match(/Could not upload the following files:/),
    );
    expect(logLabeledBulletStub).to.be.calledWith(
      "crashlytics",
      sinon.match(/subdir_mock_mapping\.js\.map/),
    );
    expect(logLabeledBulletStub).to.be.calledWith(
      "crashlytics",
      sinon.match(/mock_mapping\.js\.map/),
    );
  });

  it("should clean up temporary zip files from disk after success path upload", async () => {
    const rmSyncSpy = sandbox.spy(fs, "rmSync");

    await command.runner()(DIR_PATH, {
      app: "test-app",
    });

    expect(rmSyncSpy.callCount).to.equal(2);

    for (const call of rmSyncSpy.getCalls()) {
      const filePath = call.args[0] as string;
      expect(filePath).to.include(".zip");
      expect(fs.existsSync(filePath)).to.be.false;
    }
  });

  it("should clean up temporary zip files from disk even if upload fails and retries", async () => {
    const rmSyncSpy = sandbox.spy(fs, "rmSync");
    clientPatchStub.rejects(new Error("Registration failed"));

    await command.runner()(DIR_PATH, {
      app: "test-app",
      retryDelay: 10,
    });

    expect(rmSyncSpy.callCount).to.equal(4);

    for (const call of rmSyncSpy.getCalls()) {
      const filePath = call.args[0] as string;
      expect(filePath).to.include(".zip");
      expect(fs.existsSync(filePath)).to.be.false;
    }
  });
});
