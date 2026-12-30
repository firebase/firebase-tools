import { expect } from "chai";
import * as sinon from "sinon";
import * as fs from "fs";
import * as zlib from "zlib";
import { Uploader } from "./uploader";
import { Client } from "../../apiv2";
import * as hashcache from "./hashcache";
import { PassThrough, Readable } from "stream";

describe("deploy/hosting/uploader", () => {
  let clientPostStub: sinon.SinonStub;
  let clientRequestStub: sinon.SinonStub;

  class MockQueue<T> {
    public handler: (item: T) => Promise<void>;
    private promises: Promise<void>[] = [];
    constructor(options: { handler: (item: T) => Promise<void> }) {
      this.handler = options.handler;
    }
    add(item: T) {
      const p = this.handler(item);
      this.promises.push(p);
    }
    process() {
      // do nothing
    }
    async wait() {
      await Promise.all(this.promises);
      return Promise.resolve();
    }
    close() {
      // do nothing
    }
    stats() {
      return { total: 0, complete: 0, cursor: 0 };
    }
  }

  beforeEach(() => {
    sinon.stub(fs, "statSync");
    sinon.stub(fs, "createReadStream");
    sinon.stub(zlib, "createGzip");
    clientPostStub = sinon.stub(Client.prototype, "post");
    clientRequestStub = sinon.stub(Client.prototype, "request");
    sinon.stub(hashcache, "load").returns(new Map());
    sinon.stub(hashcache, "dump");
  });

  afterEach(() => {
    sinon.restore();
  });

  it("should initialize correctly", () => {
    const uploader = new Uploader({
      version: "v1",
      projectRoot: "root",
      files: ["file1.txt"],
      public: "public",
    });
    expect(uploader).to.be.instanceOf(Uploader);
  });

  it("should hash files and populate version", async () => {
    const uploader = new Uploader({
      version: "v1",
      projectRoot: "root",
      files: ["file1.txt", "file2.txt"],
      public: "public",
    });
    (uploader as any).hashQueue = new MockQueue({
      handler: (uploader as any).hashHandler.bind(uploader),
    });
    (uploader as any).populateQueue = new MockQueue({
      handler: (uploader as any).populateHandler.bind(uploader),
    });
    (uploader as any).uploadQueue = new MockQueue({
      handler: (uploader as any).uploadHandler.bind(uploader),
    });

    (fs.statSync as sinon.SinonStub).returns({ mtime: new Date(), size: 100 });

    // Mock stream for file1.txt
    const mockStream1 = new Readable({
      read() {
        this.push(Buffer.from("hash1"));
        this.push(null);
      },
    });
    // Mock stream for file2.txt
    const mockStream2 = new Readable({
      read() {
        this.push(Buffer.from("hash2"));
        this.push(null);
      },
    });

    (zlib.createGzip as sinon.SinonStub).callsFake(() => new PassThrough());
    (fs.createReadStream as sinon.SinonStub).callsFake((filePath: string) => {
      if (filePath.includes("file1.txt")) {
        return mockStream1;
      }
      if (filePath.includes("file2.txt")) {
        return mockStream2;
      }
      return new PassThrough();
    });

    clientPostStub.resolves({
      body: {
        uploadUrl: "https://upload.url",
        uploadRequiredHashes: [
          "af316ecb91a8ee7ae99210702b2d4758f30cdde3bf61e3d8e787d74681f90a6e", // hash for "hash1"
          "e7bf382f6e5915b3f88619b866223ebf1d51c4c5321cccde2e9ff700a3259086", // hash for "hash2"
        ],
      },
    });
    clientRequestStub.resolves({ status: 200, response: { text: sinon.stub().resolves("") } });

    await uploader.start();

    expect(clientPostStub.calledWithMatch(/\/v1:populateFiles/)).to.be.true;
    expect(clientPostStub.firstCall.args[1].files).to.have.property("/file1.txt");
    expect(clientPostStub.firstCall.args[1].files).to.have.property("/file2.txt");
    expect(clientRequestStub.calledTwice).to.be.true;
  });

  it("should handle error response when uploading a file fails", async () => {
    const uploader = new Uploader({
      version: "v1",
      projectRoot: "root",
      files: ["file1.txt"],
      public: "public",
    });
    (uploader as any).uploadClient = new Client({ urlPrefix: "https://upload.url" });

    (uploader as any).hashMap = { "/file1.txt": "file1.txt" };

    (fs.createReadStream as sinon.SinonStub).returns(new PassThrough());
    (zlib.createGzip as sinon.SinonStub).returns(new PassThrough());

    const errStream = new Readable({
      read() {
        this.push(Buffer.from("Upload Failed Body"));
        this.push(null);
      },
    });
    clientRequestStub.resolves({ status: 500, body: errStream, response: { headers: new Map() } });

    await expect((uploader as any).uploadHandler("/file1.txt")).to.be.rejectedWith(
      Error,
      /Upload Failed Body/,
    );
  });

  it("should reject without an unhandled promise rejection when hashing fails", async () => {
    const uploader = new Uploader({
      version: "v1",
      projectRoot: "root",
      files: ["missing.txt"],
      public: "public",
    });

    const enoent = Object.assign(
      new Error("ENOENT: no such file or directory, stat 'missing.txt'"),
      {
        code: "ENOENT",
      },
    );
    (fs.statSync as sinon.SinonStub).throws(enoent);

    await expect(uploader.start()).to.be.rejectedWith(/missing\.txt/);
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("should surface an actionable FirebaseError when hashing encounters a broken symlink", async () => {
    const uploader = new Uploader({
      version: "v1",
      projectRoot: "root",
      files: ["scripts/symlink-file.js.map"],
      public: "public",
    });

    const enoent = Object.assign(
      new Error("ENOENT: no such file or directory, stat 'scripts/symlink-file.js.map'"),
      { code: "ENOENT" },
    );
    (fs.statSync as sinon.SinonStub).throws(enoent);
    const lstatStats = sinon.createStubInstance(fs.Stats);
    lstatStats.isSymbolicLink.returns(true);
    sinon.stub(fs, "lstatSync").returns(lstatStats);

    await expect(uploader.start()).to.be.rejectedWith(
      /Cannot deploy broken symlink 'scripts\/symlink-file\.js\.map'/,
    );
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("should reject without an unhandled promise rejection when populateFiles fails", async () => {
    const uploader = new Uploader({
      version: "v1",
      projectRoot: "root",
      files: ["file1.txt"],
      public: "public",
    });
    // Replace populateQueue with MockQueue so failure rejects immediately without retry backoff delays.
    (uploader as unknown as { populateQueue: MockQueue<Record<string, string>> }).populateQueue =
      new MockQueue({
        handler: async () => {
          throw new Error("populate failed");
        },
      });

    (fs.statSync as sinon.SinonStub).returns({ mtime: new Date(), size: 100 });
    (zlib.createGzip as sinon.SinonStub).callsFake(() => new PassThrough());
    (fs.createReadStream as sinon.SinonStub).callsFake(
      () =>
        new Readable({
          read() {
            this.push(Buffer.from("hash1"));
            this.push(null);
          },
        }),
    );

    await expect(uploader.start()).to.be.rejectedWith(/populate failed/);
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("should reject start() when hashcache.dump throws", async () => {
    const uploader = new Uploader({
      version: "v1",
      projectRoot: "root",
      files: ["file1.txt"],
      public: "public",
    });
    (uploader as any).hashQueue = new MockQueue({
      handler: (uploader as any).hashHandler.bind(uploader),
    });
    (uploader as any).populateQueue = new MockQueue({
      handler: (uploader as any).populateHandler.bind(uploader),
    });
    (uploader as any).uploadQueue = new MockQueue({
      handler: (uploader as any).uploadHandler.bind(uploader),
    });

    (fs.statSync as sinon.SinonStub).returns({ mtime: new Date(), size: 100 });
    (zlib.createGzip as sinon.SinonStub).callsFake(() => new PassThrough());
    (fs.createReadStream as sinon.SinonStub).returns(
      new Readable({
        read() {
          this.push(Buffer.from("hash1"));
          this.push(null);
        },
      }),
    );
    clientPostStub.resolves({
      body: {
        uploadUrl: "https://upload.url",
        uploadRequiredHashes: [],
      },
    });
    (hashcache.dump as sinon.SinonStub).throws(new Error("dump failed"));

    await expect(uploader.start()).to.be.rejectedWith("dump failed");
  });
});
