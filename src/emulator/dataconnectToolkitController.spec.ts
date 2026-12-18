import { ChildProcess } from "child_process";
import { expect } from "chai";
import { EventEmitter } from "events";
import * as sinon from "sinon";

import { DataConnectToolkitController } from "./dataconnectToolkitController";
import { DataConnectEmulator, DataConnectEmulatorArgs } from "./dataconnectEmulator";
import * as downloadableEmulators from "./downloadableEmulators";
import * as portUtils from "./portUtils";
import { Emulators } from "./types";
import { Config } from "../config";

describe("DataConnectToolkitController", () => {
  const dummyArgs = (): DataConnectEmulatorArgs => ({
    projectId: "toolkit",
    listen: [{ address: "localhost", port: 50001, family: "IPv4" }],
    configDir: "./dataconnect",
    config: new Config({}),
    autoconnectToPostgres: false,
    enable_output_schema_extensions: true,
    enable_output_generated_sdk: true,
  });

  afterEach(() => {
    DataConnectToolkitController.instance = undefined;
    DataConnectToolkitController.isRunning = false;
    sinon.restore();
  });

  it("clears instance on stop so a subsequent start succeeds", async () => {
    const startStub = sinon.stub(DataConnectEmulator.prototype, "start").resolves();
    const stopStub = sinon.stub(DataConnectEmulator.prototype, "stop").resolves();
    sinon.stub(downloadableEmulators, "get").returns({
      name: Emulators.DATACONNECT,
      instance: null,
      stdout: null,
    });
    sinon.stub(portUtils, "waitForPortUsed").resolves();

    await DataConnectToolkitController.start(dummyArgs());
    expect(DataConnectToolkitController.isRunning).to.be.true;
    expect(DataConnectToolkitController.instance).to.not.be.undefined;

    await DataConnectToolkitController.stop();
    expect(DataConnectToolkitController.isRunning).to.be.false;
    expect(DataConnectToolkitController.instance).to.be.undefined;
    expect(() => DataConnectToolkitController.getUrl()).to.throw("is not running");

    await DataConnectToolkitController.start(dummyArgs());
    expect(startStub).to.have.been.calledTwice;
    expect(stopStub).to.have.been.calledOnce;
  });

  it("cleans up instance when start fails so retries can succeed", async () => {
    const startStub = sinon.stub(DataConnectEmulator.prototype, "start");
    startStub.onFirstCall().rejects(new Error("boom"));
    startStub.onSecondCall().resolves();
    sinon.stub(DataConnectEmulator.prototype, "stop").resolves();
    sinon.stub(downloadableEmulators, "get").returns({
      name: Emulators.DATACONNECT,
      instance: null,
      stdout: null,
    });
    sinon.stub(portUtils, "waitForPortUsed").resolves();

    await expect(DataConnectToolkitController.start(dummyArgs())).to.be.rejectedWith("boom");
    expect(DataConnectToolkitController.isRunning).to.be.false;
    expect(DataConnectToolkitController.instance).to.be.undefined;

    await DataConnectToolkitController.start(dummyArgs());
    expect(DataConnectToolkitController.isRunning).to.be.true;
  });

  it("fails fast if child exits during startup and clears running state on post-start crash", async () => {
    const fakeChild = new EventEmitter();
    sinon.stub(DataConnectEmulator.prototype, "start").resolves();
    sinon.stub(DataConnectEmulator.prototype, "stop").resolves();
    sinon.stub(downloadableEmulators, "get").returns({
      name: Emulators.DATACONNECT,
      instance: fakeChild as unknown as ChildProcess,
      stdout: null,
    });

    const waitStub = sinon.stub(portUtils, "waitForPortUsed");
    waitStub.onFirstCall().returns(new Promise(() => undefined));

    const startPromise = DataConnectToolkitController.start(dummyArgs());
    await Promise.resolve();
    fakeChild.emit("exit", 1, null);

    await expect(startPromise).to.be.rejectedWith("exited unexpectedly");
    expect(DataConnectToolkitController.isRunning).to.be.false;
    expect(DataConnectToolkitController.instance).to.be.undefined;

    waitStub.onSecondCall().resolves();
    await DataConnectToolkitController.start(dummyArgs());
    expect(DataConnectToolkitController.isRunning).to.be.true;

    fakeChild.emit("exit", 1, null);
    expect(DataConnectToolkitController.isRunning).to.be.false;
    expect(DataConnectToolkitController.instance).to.be.undefined;
  });
});
