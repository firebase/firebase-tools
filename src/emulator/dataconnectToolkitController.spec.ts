import { expect } from "chai";
import * as sinon from "sinon";

import { Config } from "../config";
import { DataConnectEmulator, DataConnectEmulatorArgs } from "./dataconnectEmulator";
import { DataConnectToolkitController } from "./dataconnectToolkitController";
import * as portUtils from "./portUtils";

describe("DataConnectToolkitController", () => {
  const sandbox = sinon.createSandbox();

  function argsFor(port: number): DataConnectEmulatorArgs {
    return {
      projectId: "toolkit",
      listen: [{ address: "localhost", port, family: "IPv4" }],
      config: new Config({}, { projectDir: "." }),
      configDir: "./dataconnect",
    } as DataConnectEmulatorArgs;
  }

  beforeEach(() => {
    sandbox.stub(DataConnectEmulator.prototype, "start").resolves();
    sandbox.stub(DataConnectEmulator.prototype, "stop").resolves();
    sandbox.stub(portUtils, "waitForPortUsed").resolves();
  });

  afterEach(async () => {
    await DataConnectToolkitController.stop();
    sandbox.restore();
  });

  it("can start again after it was stopped", async () => {
    await DataConnectToolkitController.start(argsFor(50001));
    await DataConnectToolkitController.stop();
    await DataConnectToolkitController.start(argsFor(50002));

    expect(DataConnectToolkitController.isRunning).to.equal(true);
    expect(DataConnectToolkitController.getUrl()).to.match(/:50002$/);
  });

  it("refuses to start while it is running", async () => {
    await DataConnectToolkitController.start(argsFor(50001));

    await expect(DataConnectToolkitController.start(argsFor(50002))).to.be.rejectedWith(
      "already running",
    );
  });
});
