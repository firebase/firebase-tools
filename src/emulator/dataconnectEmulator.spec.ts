import { expect } from "chai";
import * as sinon from "sinon";

import { getEventarcEmulatorAddress, toolkitSupportsEventarcTriggers } from "./dataconnectEmulator";
import { EventarcEmulator } from "./eventarcEmulator";
import { EmulatorRegistry } from "./registry";
import { Emulators } from "./types";
import * as experiments from "../experiments";

describe("dataconnectEmulator", () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    experiments.setEnabled("fsceventtriggers", null);
    sandbox.restore();
  });

  describe("getEventarcEmulatorAddress", () => {
    it("returns undefined when fsceventtriggers experiment is disabled", () => {
      experiments.setEnabled("fsceventtriggers", false);
      sandbox.stub(EmulatorRegistry, "isRunning").withArgs(Emulators.FUNCTIONS).returns(true);
      sandbox
        .stub(EmulatorRegistry, "get")
        .withArgs(Emulators.EVENTARC)
        .returns(new EventarcEmulator({ host: "127.0.0.1", port: 9299 }));

      expect(getEventarcEmulatorAddress()).to.be.undefined;
    });

    it("returns undefined when Functions emulator is not running", () => {
      experiments.setEnabled("fsceventtriggers", true);
      sandbox.stub(EmulatorRegistry, "isRunning").withArgs(Emulators.FUNCTIONS).returns(false);
      sandbox
        .stub(EmulatorRegistry, "get")
        .withArgs(Emulators.EVENTARC)
        .returns(new EventarcEmulator({ host: "127.0.0.1", port: 9299 }));

      expect(getEventarcEmulatorAddress()).to.be.undefined;
    });

    it("returns undefined when Eventarc emulator is not running", () => {
      experiments.setEnabled("fsceventtriggers", true);
      sandbox.stub(EmulatorRegistry, "isRunning").withArgs(Emulators.FUNCTIONS).returns(true);
      sandbox.stub(EmulatorRegistry, "get").withArgs(Emulators.EVENTARC).returns(undefined);

      expect(getEventarcEmulatorAddress()).to.be.undefined;
    });

    it("maps 0.0.0.0 wildcard host to 127.0.0.1", () => {
      experiments.setEnabled("fsceventtriggers", true);
      sandbox.stub(EmulatorRegistry, "isRunning").withArgs(Emulators.FUNCTIONS).returns(true);
      sandbox
        .stub(EmulatorRegistry, "get")
        .withArgs(Emulators.EVENTARC)
        .returns(new EventarcEmulator({ host: "0.0.0.0", port: 9299 }));

      expect(getEventarcEmulatorAddress()).to.equal("127.0.0.1:9299");
    });

    it("maps :: wildcard host to 127.0.0.1", () => {
      experiments.setEnabled("fsceventtriggers", true);
      sandbox.stub(EmulatorRegistry, "isRunning").withArgs(Emulators.FUNCTIONS).returns(true);
      sandbox
        .stub(EmulatorRegistry, "get")
        .withArgs(Emulators.EVENTARC)
        .returns(new EventarcEmulator({ host: "::", port: 9301 }));

      expect(getEventarcEmulatorAddress()).to.equal("127.0.0.1:9301");
    });

    it("preserves explicit host and port", () => {
      experiments.setEnabled("fsceventtriggers", true);
      sandbox.stub(EmulatorRegistry, "isRunning").withArgs(Emulators.FUNCTIONS).returns(true);
      sandbox
        .stub(EmulatorRegistry, "get")
        .withArgs(Emulators.EVENTARC)
        .returns(new EventarcEmulator({ host: "localhost", port: 9302 }));

      expect(getEventarcEmulatorAddress()).to.equal("localhost:9302");
    });

    it("wraps IPv6 literal hosts in brackets", () => {
      experiments.setEnabled("fsceventtriggers", true);
      sandbox.stub(EmulatorRegistry, "isRunning").withArgs(Emulators.FUNCTIONS).returns(true);
      sandbox
        .stub(EmulatorRegistry, "get")
        .withArgs(Emulators.EVENTARC)
        .returns(new EventarcEmulator({ host: "::1", port: 9303 }));

      expect(getEventarcEmulatorAddress()).to.equal("[::1]:9303");
    });
  });

  describe("toolkitSupportsEventarcTriggers", () => {
    it("rejects toolkit versions before 3.4.28", () => {
      expect(toolkitSupportsEventarcTriggers("3.4.27")).to.be.false;
      expect(toolkitSupportsEventarcTriggers("3.3.99")).to.be.false;
      expect(toolkitSupportsEventarcTriggers("2.9.0")).to.be.false;
    });

    it("accepts 3.4.28 and later", () => {
      expect(toolkitSupportsEventarcTriggers("3.4.28")).to.be.true;
      expect(toolkitSupportsEventarcTriggers("3.4.29")).to.be.true;
      expect(toolkitSupportsEventarcTriggers("3.5.0")).to.be.true;
      expect(toolkitSupportsEventarcTriggers("4.0.0")).to.be.true;
    });

    it("assumes unparseable versions are new enough", () => {
      expect(toolkitSupportsEventarcTriggers("local")).to.be.true;
      expect(toolkitSupportsEventarcTriggers("")).to.be.true;
    });
  });
});
