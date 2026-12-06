import { expect } from "chai";
import * as sinon from "sinon";
import { FirebaseError } from "../error";
import { DataConnectEmulator } from "./dataconnectEmulator";

describe("DataConnectEmulator", () => {
  describe("connectToPostgres", () => {
    let clock: sinon.SinonFakeTimers;

    beforeEach(() => {
      clock = sinon.useFakeTimers();
    });

    afterEach(() => {
      clock.restore();
      sinon.restore();
    });

    function makeEmulator(configure: sinon.SinonStub): DataConnectEmulator {
      const emu = new DataConnectEmulator({} as any);
      (emu as any).emulatorClient = { configureEmulator: configure };
      (emu as any).logger = { logLabeled: () => undefined };
      return emu;
    }

    it("keeps retrying while the emulator binary is not yet listening (slow start)", async () => {
      const configure = sinon.stub();
      // Binary starts listening after ~7s: 14 failed attempts at 500ms intervals.
      configure.callsFake(async () => {
        if (clock.now < 7000) {
          throw new Error("Failed to make request to http://127.0.0.1:9499/emulator/configure");
        }
      });
      const emu = makeEmulator(configure);

      const p = emu.connectToPostgres(new URL("postgres://127.0.0.1:5439/fdcdb"));
      await clock.tickAsync(10000);

      expect(await p).to.equal(true);
      expect(configure.callCount).to.be.greaterThan(3);
    });

    it("does not keep retrying when the emulator answered with an error", async () => {
      const configure = sinon.stub().rejects(
        new FirebaseError("SQL Connect emulator: bad postgres", {
          context: { emulatorResponded: true },
        }),
      );
      const emu = makeEmulator(configure);

      const p = emu.connectToPostgres(new URL("postgres://127.0.0.1:5439/fdcdb"));
      const assertion = expect(p).to.be.rejectedWith("bad postgres");
      await clock.tickAsync(120000);

      await assertion;
      expect(configure.callCount).to.equal(3);
    });

    it("gives up with the last error if the emulator never starts listening", async () => {
      const configure = sinon.stub().rejects(new Error("Failed to make request"));
      const emu = makeEmulator(configure);

      const p = emu.connectToPostgres(new URL("postgres://127.0.0.1:5439/fdcdb"));
      const assertion = expect(p).to.be.rejectedWith("Failed to make request");
      await clock.tickAsync(120000);

      await assertion;
    });
  });
});
