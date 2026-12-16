import { expect } from "chai";
import * as sinon from "sinon";

import { getEventarcEmulatorAddress } from "./dataconnectEmulator";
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

  function stubRegistry(opts: { functionsRunning: boolean; eventarc?: EventarcEmulator }): void {
    sandbox
      .stub(EmulatorRegistry, "isRunning")
      .callsFake((emulator: Emulators) =>
        emulator === Emulators.FUNCTIONS
          ? opts.functionsRunning
          : emulator === Emulators.EVENTARC && !!opts.eventarc,
      );
    sandbox
      .stub(EmulatorRegistry, "get")
      .callsFake((emulator: Emulators) =>
        emulator === Emulators.EVENTARC ? opts.eventarc : undefined,
      );
  }

  describe("getEventarcEmulatorAddress", () => {
    it("returns undefined when fsceventtriggers experiment is disabled", () => {
      experiments.setEnabled("fsceventtriggers", false);
      stubRegistry({
        functionsRunning: true,
        eventarc: new EventarcEmulator({ host: "127.0.0.1", port: 9299 }),
      });

      expect(getEventarcEmulatorAddress()).to.be.undefined;
    });

    it("returns undefined when Functions emulator is not running", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({
        functionsRunning: false,
        eventarc: new EventarcEmulator({ host: "127.0.0.1", port: 9299 }),
      });

      expect(getEventarcEmulatorAddress()).to.be.undefined;
    });

    it("returns undefined when Eventarc emulator is not running", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({ functionsRunning: true });

      expect(getEventarcEmulatorAddress()).to.be.undefined;
    });

    it("maps 0.0.0.0 wildcard host to 127.0.0.1", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({
        functionsRunning: true,
        eventarc: new EventarcEmulator({ host: "0.0.0.0", port: 9299 }),
      });

      expect(getEventarcEmulatorAddress()).to.equal("127.0.0.1:9299");
    });

    it("maps :: wildcard host to bracketed ::1", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({
        functionsRunning: true,
        eventarc: new EventarcEmulator({ host: "::", port: 9301 }),
      });

      expect(getEventarcEmulatorAddress()).to.equal("[::1]:9301");
    });

    it("preserves explicit host and port", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({
        functionsRunning: true,
        eventarc: new EventarcEmulator({ host: "localhost", port: 9302 }),
      });

      expect(getEventarcEmulatorAddress()).to.equal("localhost:9302");
    });

    it("wraps IPv6 literal hosts in brackets", () => {
      experiments.setEnabled("fsceventtriggers", true);
      stubRegistry({
        functionsRunning: true,
        eventarc: new EventarcEmulator({ host: "::1", port: 9303 }),
      });

      expect(getEventarcEmulatorAddress()).to.equal("[::1]:9303");
    });
  });
});
