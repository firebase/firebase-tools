import * as chai from "chai";
import * as sinon from "sinon";
import * as fs from "fs";
import * as path from "path";
import * as tmp from "tmp";
import * as childProcess from "child_process";

import {
  checkGoogleAppID,
  getAppVersion,
  normalizeFileName,
  getLinkedSourceMapPath,
  extractSourceMapFileField,
  findHiddenSourceMapTarget,
  findSourceMapMappings,
  CommandOptions,
  generateUploadUri,
  uploadMap,
  uploadSourceMaps,
  UploadRequest,
  SourceMap,
} from "./sourcemap";
import { FirebaseError } from "../error";
import * as utils from "../utils";
import { Config } from "../config";
import { RC } from "../rc";
import * as archiver from "../archiveFile";
import * as gcs from "../gcp/storage";
import { Client, ClientResponse } from "../apiv2";

function mockCommandOptions(options: Partial<CommandOptions> = {}): CommandOptions {
  return {
    configPath: "",
    only: "",
    except: "",
    config: {} as unknown as Config,
    filteredTargets: [],
    force: false,
    nonInteractive: true,
    debug: false,
    rc: {} as unknown as RC,
    ...options,
  };
}

const expect = chai.expect;

describe("crashlytics:sourcemap helpers", () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("checkGoogleAppID", () => {
    it("should throw a FirebaseError if app ID is not set", () => {
      expect(() => checkGoogleAppID(mockCommandOptions({}))).to.throw(
        FirebaseError,
        "set --app <appId> to a valid Firebase application id",
      );
    });

    it("should not throw if app ID is set", () => {
      expect(() => checkGoogleAppID(mockCommandOptions({ app: "1:12345:web:abc" }))).to.not.throw();
    });
  });

  describe("normalizeFileName", () => {
    it("should replace all slashes with hyphens", () => {
      expect(normalizeFileName("path/to/some/file.js")).to.equal("path-to-some-file.js");
      expect(normalizeFileName("file.js")).to.equal("file.js");
    });
  });

  describe("generateUploadUri", () => {
    it("should call generateUploadUri endpoint and return uploadUri and fileUri", async () => {
      const expected = {
        uploadUri:
          "https://storage.googleapis.com/tenant-bucket/unverified/abc.zip?X-Goog-Signature=sig",
        fileUri: "gs://tenant-bucket/unverified/abc.zip",
      };
      const clientPostStub = sandbox.stub(Client.prototype, "post").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: expected,
      } as unknown as ClientResponse<unknown>);

      const result = await generateUploadUri("test-project");

      expect(result).to.deep.equal(expected);
      expect(clientPostStub).to.be.calledOnceWith(
        "/projects/test-project/locations/global/mappingFiles:generateUploadUri",
        {},
      );
    });

    it("should call generateUploadUri endpoint with the specified location", async () => {
      const expected = {
        uploadUri:
          "https://storage.googleapis.com/tenant-bucket/unverified/abc.zip?X-Goog-Signature=sig",
        fileUri: "gs://tenant-bucket/unverified/abc.zip",
      };
      const clientPostStub = sandbox.stub(Client.prototype, "post").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: expected,
      } as unknown as ClientResponse<unknown>);

      const result = await generateUploadUri("test-project", "us-central1");

      expect(result).to.deep.equal(expected);
      expect(clientPostStub).to.be.calledOnceWith(
        "/projects/test-project/locations/us-central1/mappingFiles:generateUploadUri",
        {},
      );
    });

    it("should throw FirebaseError if response is missing uploadUri or fileUri", async () => {
      sandbox.stub(Client.prototype, "post").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);

      await expect(generateUploadUri("test-project")).to.be.rejectedWith(
        FirebaseError,
        "incomplete response",
      );
    });
  });

  describe("getAppVersion", () => {
    let commandExistsSyncStub: sinon.SinonStub;
    let execSyncStub: sinon.SinonStub;

    beforeEach(() => {
      commandExistsSyncStub = sandbox.stub(utils, "commandExistsSync");
      execSyncStub = sandbox.stub(childProcess, "execSync");
    });

    it("should return the custom appVersion if provided", () => {
      expect(getAppVersion(mockCommandOptions({ appVersion: "2.3.4" }))).to.equal("2.3.4");
    });

    it("should fall back to git commit hash if available", () => {
      commandExistsSyncStub.withArgs("git").returns(true);
      execSyncStub.withArgs("git rev-parse HEAD").returns(Buffer.from("abc123456"));

      expect(getAppVersion(mockCommandOptions({}))).to.equal("abc123456");
    });

    it("should fall back to package.json version if git is not available", () => {
      commandExistsSyncStub.withArgs("git").returns(false);
      commandExistsSyncStub.withArgs("npm").returns(true);
      execSyncStub.withArgs("npm pkg get version").returns(Buffer.from("1.0.1"));

      expect(getAppVersion(mockCommandOptions({}))).to.equal("1.0.1");
    });

    it("should return 'unset' if both git and npm fallback fail", () => {
      commandExistsSyncStub.withArgs("git").returns(false);
      commandExistsSyncStub.withArgs("npm").returns(false);

      expect(getAppVersion(mockCommandOptions({}))).to.equal("unset");
    });
  });

  describe("getLinkedSourceMapPath", () => {
    it("should return undefined for empty files", async () => {
      const tmpFile = tmp.fileSync({ postfix: ".js" });
      try {
        const result = await getLinkedSourceMapPath(tmpFile.name);
        expect(result).to.be.undefined;
      } finally {
        tmpFile.removeCallback();
      }
    });

    it("should extract correct sourceMappingURL from standard format", async () => {
      const tmpFile = tmp.fileSync({ postfix: ".js" });
      fs.writeFileSync(tmpFile.name, "console.log('hello');\n//# sourceMappingURL=main.js.map");
      try {
        const result = await getLinkedSourceMapPath(tmpFile.name);
        expect(result).to.equal(path.join(path.dirname(tmpFile.name), "main.js.map"));
      } finally {
        tmpFile.removeCallback();
      }
    });

    it("should extract correct sourceMappingURL with trailing newlines/spaces", async () => {
      const tmpFile = tmp.fileSync({ postfix: ".js" });
      fs.writeFileSync(
        tmpFile.name,
        "console.log('hello');\n//@ sourceMappingURL=sub/other.js.map  \n\n ",
      );
      try {
        const result = await getLinkedSourceMapPath(tmpFile.name);
        expect(result).to.equal(path.join(path.dirname(tmpFile.name), "sub/other.js.map"));
      } finally {
        tmpFile.removeCallback();
      }
    });
  });

  describe("extractSourceMapFileField", () => {
    it("should return undefined for empty files", async () => {
      const tmpFile = tmp.fileSync({ postfix: ".js.map" });
      try {
        const result = await extractSourceMapFileField(tmpFile.name);
        expect(result).to.be.undefined;
      } finally {
        tmpFile.removeCallback();
      }
    });

    it("should return undefined when no file property is present in the source map", async () => {
      const tmpFile = tmp.fileSync({ postfix: ".js.map" });
      fs.writeFileSync(
        tmpFile.name,
        JSON.stringify({ version: 3, sources: ["app.ts"], mappings: "" }),
      );
      try {
        const result = await extractSourceMapFileField(tmpFile.name);
        expect(result).to.be.undefined;
      } finally {
        tmpFile.removeCallback();
      }
    });

    it("should extract file property from standard json", async () => {
      const tmpFile = tmp.fileSync({ postfix: ".js.map" });
      fs.writeFileSync(
        tmpFile.name,
        JSON.stringify({ version: 3, file: "main.bundle.js", sources: ["main.ts"], mappings: "" }),
      );
      try {
        const result = await extractSourceMapFileField(tmpFile.name);
        expect(result).to.equal("main.bundle.js");
      } finally {
        tmpFile.removeCallback();
      }
    });

    it("should extract file property with whitespace around colon", async () => {
      const tmpFile = tmp.fileSync({ postfix: ".js.map" });
      fs.writeFileSync(
        tmpFile.name,
        '{\n  "version": 3,\n  "file"  :   "output.js"  ,\n  "sources": []\n}',
      );
      try {
        const result = await extractSourceMapFileField(tmpFile.name);
        expect(result).to.equal("output.js");
      } finally {
        tmpFile.removeCallback();
      }
    });

    it("should handle escaped characters in file property", async () => {
      const tmpFile = tmp.fileSync({ postfix: ".js.map" });
      fs.writeFileSync(tmpFile.name, '{"version":3,"file":"dist\\/assets\\/main.js","sources":[]}');
      try {
        const result = await extractSourceMapFileField(tmpFile.name);
        expect(result).to.equal("dist/assets/main.js");
      } finally {
        tmpFile.removeCallback();
      }
    });

    it("should return undefined if file property is empty string", async () => {
      const tmpFile = tmp.fileSync({ postfix: ".js.map" });
      fs.writeFileSync(tmpFile.name, '{"version":3,"file":"   ","sources":[]}');
      try {
        const result = await extractSourceMapFileField(tmpFile.name);
        expect(result).to.be.undefined;
      } finally {
        tmpFile.removeCallback();
      }
    });

    it("should return undefined for non-existent files", async () => {
      const result = await extractSourceMapFileField("/non/existent/path/file.js.map");
      expect(result).to.be.undefined;
    });
  });

  describe("findHiddenSourceMapTarget", () => {
    it("should find target JS file by conventional naming when candidate is in jsFilesSet", async () => {
      const mapPath = "/dist/assets/index-B_3419df.js.map";
      const jsPath = "/dist/assets/index-B_3419df.js";
      const jsFilesSet = new Set([path.resolve(jsPath)]);

      const result = await findHiddenSourceMapTarget(mapPath, jsFilesSet);
      expect(result).to.equal(path.resolve(jsPath));
    });

    it("should find target JS file by conventional naming on filesystem when jsFilesSet is omitted", async () => {
      const tmpJs = tmp.fileSync({ postfix: ".js" });
      const mapPath = `${tmpJs.name}.map`;
      fs.writeFileSync(tmpJs.name, "console.log('hello');");

      try {
        const result = await findHiddenSourceMapTarget(mapPath);
        expect(result).to.equal(path.resolve(tmpJs.name));
      } finally {
        tmpJs.removeCallback();
      }
    });

    it("should find target JS file from source map file property relative to map directory", async () => {
      const tmpDir = tmp.dirSync();
      const jsFile = path.join(tmpDir.name, "main.js");
      const mapFile = path.join(tmpDir.name, "custom_name.js.map");

      fs.writeFileSync(jsFile, "console.log('main');");
      fs.writeFileSync(mapFile, JSON.stringify({ version: 3, file: "main.js" }));

      try {
        const jsFilesSet = new Set([path.resolve(jsFile)]);
        const result = await findHiddenSourceMapTarget(mapFile, jsFilesSet);
        expect(result).to.equal(path.resolve(jsFile));
      } finally {
        try {
          fs.unlinkSync(jsFile);
          fs.unlinkSync(mapFile);
          tmpDir.removeCallback();
        } catch {
          // ignore
        }
      }
    });

    it("should find target JS file from source map file property by matching basename", async () => {
      const tmpDir = tmp.dirSync();
      const jsFile = path.join(tmpDir.name, "app.js");
      const mapFile = path.join(tmpDir.name, "app-hash123.js.map");

      fs.writeFileSync(jsFile, "console.log('app');");
      fs.writeFileSync(mapFile, JSON.stringify({ version: 3, file: "dist/app.js" }));

      try {
        const jsFilesSet = new Set([path.resolve(jsFile)]);
        const result = await findHiddenSourceMapTarget(mapFile, jsFilesSet);
        expect(result).to.equal(path.resolve(jsFile));
      } finally {
        try {
          fs.unlinkSync(jsFile);
          fs.unlinkSync(mapFile);
          tmpDir.removeCallback();
        } catch {
          // ignore
        }
      }
    });

    it("should return undefined when conventional JS file does not exist and no file property exists", async () => {
      const tmpMap = tmp.fileSync({ postfix: ".js.map" });
      fs.writeFileSync(tmpMap.name, "{}");

      try {
        const jsFilesSet = new Set<string>();
        const result = await findHiddenSourceMapTarget(tmpMap.name, jsFilesSet);
        expect(result).to.be.undefined;
      } finally {
        tmpMap.removeCallback();
      }
    });
  });

  describe("findSourceMapMappings", () => {
    it("should construct mappings correctly for linked files", async () => {
      const tmpJs = tmp.fileSync({ postfix: ".js" });
      const jsName = path.basename(tmpJs.name);
      const mapName = `${jsName}.map`;
      const tmpMap = path.join(path.dirname(tmpJs.name), mapName);

      fs.writeFileSync(tmpJs.name, `console.log('hello');\n//# sourceMappingURL=${mapName}`);
      fs.writeFileSync(tmpMap, '{"version":3}');

      try {
        const files = [{ name: tmpJs.name }, { name: tmpMap }];
        const rootDir = path.dirname(tmpJs.name);
        const results = await findSourceMapMappings(files, rootDir);

        expect(results).to.have.lengthOf(1);
        expect(results[0]).to.deep.equal({
          mapFilePath: tmpMap,
          obfuscatedFilePath: jsName,
        });
      } finally {
        tmpJs.removeCallback();
        try {
          fs.unlinkSync(tmpMap);
        } catch (e) {
          // ignore
        }
      }
    });

    it("should include unlinked map files as themselves", async () => {
      const tmpMap = tmp.fileSync({ postfix: ".js.map" });
      fs.writeFileSync(tmpMap.name, '{"version":3}');
      const mapName = path.basename(tmpMap.name);

      try {
        const files = [{ name: tmpMap.name }];
        const rootDir = path.dirname(tmpMap.name);
        const results = await findSourceMapMappings(files, rootDir);

        expect(results).to.have.lengthOf(1);
        expect(results[0]).to.deep.equal({
          mapFilePath: tmpMap.name,
          obfuscatedFilePath: mapName,
        });
      } finally {
        tmpMap.removeCallback();
      }
    });

    it("should construct mappings correctly for hidden sourcemaps without sourceMappingURL comments", async () => {
      const tmpDir = tmp.dirSync();
      const jsFile = path.join(tmpDir.name, "bundle.js");
      const mapFile = path.join(tmpDir.name, "bundle.js.map");

      // JS file has NO sourceMappingURL comment
      fs.writeFileSync(jsFile, "console.log('hidden sourcemap');");
      fs.writeFileSync(
        mapFile,
        JSON.stringify({ version: 3, sources: ["src/bundle.ts"], mappings: "" }),
      );

      try {
        const files = [{ name: jsFile }, { name: mapFile }];
        const results = await findSourceMapMappings(files, tmpDir.name);

        expect(results).to.have.lengthOf(1);
        expect(results[0]).to.deep.equal({
          mapFilePath: mapFile,
          obfuscatedFilePath: "bundle.js",
        });
      } finally {
        try {
          fs.unlinkSync(jsFile);
          fs.unlinkSync(mapFile);
          tmpDir.removeCallback();
        } catch {
          // ignore
        }
      }
    });

    it("should construct mappings for Vite-style bundled JS and hidden map files", async () => {
      const tmpDir = tmp.dirSync();
      const assetsDir = path.join(tmpDir.name, "assets");
      fs.mkdirSync(assetsDir, { recursive: true });

      const indexJs = path.join(assetsDir, "index-D7h28k.js");
      const indexMap = path.join(assetsDir, "index-D7h28k.js.map");
      const vendorJs = path.join(assetsDir, "vendor-CzP23r.js");
      const vendorMap = path.join(assetsDir, "vendor-CzP23r.js.map");

      fs.writeFileSync(indexJs, "console.log('index');");
      fs.writeFileSync(
        indexMap,
        JSON.stringify({ version: 3, file: "index-D7h28k.js", sources: [] }),
      );
      fs.writeFileSync(vendorJs, "console.log('vendor');");
      fs.writeFileSync(
        vendorMap,
        JSON.stringify({ version: 3, file: "vendor-CzP23r.js", sources: [] }),
      );

      try {
        const files = [
          { name: indexJs },
          { name: indexMap },
          { name: vendorJs },
          { name: vendorMap },
        ];
        const results = await findSourceMapMappings(files, tmpDir.name);

        expect(results).to.have.lengthOf(2);
        const sorted = results.sort((a, b) =>
          a.obfuscatedFilePath.localeCompare(b.obfuscatedFilePath),
        );
        expect(sorted[0]).to.deep.equal({
          mapFilePath: indexMap,
          obfuscatedFilePath: path.join("assets", "index-D7h28k.js"),
        });
        expect(sorted[1]).to.deep.equal({
          mapFilePath: vendorMap,
          obfuscatedFilePath: path.join("assets", "vendor-CzP23r.js"),
        });
      } finally {
        try {
          fs.rmSync(tmpDir.name, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    });

    it("should construct mappings for Angular-style bundled JS and hidden map files", async () => {
      const tmpDir = tmp.dirSync();
      const browserDir = path.join(tmpDir.name, "browser");
      fs.mkdirSync(browserDir, { recursive: true });

      const mainJs = path.join(browserDir, "main-5J77SZZZ.js");
      const mainMap = path.join(browserDir, "main-5J77SZZZ.js.map");
      const polyfillsJs = path.join(browserDir, "polyfills-FF234AAA.js");
      const polyfillsMap = path.join(browserDir, "polyfills-FF234AAA.js.map");

      fs.writeFileSync(mainJs, "console.log('angular main');");
      fs.writeFileSync(
        mainMap,
        JSON.stringify({ version: 3, file: "main-5J77SZZZ.js", sources: [] }),
      );
      fs.writeFileSync(polyfillsJs, "console.log('angular polyfills');");
      fs.writeFileSync(
        polyfillsMap,
        JSON.stringify({ version: 3, file: "polyfills-FF234AAA.js", sources: [] }),
      );

      try {
        const files = [
          { name: mainJs },
          { name: mainMap },
          { name: polyfillsJs },
          { name: polyfillsMap },
        ];
        const results = await findSourceMapMappings(files, tmpDir.name);

        expect(results).to.have.lengthOf(2);
        const sorted = results.sort((a, b) =>
          a.obfuscatedFilePath.localeCompare(b.obfuscatedFilePath),
        );
        expect(sorted[0]).to.deep.equal({
          mapFilePath: mainMap,
          obfuscatedFilePath: path.join("browser", "main-5J77SZZZ.js"),
        });
        expect(sorted[1]).to.deep.equal({
          mapFilePath: polyfillsMap,
          obfuscatedFilePath: path.join("browser", "polyfills-FF234AAA.js"),
        });
      } finally {
        try {
          fs.rmSync(tmpDir.name, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    });

    it("should construct mappings for hidden sourcemaps where map file name differs but file property matches", async () => {
      const tmpDir = tmp.dirSync();
      const jsFile = path.join(tmpDir.name, "app.js");
      const mapFile = path.join(tmpDir.name, "custom-sourcemap-name.js.map");

      fs.writeFileSync(jsFile, "console.log('app');");
      fs.writeFileSync(mapFile, JSON.stringify({ version: 3, file: "app.js", sources: [] }));

      try {
        const files = [{ name: jsFile }, { name: mapFile }];
        const results = await findSourceMapMappings(files, tmpDir.name);

        expect(results).to.have.lengthOf(1);
        expect(results[0]).to.deep.equal({
          mapFilePath: mapFile,
          obfuscatedFilePath: "app.js",
        });
      } finally {
        try {
          fs.unlinkSync(jsFile);
          fs.unlinkSync(mapFile);
          tmpDir.removeCallback();
        } catch {
          // ignore
        }
      }
    });

    it("should handle mixed directories with traditional, hidden, and unlinked sourcemap files", async () => {
      const tmpDir = tmp.dirSync();

      // 1. Traditional sourcemap (has sourceMappingURL comment)
      const tradJs = path.join(tmpDir.name, "traditional.js");
      const tradMap = path.join(tmpDir.name, "traditional-hash.js.map");
      fs.writeFileSync(
        tradJs,
        "console.log('trad');\n//# sourceMappingURL=traditional-hash.js.map",
      );
      fs.writeFileSync(tradMap, JSON.stringify({ version: 3, sources: [] }));

      // 2. Hidden sourcemap (no comment)
      const hiddenJs = path.join(tmpDir.name, "hidden.js");
      const hiddenMap = path.join(tmpDir.name, "hidden.js.map");
      fs.writeFileSync(hiddenJs, "console.log('hidden');");
      fs.writeFileSync(hiddenMap, JSON.stringify({ version: 3, file: "hidden.js", sources: [] }));

      // 3. Unlinked standalone sourcemap (no JS file)
      const unlinkedMap = path.join(tmpDir.name, "standalone.js.map");
      fs.writeFileSync(unlinkedMap, JSON.stringify({ version: 3, sources: [] }));

      try {
        const files = [
          { name: tradJs },
          { name: tradMap },
          { name: hiddenJs },
          { name: hiddenMap },
          { name: unlinkedMap },
        ];
        const results = await findSourceMapMappings(files, tmpDir.name);

        expect(results).to.have.lengthOf(3);
        const sorted = results.sort((a, b) =>
          a.obfuscatedFilePath.localeCompare(b.obfuscatedFilePath),
        );
        expect(sorted[0]).to.deep.equal({
          mapFilePath: hiddenMap,
          obfuscatedFilePath: "hidden.js",
        });
        expect(sorted[1]).to.deep.equal({
          mapFilePath: unlinkedMap,
          obfuscatedFilePath: "standalone.js.map",
        });
        expect(sorted[2]).to.deep.equal({
          mapFilePath: tradMap,
          obfuscatedFilePath: "traditional.js",
        });
      } finally {
        try {
          fs.rmSync(tmpDir.name, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    });

    it("should not re-assign an already-linked JS file from Pass 1 to a hidden map file in Pass 2", async () => {
      const tmpDir = tmp.dirSync();

      // main.js explicitly links to main-hash.js.map
      const mainJs = path.join(tmpDir.name, "main.js");
      const mainHashMap = path.join(tmpDir.name, "main-hash.js.map");
      // Another map file that also has conventional name main.js.map
      const mainMap = path.join(tmpDir.name, "main.js.map");

      fs.writeFileSync(mainJs, "console.log('main');\n//# sourceMappingURL=main-hash.js.map");
      fs.writeFileSync(mainHashMap, JSON.stringify({ version: 3, sources: [] }));
      fs.writeFileSync(mainMap, JSON.stringify({ version: 3, sources: [] }));

      try {
        const files = [{ name: mainJs }, { name: mainHashMap }, { name: mainMap }];
        const results = await findSourceMapMappings(files, tmpDir.name);

        expect(results).to.have.lengthOf(2);
        const sorted = results.sort((a, b) =>
          a.obfuscatedFilePath.localeCompare(b.obfuscatedFilePath),
        );
        // main-hash.js.map was linked to main.js in Pass 1
        expect(sorted[0]).to.deep.equal({
          mapFilePath: mainHashMap,
          obfuscatedFilePath: "main.js",
        });
        // main.js.map falls back to itself because main.js is already taken
        expect(sorted[1]).to.deep.equal({
          mapFilePath: mainMap,
          obfuscatedFilePath: "main.js.map",
        });
      } finally {
        try {
          fs.rmSync(tmpDir.name, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    });
  });

  describe("uploadMap", () => {
    const SIGNED_UPLOAD_URI =
      "https://storage.googleapis.com/tenant-bucket/unverified/mock-uuid.zip?X-Goog-Signature=sig";
    const TENANT_FILE_URI = "gs://tenant-bucket/unverified/mock-uuid.zip";

    let archiveFileStub: sinon.SinonStub;
    let clientPostStub: sinon.SinonStub;
    let uploadStub: sinon.SinonStub;
    let uploadObjectStub: sinon.SinonStub;
    let clientPatchStub: sinon.SinonStub;
    let logLabeledWarningStub: sinon.SinonStub;
    const tempFiles: tmp.FileResult[] = [];

    function mockUploadRequest(overrides: Partial<UploadRequest> = {}): UploadRequest {
      return {
        projectId: "test-project",
        mappingFile: "path/to/file.js.map",
        obfuscatedFilePath: "path/to/file.js",
        appVersion: "1.0.0",
        options: mockCommandOptions({ app: "1:12345:web:abc" }),
        ...overrides,
      };
    }

    beforeEach(() => {
      archiveFileStub = sandbox.stub(archiver, "archiveFile").callsFake(() => {
        const tmpFile = tmp.fileSync({ postfix: ".zip" });
        fs.writeFileSync(tmpFile.name, "dummy-content");
        tempFiles.push(tmpFile);
        return Promise.resolve(tmpFile.name);
      });

      clientPostStub = sandbox.stub(Client.prototype, "post").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {
          uploadUri: SIGNED_UPLOAD_URI,
          fileUri: TENANT_FILE_URI,
        },
      } as unknown as ClientResponse<unknown>);

      uploadStub = sandbox.stub(gcs, "upload").resolves({
        generation: "123",
      });

      uploadObjectStub = sandbox
        .stub(gcs, "uploadObject")
        .callsFake((source: { file: string }, bucketName: string) => {
          return Promise.resolve({
            bucket: bucketName,
            object: path.basename(source.file),
            generation: "123",
          });
        });

      clientPatchStub = sandbox.stub(Client.prototype, "patch").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);
      logLabeledWarningStub = sandbox.stub(utils, "logLabeledWarning");
    });

    afterEach(() => {
      for (const file of tempFiles) {
        try {
          file.removeCallback();
        } catch {
          // ignore
        }
      }
      tempFiles.length = 0;
    });

    it("should archive, generate upload URI, upload, and register a source map successfully", async () => {
      const request = mockUploadRequest({
        mappingFile: "/mock-root/path/to/file.js.map",
        obfuscatedFilePath: "path/to/file.js",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
        }),
      });

      const result = await uploadMap(request);

      const expectedUid = utils.murmurHashV3("path/to/file.js");
      const expectedName = `projects/test-project/locations/global/mappingFiles/${expectedUid}`;

      expect(result).to.be.true;
      expect(archiveFileStub.callCount).to.equal(1);
      expect(archiveFileStub.firstCall.args).to.deep.equal([
        "path/to/file.js.map",
        {
          archivedFileName: "mapping.js.map",
        },
      ]);
      expect(clientPostStub.callCount).to.equal(1);
      expect(clientPostStub.firstCall.args).to.deep.equal([
        "/projects/test-project/locations/global/mappingFiles:generateUploadUri",
        {},
      ]);
      expect(uploadStub.callCount).to.equal(1);
      expect(uploadStub.firstCall.args[0]).to.have.property("stream");
      expect(uploadStub.firstCall.args[0]).to.not.have.property("file");
      expect(uploadStub.firstCall.args[1]).to.equal(SIGNED_UPLOAD_URI);
      expect(uploadStub.firstCall.args[2]).to.deep.equal({
        "x-goog-content-length-range": "0,52428800",
      });
      expect(uploadStub.firstCall.args[3]).to.be.true;
      expect(clientPatchStub.callCount).to.equal(1);
      expect(clientPatchStub.firstCall.args[0]).to.match(
        /^projects\/test-project\/locations\/global\/mappingFiles\/\w+$/,
      );
      expect(clientPatchStub.firstCall.args[1] as unknown).to.deep.equal({
        name: expectedName,
        appId: "1:12345:web:abc",
        version: "1.0.0",
        obfuscatedFilePath: "/path/to/file.js",
        fileUri: TENANT_FILE_URI,
      });
      expect(clientPatchStub.firstCall.args[2]).to.deep.equal({
        queryParams: { allowMissing: "true" },
      });
    });

    it("should archive, upload to bucket, and register a source map when bucketName is provided", async () => {
      const request = mockUploadRequest({
        mappingFile: "/mock-root/path/to/file.js.map",
        obfuscatedFilePath: "path/to/file.js",
        bucketName: "test-bucket",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
        }),
      });

      const result = await uploadMap(request);

      const expectedUid = utils.murmurHashV3("path/to/file.js");
      const expectedName = `projects/test-project/locations/global/mappingFiles/${expectedUid}`;

      expect(result).to.be.true;
      expect(clientPostStub.callCount).to.equal(0);
      expect(uploadStub.callCount).to.equal(0);
      expect(uploadObjectStub.callCount).to.equal(1);
      const uploadArg = uploadObjectStub.firstCall.args[0] as { file: string };
      expect(uploadArg.file).to.equal("1:12345:web:abc-1.0.0-path-to-file.js.zip");
      expect(uploadObjectStub.firstCall.args[1]).to.equal("test-bucket");
      expect(clientPatchStub.callCount).to.equal(1);
      expect(clientPatchStub.firstCall.args[1] as unknown).to.deep.equal({
        name: expectedName,
        appId: "1:12345:web:abc",
        version: "1.0.0",
        obfuscatedFilePath: "/path/to/file.js",
        fileUri: "gs://test-bucket/1:12345:web:abc-1.0.0-path-to-file.js.zip",
      });
    });

    it("should register a source map using the specified location", async () => {
      const request = mockUploadRequest({
        mappingFile: "/mock-root/path/to/file.js.map",
        obfuscatedFilePath: "path/to/file.js",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
          location: "us-central1",
        }),
      });

      const result = await uploadMap(request);

      const expectedUid = utils.murmurHashV3("path/to/file.js");
      const expectedName = `projects/test-project/locations/us-central1/mappingFiles/${expectedUid}`;

      expect(result).to.be.true;
      expect(clientPostStub.callCount).to.equal(1);
      expect(clientPostStub.firstCall.args).to.deep.equal([
        "/projects/test-project/locations/us-central1/mappingFiles:generateUploadUri",
        {},
      ]);
      expect(clientPatchStub.callCount).to.equal(1);
      expect(clientPatchStub.firstCall.args[0]).to.equal(expectedName);
      expect(clientPatchStub.firstCall.args[1] as unknown).to.deep.equal({
        name: expectedName,
        appId: "1:12345:web:abc",
        version: "1.0.0",
        obfuscatedFilePath: "/path/to/file.js",
        fileUri: TENANT_FILE_URI,
      });
    });

    it("should use the specified location for list, delete, and retry on 400 already exists error", async () => {
      const legacyName = "projects/test-project/locations/us-central1/mappingFiles/legacy-uid-999";
      const clientGetStub = sandbox.stub(Client.prototype, "get").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {
          mappingFiles: [
            {
              name: legacyName,
              obfuscatedFilePath: "/path/to/file.js",
            },
          ],
        },
      } as unknown as ClientResponse<unknown>);
      const clientDeleteStub = sandbox.stub(Client.prototype, "delete").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);

      clientPatchStub.onFirstCall().rejects(
        new FirebaseError("A mapping file with this file name already exists.", {
          status: 400,
        }),
      );
      clientPatchStub.onSecondCall().resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);

      const request = mockUploadRequest({
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          location: "us-central1",
        }),
      });
      const result = await uploadMap(request);

      const expectedUid = utils.murmurHashV3("path/to/file.js");
      const expectedName = `projects/test-project/locations/us-central1/mappingFiles/${expectedUid}`;

      expect(result).to.be.true;
      expect(clientGetStub.firstCall.args).to.deep.equal([
        "projects/test-project/locations/us-central1/mappingFiles",
        { queryParams: {} },
      ]);
      expect(clientDeleteStub.firstCall.args[0]).to.equal(legacyName);
      expect(clientPatchStub.secondCall.args[0]).to.equal(expectedName);
    });
    it("should generate the same mappingFile UID across different appVersions for the same obfuscatedPath", async () => {
      clientPostStub
        .onFirstCall()
        .resolves({
          status: 200,
          response: {} as unknown as ClientResponse<unknown>["response"],
          body: {
            uploadUri: SIGNED_UPLOAD_URI,
            fileUri: "gs://tenant-bucket/unverified/v1.zip",
          },
        } as unknown as ClientResponse<unknown>)
        .onSecondCall()
        .resolves({
          status: 200,
          response: {} as unknown as ClientResponse<unknown>["response"],
          body: {
            uploadUri: SIGNED_UPLOAD_URI,
            fileUri: "gs://tenant-bucket/unverified/v2.zip",
          },
        } as unknown as ClientResponse<unknown>);

      const requestV1 = mockUploadRequest({
        mappingFile: "/mock-root/path/to/file.js.map",
        obfuscatedFilePath: "path/to/file.js",
        appVersion: "1.0.0",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
        }),
      });
      const requestV2 = mockUploadRequest({
        mappingFile: "/mock-root/path/to/file.js.map",
        obfuscatedFilePath: "path/to/file.js",
        appVersion: "2.0.0",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
        }),
      });

      await uploadMap(requestV1);
      await uploadMap(requestV2);

      const expectedUid = utils.murmurHashV3("path/to/file.js");
      const expectedName = `projects/test-project/locations/global/mappingFiles/${expectedUid}`;

      expect(clientPatchStub.callCount).to.equal(2);
      expect(clientPatchStub.firstCall.args[0]).to.equal(expectedName);
      expect(clientPatchStub.secondCall.args[0]).to.equal(expectedName);
      expect((clientPatchStub.firstCall.args[1] as { fileUri: string }).fileUri).to.equal(
        "gs://tenant-bucket/unverified/v1.zip",
      );
      expect((clientPatchStub.secondCall.args[1] as { fileUri: string }).fileUri).to.equal(
        "gs://tenant-bucket/unverified/v2.zip",
      );
    });

    it("should normalize Next.js paths and ignore dev segments in obfuscated path", async () => {
      const request = mockUploadRequest({
        mappingFile: "/mock-root/path/to/file.js.map",
        obfuscatedFilePath: "path/to/.next/dev/file.js",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
        }),
      });

      const result = await uploadMap(request);

      expect(result).to.be.true;
      const patchArg = clientPatchStub.firstCall.args[1] as {
        obfuscatedFilePath: string;
        fileUri: string;
      };
      expect(patchArg.obfuscatedFilePath).to.equal("/path/to/_next/file.js");
      expect(patchArg.fileUri).to.equal(TENANT_FILE_URI);
    });

    it("should strip Angular browser build directory prefix from obfuscatedFilePath", async () => {
      const request = mockUploadRequest({
        mappingFile: "/mock-root/dist/apps/ecp/browser/chunk-GNZJHBSG.js.map",
        obfuscatedFilePath: path.join("apps", "ecp", "browser", "chunk-GNZJHBSG.js"),
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
        }),
      });

      const result = await uploadMap(request);

      expect(result).to.be.true;
      const patchArg = clientPatchStub.firstCall.args[1] as {
        obfuscatedFilePath: string;
        fileUri: string;
      };
      expect(patchArg.obfuscatedFilePath).to.equal("/chunk-GNZJHBSG.js");
      expect(patchArg.fileUri).to.equal(TENANT_FILE_URI);
    });

    it("should return false and log a warning when generateUploadUri fails with attemptsRemaining === 0", async () => {
      clientPostStub.rejects(new Error("generateUploadUri failed"));
      const request = mockUploadRequest();

      const result = await uploadMap(request, 0);

      expect(result).to.be.false;
      expect(uploadStub.callCount).to.equal(0);
      expect(clientPatchStub.callCount).to.equal(0);
      expect(logLabeledWarningStub.callCount).to.equal(1);
      expect(logLabeledWarningStub.firstCall.args[1]).to.contain("Failed to upload mapping file");
    });

    it("should fail and clean up without uploading when archived file exceeds 50 MiB", async () => {
      sandbox.stub(fs.promises, "stat").resolves({ size: 52428801 } as fs.Stats);
      const request = mockUploadRequest();

      const result = await uploadMap(request, 0);

      expect(result).to.be.false;
      expect(clientPostStub.callCount).to.equal(0);
      expect(uploadStub.callCount).to.equal(0);
      expect(logLabeledWarningStub.callCount).to.equal(1);
      expect(logLabeledWarningStub.firstCall.args[1]).to.contain("exceeds maximum upload size");
    });

    it("should return false and log a warning when upload fails with attemptsRemaining === 0", async () => {
      uploadStub.rejects(new Error("upload failed"));
      const request = mockUploadRequest();

      const result = await uploadMap(request, 0);

      expect(result).to.be.false;
      expect(logLabeledWarningStub.callCount).to.equal(1);
      expect(logLabeledWarningStub.firstCall.args[1]).to.contain("Failed to upload mapping file");
    });

    it("should return false and not log a warning when upload fails with attemptsRemaining > 0", async () => {
      uploadStub.rejects(new Error("upload failed"));
      const request = mockUploadRequest();

      const result = await uploadMap(request, 1);

      expect(result).to.be.false;
      expect(logLabeledWarningStub.callCount).to.equal(0);
    });

    it("should return false and log a warning when registerSourceMap fails with general error", async () => {
      clientPatchStub.rejects(new Error("registration failed"));
      const request = mockUploadRequest();

      const result = await uploadMap(request, 0);

      expect(result).to.be.false;
      expect(logLabeledWarningStub.callCount).to.equal(1);
      expect(logLabeledWarningStub.firstCall.args[1]).to.contain("Failed to register source map");
    });

    it("should return true and ignore 409 status errors from registerSourceMap", async () => {
      clientPatchStub.rejects(new FirebaseError("already exists", { status: 409 }));
      const request = mockUploadRequest();

      const result = await uploadMap(request);

      expect(result).to.be.true;
      expect(logLabeledWarningStub.callCount).to.equal(0);
    });

    it("should look up existing mapping by obfuscatedFilePath, delete its old UID, and re-register on 400 already exists error", async () => {
      const legacyName = "projects/test-project/locations/global/mappingFiles/legacy-uid-999";
      const clientGetStub = sandbox.stub(Client.prototype, "get");
      clientGetStub.onFirstCall().resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {
          mappingFiles: [
            {
              name: "projects/test-project/locations/global/mappingFiles/other-uid",
              obfuscatedFilePath: "/other.js",
            },
          ],
          nextPageToken: "page-2",
        },
      } as unknown as ClientResponse<unknown>);
      clientGetStub.onSecondCall().resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {
          mappingFiles: [
            {
              name: legacyName,
              obfuscatedFilePath: "/path/to/file.js",
            },
          ],
        },
      } as unknown as ClientResponse<unknown>);

      const clientDeleteStub = sandbox.stub(Client.prototype, "delete").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);

      clientPatchStub
        .onFirstCall()
        .rejects(
          new FirebaseError(
            "Request to https://firebasetelemetryadmin.googleapis.com/v1alpha/projects/test-project/locations/global/mappingFiles/123 had HTTP Error: 400, com.google.apps.framework.request.BadRequestException: A mapping file with this file name already exists.",
            { status: 400 },
          ),
        );
      clientPatchStub.onSecondCall().resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);

      const request = mockUploadRequest();
      const result = await uploadMap(request);

      const expectedUid = utils.murmurHashV3("path/to/file.js");
      const expectedName = `projects/test-project/locations/global/mappingFiles/${expectedUid}`;

      expect(result).to.be.true;
      expect(clientGetStub.callCount).to.equal(2);
      expect(clientGetStub.firstCall.args).to.deep.equal([
        "projects/test-project/locations/global/mappingFiles",
        { queryParams: {} },
      ]);
      expect(clientGetStub.secondCall.args).to.deep.equal([
        "projects/test-project/locations/global/mappingFiles",
        { queryParams: { pageToken: "page-2" } },
      ]);
      expect(clientDeleteStub.callCount).to.equal(1);
      expect(clientDeleteStub.firstCall.args[0]).to.equal(legacyName);
      expect(clientPatchStub.callCount).to.equal(2);
      expect(clientPatchStub.secondCall.args[0]).to.equal(expectedName);
      expect(clientPatchStub.secondCall.args[2]).to.deep.equal({
        queryParams: { allowMissing: "true" },
      });
      expect(logLabeledWarningStub.callCount).to.equal(0);
    });

    it("should fall back to deleting sourceMap.name when ListMappingFiles returns no match on 400 already exists error", async () => {
      const clientGetStub = sandbox.stub(Client.prototype, "get").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: { mappingFiles: [] },
      } as unknown as ClientResponse<unknown>);
      const clientDeleteStub = sandbox.stub(Client.prototype, "delete").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);

      clientPatchStub.onFirstCall().rejects(
        new FirebaseError("HTTP Error: 400, Bad Request", {
          status: 400,
          context: {
            body: {
              error: {
                message: "A mapping file with this file name already exists.",
              },
            },
          },
        }),
      );
      clientPatchStub.onSecondCall().resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);

      const request = mockUploadRequest();
      const result = await uploadMap(request);

      const expectedUid = utils.murmurHashV3("path/to/file.js");
      const expectedName = `projects/test-project/locations/global/mappingFiles/${expectedUid}`;

      expect(result).to.be.true;
      expect(clientGetStub.callCount).to.equal(1);
      expect(clientPatchStub.callCount).to.equal(2);
      expect(clientDeleteStub.callCount).to.equal(1);
      expect(clientDeleteStub.firstCall.args[0]).to.equal(expectedName);
      expect(clientPatchStub.secondCall.args[0]).to.equal(expectedName);
      expect(clientPatchStub.secondCall.args[2]).to.deep.equal({
        queryParams: { allowMissing: "true" },
      });
      expect(logLabeledWarningStub.callCount).to.equal(0);
    });

    it("should not delete and should fail when registerSourceMap fails with unrelated 400 error", async () => {
      const clientDeleteStub = sandbox.stub(Client.prototype, "delete");
      clientPatchStub.rejects(
        new FirebaseError("HTTP Error: 400, Invalid argument", { status: 400 }),
      );

      const request = mockUploadRequest();
      const result = await uploadMap(request, 0);

      expect(result).to.be.false;
      expect(clientPatchStub.callCount).to.equal(1);
      expect(clientDeleteStub.callCount).to.equal(0);
      expect(logLabeledWarningStub.callCount).to.equal(1);
    });

    it("should fail and log warning when delete or re-registration fails after 400 already exists error", async () => {
      sandbox.stub(Client.prototype, "get").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: { mappingFiles: [] },
      } as unknown as ClientResponse<unknown>);
      const clientDeleteStub = sandbox
        .stub(Client.prototype, "delete")
        .rejects(new FirebaseError("HTTP Error: 500, Internal error", { status: 500 }));

      clientPatchStub
        .onFirstCall()
        .rejects(
          new FirebaseError(
            "com.google.apps.framework.request.BadRequestException: A mapping file with this file name already exists.",
            { status: 400 },
          ),
        );

      const request = mockUploadRequest();
      const result = await uploadMap(request, 0);

      expect(result).to.be.false;
      expect(clientPatchStub.callCount).to.equal(1);
      expect(clientDeleteStub.callCount).to.equal(1);
      expect(logLabeledWarningStub.callCount).to.equal(1);
      expect(logLabeledWarningStub.firstCall.args[1]).to.contain("Failed to register source map");
    });
  });

  describe("uploadSourceMaps", () => {
    const SIGNED_UPLOAD_URI =
      "https://storage.googleapis.com/tenant-bucket/unverified/mock-uuid.zip?X-Goog-Signature=sig";
    const TENANT_FILE_URI = "gs://tenant-bucket/unverified/mock-uuid.zip";

    let archiveFileStub: sinon.SinonStub;
    let clientPostStub: sinon.SinonStub;
    let uploadStub: sinon.SinonStub;
    let clientPatchStub: sinon.SinonStub;
    let logLabeledWarningStub: sinon.SinonStub;
    const tempFiles: tmp.FileResult[] = [];

    beforeEach(() => {
      archiveFileStub = sandbox.stub(archiver, "archiveFile").callsFake((filePath: string) => {
        const tmpFile = tmp.fileSync({
          prefix: `${path.basename(filePath)}-`,
          postfix: ".zip",
        });
        fs.writeFileSync(tmpFile.name, "dummy-content");
        tempFiles.push(tmpFile);
        return Promise.resolve(tmpFile.name);
      });

      clientPostStub = sandbox.stub(Client.prototype, "post").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {
          uploadUri: SIGNED_UPLOAD_URI,
          fileUri: TENANT_FILE_URI,
        },
      } as unknown as ClientResponse<unknown>);

      uploadStub = sandbox.stub(gcs, "upload").resolves({
        generation: "123",
      });

      clientPatchStub = sandbox.stub(Client.prototype, "patch").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);
      logLabeledWarningStub = sandbox.stub(utils, "logLabeledWarning");
    });

    afterEach(() => {
      for (const file of tempFiles) {
        try {
          file.removeCallback();
        } catch {
          // ignore
        }
      }
      tempFiles.length = 0;
    });

    it("should upload multiple source maps in parallel successfully", async () => {
      const mappings = [
        { mapFilePath: "/mock-root/file1.js.map", obfuscatedFilePath: "file1.js" },
        { mapFilePath: "/mock-root/file2.js.map", obfuscatedFilePath: "file2.js" },
      ];
      const request = {
        projectId: "test-project",
        appVersion: "1.0.0",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
        }),
      };

      const result = await uploadSourceMaps(mappings, request);

      expect(result).to.deep.equal({
        successCount: 2,
        failedFiles: [],
      });
      expect(archiveFileStub.callCount).to.equal(2);
      expect(clientPostStub.callCount).to.equal(2);
      expect(uploadStub.callCount).to.equal(2);
      expect(clientPatchStub.callCount).to.equal(2);
    });

    it("should retry once on failure if wait step succeeds", async () => {
      const mappings = [{ mapFilePath: "/mock-root/file1.js.map", obfuscatedFilePath: "file1.js" }];
      const request = {
        projectId: "test-project",
        appVersion: "1.0.0",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
          retryDelay: 1,
        }),
      };

      uploadStub.onFirstCall().rejects(new Error("transient upload error"));
      uploadStub.onSecondCall().resolves({
        generation: "123",
      });

      const result = await uploadSourceMaps(mappings, request);

      expect(result).to.deep.equal({
        successCount: 1,
        failedFiles: [],
      });
      expect(archiveFileStub.callCount).to.equal(2);
      expect(clientPostStub.callCount).to.equal(2);
      expect(uploadStub.callCount).to.equal(2);
      expect(clientPatchStub.callCount).to.equal(1);
      expect(logLabeledWarningStub.callCount).to.equal(0);
    });

    it("should track failed files if retry attempt also fails", async () => {
      const mappings = [
        { mapFilePath: "/mock-root/file1.js.map", obfuscatedFilePath: "file1.js" },
        { mapFilePath: "/mock-root/file2.js.map", obfuscatedFilePath: "file2.js" },
      ];
      const request = {
        projectId: "test-project",
        appVersion: "1.0.0",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
          retryDelay: 1,
        }),
      };

      uploadStub.callsFake((source: { stream: fs.ReadStream }) => {
        if (String(source.stream.path).includes("file2.js")) {
          return Promise.reject(new Error("permanent upload error"));
        }
        return Promise.resolve({
          generation: "123",
        });
      });

      const result = await uploadSourceMaps(mappings, request);

      expect(result).to.deep.equal({
        successCount: 1,
        failedFiles: ["/mock-root/file2.js.map"],
      });
      expect(archiveFileStub.callCount).to.equal(3);
      expect(clientPatchStub.callCount).to.equal(1);
      expect(logLabeledWarningStub.callCount).to.equal(1);
    });

    it("should share a single ListMappingFiles request across concurrent 400 errors", async () => {
      const mappings = [
        { mapFilePath: "/mock-root/file1.js.map", obfuscatedFilePath: "file1.js" },
        { mapFilePath: "/mock-root/file2.js.map", obfuscatedFilePath: "file2.js" },
      ];
      const request = {
        projectId: "test-project",
        appVersion: "1.0.0",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
        }),
      };

      const clientGetStub = sandbox.stub(Client.prototype, "get").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {
          mappingFiles: [
            {
              name: "projects/test-project/locations/global/mappingFiles/legacy-uid-1",
              obfuscatedFilePath: "/file1.js",
            },
            {
              name: "projects/test-project/locations/global/mappingFiles/legacy-uid-2",
              obfuscatedFilePath: "/file2.js",
            },
          ],
        },
      } as unknown as ClientResponse<unknown>);

      const clientDeleteStub = sandbox.stub(Client.prototype, "delete").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);

      const seenPaths = new Set<string>();
      clientPatchStub.callsFake((_name: string, body: SourceMap) => {
        if (!seenPaths.has(body.obfuscatedFilePath)) {
          seenPaths.add(body.obfuscatedFilePath);
          return Promise.reject(
            new FirebaseError("A mapping file with this file name already exists.", {
              status: 400,
            }),
          );
        }
        return Promise.resolve({
          status: 200,
          response: {} as unknown as ClientResponse<unknown>["response"],
          body: {},
        } as unknown as ClientResponse<unknown>);
      });

      const result = await uploadSourceMaps(mappings, request);

      expect(result).to.deep.equal({
        successCount: 2,
        failedFiles: [],
      });
      expect(clientGetStub.callCount).to.equal(1);
      expect(clientDeleteStub.callCount).to.equal(2);
      expect(
        clientDeleteStub
          .getCalls()
          .map((call) => call.args[0])
          .sort(),
      ).to.deep.equal([
        "projects/test-project/locations/global/mappingFiles/legacy-uid-1",
        "projects/test-project/locations/global/mappingFiles/legacy-uid-2",
      ]);
      expect(clientPatchStub.callCount).to.equal(4);
    });

    it("should evict cached ListMappingFiles promise on error so retry can succeed", async () => {
      const mappings = [{ mapFilePath: "/mock-root/file1.js.map", obfuscatedFilePath: "file1.js" }];
      const request = {
        projectId: "test-project",
        appVersion: "1.0.0",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          projectRoot: "/mock-root",
          retryDelay: 1,
        }),
      };

      const clientGetStub = sandbox.stub(Client.prototype, "get");
      clientGetStub
        .onFirstCall()
        .rejects(new FirebaseError("HTTP Error: 503, Unavailable", { status: 503 }));
      clientGetStub.onSecondCall().resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {
          mappingFiles: [
            {
              name: "projects/test-project/locations/global/mappingFiles/legacy-uid-1",
              obfuscatedFilePath: "/file1.js",
            },
          ],
        },
      } as unknown as ClientResponse<unknown>);

      const clientDeleteStub = sandbox.stub(Client.prototype, "delete").resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);

      clientPatchStub.onFirstCall().rejects(
        new FirebaseError("A mapping file with this file name already exists.", {
          status: 400,
        }),
      );
      clientPatchStub.onSecondCall().rejects(
        new FirebaseError("A mapping file with this file name already exists.", {
          status: 400,
        }),
      );
      clientPatchStub.onThirdCall().resolves({
        status: 200,
        response: {} as unknown as ClientResponse<unknown>["response"],
        body: {},
      } as unknown as ClientResponse<unknown>);

      const result = await uploadSourceMaps(mappings, request);

      expect(result).to.deep.equal({
        successCount: 1,
        failedFiles: [],
      });
      expect(clientGetStub.callCount).to.equal(2);
      expect(clientDeleteStub.callCount).to.equal(1);
      expect(clientDeleteStub.firstCall.args[0]).to.equal(
        "projects/test-project/locations/global/mappingFiles/legacy-uid-1",
      );
      expect(clientPatchStub.callCount).to.equal(3);
    });

    it("should delete successfully uploaded map files when clean option is true", async () => {
      const map1 = tmp.fileSync({ postfix: ".js.map" });
      const map2 = tmp.fileSync({ postfix: ".js.map" });
      fs.writeFileSync(map1.name, "{}");
      fs.writeFileSync(map2.name, "{}");
      tempFiles.push(map1, map2);

      const mappings = [
        { mapFilePath: map1.name, obfuscatedFilePath: "file1.js" },
        { mapFilePath: map2.name, obfuscatedFilePath: "file2.js" },
      ];
      const request = {
        projectId: "test-project",
        appVersion: "1.0.0",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          clean: true,
        }),
      };

      const result = await uploadSourceMaps(mappings, request);

      expect(result).to.deep.equal({
        successCount: 2,
        failedFiles: [],
      });
      expect(fs.existsSync(map1.name)).to.be.false;
      expect(fs.existsSync(map2.name)).to.be.false;
    });

    it("should only delete successfully uploaded map files and preserve failed map files when clean option is true", async () => {
      const map1 = tmp.fileSync({ postfix: ".js.map" });
      const map2 = tmp.fileSync({ postfix: ".js.map" });
      fs.writeFileSync(map1.name, "{}");
      fs.writeFileSync(map2.name, "{}");
      tempFiles.push(map1, map2);

      const mappings = [
        { mapFilePath: map1.name, obfuscatedFilePath: "file1.js" },
        { mapFilePath: map2.name, obfuscatedFilePath: "file2.js" },
      ];
      const request = {
        projectId: "test-project",
        appVersion: "1.0.0",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
          clean: true,
          retryDelay: 1,
        }),
      };

      uploadStub.callsFake((source: { stream: fs.ReadStream }) => {
        if (String(source.stream.path).includes(path.basename(map2.name))) {
          return Promise.reject(new Error("permanent upload error"));
        }
        return Promise.resolve({
          generation: "123",
        });
      });

      const result = await uploadSourceMaps(mappings, request);

      expect(result).to.deep.equal({
        successCount: 1,
        failedFiles: [map2.name],
      });
      expect(fs.existsSync(map1.name)).to.be.false;
      expect(fs.existsSync(map2.name)).to.be.true;
    });

    it("should not delete uploaded map files when clean option is false or omitted", async () => {
      const map1 = tmp.fileSync({ postfix: ".js.map" });
      fs.writeFileSync(map1.name, "{}");
      tempFiles.push(map1);

      const mappings = [{ mapFilePath: map1.name, obfuscatedFilePath: "file1.js" }];
      const request = {
        projectId: "test-project",
        appVersion: "1.0.0",
        options: mockCommandOptions({
          app: "1:12345:web:abc",
        }),
      };

      const result = await uploadSourceMaps(mappings, request);

      expect(result).to.deep.equal({
        successCount: 1,
        failedFiles: [],
      });
      expect(fs.existsSync(map1.name)).to.be.true;
    });
  });
});
