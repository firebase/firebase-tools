import { expect } from "chai";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as portfinder from "portfinder";
import * as sinon from "sinon";
import * as superstatic from "superstatic";
import * as supertest from "supertest";
import * as tcpPortUsed from "tcp-port-used";
import * as portUtils from "../emulator/portUtils";
import * as hostingConfig from "../hosting/config";
import * as implicitInit from "../hosting/implicitInit";
import * as hosting from "./hosting";
import * as requireHostingSite from "../requireHostingSite";
import * as utils from "../utils";
import { Writable } from "stream";

describe("hosting", () => {
  const sandbox = sinon.createSandbox();

  let checkListenableStub: sinon.SinonStub;
  let hostingConfigStub: sinon.SinonStub;
  let implicitInitStub: sinon.SinonStub;
  let requireHostingSiteStub: sinon.SinonStub;
  let superstaticStub: sinon.SinonStub;
  let createDestroyerStub: sinon.SinonStub;

  let superstaticServer: { on: sinon.SinonStub; listen: sinon.SinonStub };

  beforeEach(() => {
    checkListenableStub = sandbox.stub(portUtils, "checkListenable").resolves(true);
    hostingConfigStub = sandbox.stub(hostingConfig, "hostingConfig").returns([
      {
        site: "site-one",
        public: "public",
      },
    ]);
    implicitInitStub = sandbox.stub(implicitInit, "implicitInit").resolves({
      json: JSON.stringify({ hosting: {} }),
      js: "",
      emulatorsJs: "",
    } as any);
    requireHostingSiteStub = sandbox.stub(requireHostingSite, "requireHostingSite").resolves();

    superstaticServer = {
      on: sandbox.stub(),
      listen: sandbox.stub().callsFake((cb) => {
        if (cb) {
          cb();
        }
        return superstaticServer;
      }),
    };
    superstaticStub = sandbox.stub(superstatic, "server").returns(superstaticServer as any);
    createDestroyerStub = sandbox.stub(utils, "createDestroyer");
    sandbox.stub(Writable.prototype, "_write").resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("start", () => {
    it("should start a superstatic server with the correct config", async () => {
      const options = { port: 8080, host: "localhost" };
      await hosting.start(options);

      expect(superstaticStub).to.have.been.calledOnce;
      const superstaticConfig = superstaticStub.getCall(0).args[0];
      expect(superstaticConfig.port).to.equal(8080);
      expect(superstaticConfig.hostname).to.equal("localhost");
      expect(superstaticConfig.config.public).to.equal("public");
      expect(superstaticServer.listen).to.have.been.calledOnce;
    });

    it("should require a hosting site if not specified", async () => {
      const options = { port: 8080, host: "localhost" };
      await hosting.start(options);
      expect(requireHostingSiteStub).to.have.been.calledOnceWith(options);
    });

    it("should not require a hosting site if one is specified", async () => {
      const options = { port: 8080, host: "localhost", site: "my-site" };
      await hosting.start(options);
      expect(requireHostingSiteStub).to.not.have.been.called;
    });

    it("should find an available port", async () => {
      const options = { port: 8080, host: "localhost" };
      checkListenableStub
        .withArgs({ address: "localhost", port: 8080, family: "IPv6" })
        .resolves(false);
      checkListenableStub
        .withArgs({ address: "localhost", port: 8081, family: "IPv6" })
        .resolves(true);

      await hosting.start(options);

      expect(superstaticStub).to.have.been.calledOnce;
      const superstaticConfig = superstaticStub.getCall(0).args[0];
      expect(superstaticConfig.port).to.equal(8081);
    });

    it("should start multiple servers for multiple hosting configs", async () => {
      const options = { port: 8080, host: "localhost" };
      hostingConfigStub.returns([
        { site: "site-one", public: "public" },
        { site: "site-two", public: "public" },
      ]);

      await hosting.start(options);

      expect(superstaticStub).to.have.been.calledTwice;
      const port1 = superstaticStub.getCall(0).args[0].port;
      const port2 = superstaticStub.getCall(1).args[0].port;
      expect(port1).to.equal(8080);
      expect(port2).to.equal(8085);
      expect(implicitInitStub).to.have.been.calledTwice;
      expect(implicitInitStub.getCall(0).args[0]).to.include({ site: "site-one" });
      expect(implicitInitStub.getCall(1).args[0]).to.include({ site: "site-two" });
    });

    it("should resolve init.js per site using the resolved hosting config site", async () => {
      const options = { port: 8080, host: "localhost" };
      hostingConfigStub.returns([{ site: "custom-site", public: "public" }]);

      await hosting.start(options);

      expect(implicitInitStub).to.have.been.calledOnce;
      expect(implicitInitStub.getCall(0).args[0]).to.include({ site: "custom-site" });
    });

    it("should fall back to implicitInit projectId when requireHostingSite fails", async () => {
      const options: { port: number; host: string; site?: string } = {
        port: 8080,
        host: "localhost",
      };
      requireHostingSiteStub.rejects(new Error("no default site"));
      implicitInitStub.resolves({
        json: JSON.stringify({ projectId: "fallback-proj" }),
        js: "",
        emulatorsJs: "",
      });
      hostingConfigStub.returns([{ site: "fallback-proj", public: "public" }]);

      await hosting.start(options);

      expect(options.site).to.equal("fallback-proj");
      expect(implicitInitStub).to.have.been.calledOnce;
    });
  });

  describe("stop", () => {
    it("should call the destroyer if the server was started", async () => {
      const destroyer = sandbox.stub().resolves();
      createDestroyerStub.returns(destroyer);
      const options = { port: 8080, host: "localhost" };
      await hosting.start(options);
      await hosting.stop();
      expect(destroyer).to.have.been.calledOnce;
    });

    it("should do nothing if the server was not started", async () => {
      const destroyer = sandbox.stub().resolves();
      createDestroyerStub.returns(destroyer);
      await hosting.stop();
      expect(destroyer).to.not.have.been.called;
    });
  });

  describe("explicit configuration", () => {
    let originalCwd: string | undefined;
    let tempDir: string | undefined;

    beforeEach(() => {
      sandbox.restore();
      sandbox.stub(implicitInit, "implicitInit").resolves({
        json: JSON.stringify({ projectId: "demo-project" }),
        js: "",
        emulatorsJs: "",
      });
      sandbox.stub(requireHostingSite, "requireHostingSite").resolves();
      sandbox.stub(Writable.prototype, "_write").callsFake((_chunk, _encoding, cb) => cb());

      originalCwd = process.cwd();
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "firebase-hosting-explicit-config-"));
      fs.mkdirSync(path.join(tempDir, "public"));
      fs.writeFileSync(path.join(tempDir, "public", "index.html"), "explicit config");
      process.chdir(tempDir);
    });

    afterEach(async () => {
      try {
        await hosting.stop();
      } finally {
        if (originalCwd) {
          process.chdir(originalCwd);
          originalCwd = undefined;
        }
        if (tempDir) {
          fs.rmSync(tempDir, { recursive: true, force: true });
          tempDir = undefined;
        }
        sandbox.restore();
      }
    });

    for (const filename of ["firebase.json", "superstatic.json"]) {
      it(`should not inherit headers or rewrites from ${filename} in cwd`, async () => {
        if (!tempDir) {
          throw new Error("Expected tempDir to be initialized");
        }
        const diskHostingConfig = {
          public: "public",
          headers: [{ source: "**", headers: [{ key: "X-From-Disk", value: "leaked" }] }],
          rewrites: [{ source: "**", destination: "/index.html" }],
        };
        if (filename === "superstatic.json") {
          // detectProjectRoot() requires a firebase.json in the project root.
          fs.writeFileSync(
            path.join(tempDir, "firebase.json"),
            JSON.stringify({ hosting: { public: "public" } }),
          );
        }
        fs.writeFileSync(
          path.join(tempDir, filename),
          JSON.stringify(
            filename === "firebase.json" ? { hosting: diskHostingConfig } : diskHostingConfig,
          ),
        );

        const port = await portfinder.getPortPromise({ host: "127.0.0.1" });
        const { ports } = await hosting.start({
          host: "127.0.0.1",
          port,
          cwd: tempDir,
          projectRoot: tempDir,
          site: "test-site",
          config: {
            src: {
              hosting: {
                public: "public",
                redirects: [{ source: "/go", destination: "/index.html" }],
              },
            },
          },
          rc: { requireTarget: () => [] },
        });

        await tcpPortUsed.waitUntilUsedOnHost(ports[0], "127.0.0.1", 20, 5000);
        const client = supertest(`http://127.0.0.1:${ports[0]}`);

        const indexRes = await client.get("/index.html").expect(200, "explicit config");
        expect(indexRes.header).to.not.have.property("x-from-disk");

        await client.get("/go").expect(301).expect("Location", "/index.html");
        await client.get("/missing").expect(404);
      });
    }
  });
});
