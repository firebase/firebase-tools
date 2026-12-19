import { expect } from "chai";
import type { Express } from "express";
import * as sinon from "sinon";
import * as supertest from "supertest";
import { FunctionsEmulator } from "./functionsEmulator";
import { EmulatorHub, EmulatorHubArgs } from "./hub";
import { HubExport } from "./hubExport";
import { EmulatorRegistry } from "./registry";
import { Emulators } from "./types";

describe("EmulatorHub", () => {
  let app: Express;
  let exportAll: sinon.SinonStub;
  let registryGet: sinon.SinonStub;

  beforeEach(async () => {
    exportAll = sinon.stub(HubExport.prototype, "exportAll").resolves();
    registryGet = sinon.stub(EmulatorRegistry, "get").returns(undefined);
    const hub = new EmulatorHub({
      projectId: "test-project",
      listen: [{ address: "127.0.0.1", port: 4400, family: "IPv4" }],
      listenForEmulator: {} as EmulatorHubArgs["listenForEmulator"],
    });
    app = await hub["createExpressApp"]();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe("PATH_EXPORT", () => {
    it("should reject external requests with 403 without exporting", async () => {
      const res = await supertest(app)
        .post(EmulatorHub.PATH_EXPORT)
        .set("origin", "http://malicious.example.com")
        .send({ path: "/tmp/export" });

      expect(res.status).to.equal(403);
      expect(res.body).to.deep.equal({
        message: "Export cannot be triggered by external callers.",
      });
      expect(exportAll).to.not.have.been.called;
    });
  });

  describe("PATH_CLEAR_DATA_CONNECT", () => {
    it("should reject external requests with 403 without clearing data", async () => {
      const res = await supertest(app)
        .post(EmulatorHub.PATH_CLEAR_DATA_CONNECT)
        .set("origin", "http://malicious.example.com");

      expect(res.status).to.equal(403);
      expect(res.body).to.deep.equal({
        message: "Clear SQL Connect cannot be triggered by external callers.",
      });
      expect(registryGet).to.not.have.been.called;
    });
  });

  describe("PATH_DISABLE_FUNCTIONS and PATH_ENABLE_FUNCTIONS", () => {
    it("returns 400 when the Functions emulator is not running", async () => {
      const disableRes = await supertest(app).put(EmulatorHub.PATH_DISABLE_FUNCTIONS);
      expect(disableRes.status).to.equal(400);

      const enableRes = await supertest(app).put(EmulatorHub.PATH_ENABLE_FUNCTIONS);
      expect(enableRes.status).to.equal(400);
    });

    it("calls disableBackgroundTriggers and enableBackgroundTriggers without reloadTriggers", async () => {
      const functionsEmu = sinon.createStubInstance(FunctionsEmulator);
      functionsEmu.disableBackgroundTriggers.resolves();
      functionsEmu.enableBackgroundTriggers.resolves();
      functionsEmu.reloadTriggers.resolves();
      registryGet.withArgs(Emulators.FUNCTIONS).returns(functionsEmu);

      const disableRes = await supertest(app).put(EmulatorHub.PATH_DISABLE_FUNCTIONS);
      expect(disableRes.status).to.equal(200);
      expect(disableRes.body).to.deep.equal({ enabled: false });
      expect(functionsEmu.disableBackgroundTriggers).to.have.been.calledOnce;

      const enableRes = await supertest(app).put(EmulatorHub.PATH_ENABLE_FUNCTIONS);
      expect(enableRes.status).to.equal(200);
      expect(enableRes.body).to.deep.equal({ enabled: true });
      expect(functionsEmu.enableBackgroundTriggers).to.have.been.calledOnce;
      expect(functionsEmu.reloadTriggers).to.not.have.been.called;
    });
  });
});
