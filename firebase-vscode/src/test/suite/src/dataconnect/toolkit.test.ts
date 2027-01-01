import * as assert from "assert";
import * as path from "path";
import { DataConnectToolkitController } from "../../../../../../src/emulator/dataconnectToolkitController";
import { Config } from "../../../../../../src/config";
import { firebaseConfig } from "../../../../core/config";
import { DataConnectToolkit } from "../../../../data-connect/toolkit";
import { ResultValue } from "../../../../result";
import { resetGlobals } from "../../../../utils/globals";
import { createTestBroker } from "../../../utils/broker";

suite("DataConnectToolkit", () => {
  const original = {
    start: DataConnectToolkitController.start,
    stop: DataConnectToolkitController.stop,
    getUrl: DataConnectToolkitController.getUrl,
  };
  const rootDir = path.resolve("workspace");
  const nestedDir = path.join(rootDir, "nested");
  let toolkit: DataConnectToolkit;
  let calls: string[];
  let failNextStart: boolean;
  let lastStop: Promise<void>;

  function select(projectDir: string) {
    firebaseConfig.value = new ResultValue(new Config({}, { projectDir }));
  }

  /** Waits until all the requested starts and stops are done. */
  async function settle() {
    await (toolkit as any).pendingSwitch;
  }

  setup(() => {
    calls = [];
    failNextStart = false;
    DataConnectToolkitController.start = async (args) => {
      assert.strictEqual(DataConnectToolkitController.isRunning, false);
      DataConnectToolkitController.isRunning = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (failNextStart) {
        failNextStart = false;
        throw new Error("start failed");
      }
      calls.push(`start ${args.config.path(args.configDir)}`);
    };
    DataConnectToolkitController.stop = () => {
      lastStop = new Promise((resolve) => setTimeout(resolve, 5)).then(() => {
        DataConnectToolkitController.isRunning = false;
        calls.push("stop");
      });
      return lastStop;
    };
    DataConnectToolkitController.getUrl = () => "http://localhost:0";
    firebaseConfig.value = undefined;
    toolkit = new DataConnectToolkit(createTestBroker());
    (toolkit as any).connectToToolkit = () => undefined;
  });

  teardown(async () => {
    toolkit.dispose();
    await settle();
    await lastStop;
    Object.assign(DataConnectToolkitController, original);
    DataConnectToolkitController.isRunning = false;
    resetGlobals();
  });

  const startRoot = `start ${path.join(rootDir, "dataconnect")}`;
  const startNested = `start ${path.join(nestedDir, "dataconnect")}`;

  test("restarts with the new config folder when another config is selected", async () => {
    select(rootDir);
    await settle();
    select(nestedDir);
    await settle();

    assert.deepStrictEqual(calls, [startRoot, "stop", startNested]);
  });

  test("keeps running when the selected config is reloaded", async () => {
    select(rootDir);
    await settle();
    select(rootDir);
    await settle();

    assert.deepStrictEqual(calls, [startRoot]);
  });

  test("ends on the last config when the selection changes during a start", async () => {
    select(rootDir);
    await new Promise((resolve) => setTimeout(resolve, 0));
    select(nestedDir);
    select(rootDir);
    select(nestedDir);
    await settle();

    assert.strictEqual(calls[calls.length - 1], startNested);
    assert.strictEqual(calls.filter((call) => call === startNested).length, 1);
  });

  test("can start with another config after a failed start", async () => {
    failNextStart = true;
    select(rootDir);
    await settle();
    select(nestedDir);
    await settle();

    assert.deepStrictEqual(calls, ["stop", startNested]);
  });
});
