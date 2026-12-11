import * as sinon from "sinon";
import { Emulators, ListenSpec } from "./types";
import { EmulatorRegistry } from "./registry";
import { expect } from "chai";
import { FakeEmulator } from "./testing/fakeEmulator";
import { emulatorProxyWarning, getListenConfig, shouldStart, startAll } from "./controller";
import { Options } from "../options";
import { FirebaseError } from "../error";
import * as commandUtils from "./commandUtils";
import * as utils from "../utils";

function createMockOptions(
  only: string | undefined,
  configValues: { [key: string]: any },
): Options {
  const config = {
    get: (key: string) => configValues[key],
    has: (key: string) => !!configValues[key],
    src: {
      emulators: configValues,
      functions: configValues.functions,
    },
  };
  return {
    only,
    config,
    project: "test-project",
  } as any;
}

describe("EmulatorController", () => {
  afterEach(async () => {
    sinon.restore();
    await EmulatorRegistry.stopAll();
  });

  it("should start and stop an emulator", async () => {
    const name = Emulators.FUNCTIONS;

    expect(EmulatorRegistry.isRunning(name)).to.be.false;

    const fake = await FakeEmulator.create(name);
    await EmulatorRegistry.start(fake);

    expect(EmulatorRegistry.isRunning(name)).to.be.true;
    expect(EmulatorRegistry.getInfo(name)!.port).to.eql(fake.getInfo().port);
  });

  describe("shouldStart", () => {
    it("should start the hub if a project is specified", () => {
      const options = { project: "test-project" } as Options;
      expect(shouldStart(options, Emulators.HUB)).to.be.true;
    });

    it("should start the hub even if no project is specified", () => {
      const options = {} as Options;
      expect(shouldStart(options, Emulators.HUB)).to.be.true;
    });

    it("should start the UI if options.ui is true", () => {
      const options = createMockOptions(undefined, {});
      options.ui = true;
      expect(shouldStart(options, Emulators.UI)).to.be.true;
    });

    it("should start the UI if a project is specified and a UI-supported emulator is running", () => {
      const options = createMockOptions("firestore", { firestore: {} });
      expect(shouldStart(options, Emulators.UI)).to.be.true;
    });

    it("should start the UI even if no project is specified", () => {
      const options = createMockOptions("firestore", { firestore: {} });
      delete options.project;
      expect(shouldStart(options, Emulators.UI)).to.be.true;
    });

    it("should not start the UI if no UI-supported emulator is running", () => {
      const options = createMockOptions(undefined, {});
      expect(shouldStart(options, Emulators.UI)).to.be.false;
    });

    it("should start an emulator if it's in the only string", () => {
      const options = createMockOptions("functions,hosting", {
        functions: { source: "functions" },
        hosting: {},
      });
      expect(shouldStart(options, Emulators.FUNCTIONS)).to.be.true;
    });

    it("should not start an emulator if it's not in the only string", () => {
      const options = createMockOptions("functions", {
        functions: { source: "functions" },
        hosting: {},
      });
      expect(shouldStart(options, Emulators.HOSTING)).to.be.false;
    });

    it("should not start an emulator if it's in the only string but has no config", () => {
      const options = createMockOptions("hosting,functions", {
        hosting: {},
      });
      expect(shouldStart(options, Emulators.FUNCTIONS)).to.be.false;
    });

    it("should not start functions emulator if source directory is not configured", () => {
      const options = createMockOptions("functions", {
        functions: {}, // Config is present, but no source
      });
      expect(shouldStart(options, Emulators.FUNCTIONS)).to.be.false;
    });
  });

  describe("startAll Java version check", () => {
    it("should error if Java major version is below 21", async () => {
      sinon.stub(commandUtils, "checkJavaMajorVersion").resolves(17);
      const options = createMockOptions("firestore", { firestore: {} });
      await expect(startAll(options)).to.be.rejectedWith(commandUtils.JAVA_UNSUPPORTED_ERROR);
    });

    it("should log a deprecation warning if Java major version is between 21 and 24", async () => {
      sinon.stub(commandUtils, "checkJavaMajorVersion").resolves(21);
      const logStub = sinon.stub(utils, "logLabeledError");
      const options = createMockOptions("firestore,doesnotexist", { firestore: {} });
      await expect(startAll(options)).to.be.rejectedWith(/doesnotexist is not a valid emulator/);
      expect(logStub.calledWith("emulators", commandUtils.JAVA_DEPRECATION_WARNING, "warn")).to.be
        .true;
    });

    it("should not log a deprecation warning if Java major version is 25 or above", async () => {
      sinon.stub(commandUtils, "checkJavaMajorVersion").resolves(25);
      const logStub = sinon.stub(utils, "logLabeledError");
      const options = createMockOptions("firestore,doesnotexist", { firestore: {} });
      await expect(startAll(options)).to.be.rejectedWith(/doesnotexist is not a valid emulator/);
      expect(logStub.called).to.be.false;
    });
  });

  describe("emulatorProxyWarning", () => {
    const envVars = [
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
      "NO_PROXY",
      "no_proxy",
    ];
    const proxy = "http://127.0.0.1:3128";
    function listen(address: string, port: number): ListenSpec[] {
      return [{ address, port, family: address.includes(":") ? "IPv6" : "IPv4" }];
    }
    const listenForEmulator = {
      hub: listen("127.0.0.1", 4400),
      auth: listen("127.0.0.1", 9099),
      functions: listen("127.0.0.1", 5001),
      firestore: listen("::1", 8080),
      // Not an emulator: the CLI never sends HTTP requests to this port.
      "firestore.websocket": listen("::1", 9150),
    };
    let savedEnv: Record<string, string | undefined>;

    beforeEach(() => {
      savedEnv = {};
      for (const name of envVars) {
        savedEnv[name] = process.env[name];
        delete process.env[name];
      }
    });

    afterEach(() => {
      for (const name of envVars) {
        if (savedEnv[name] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = savedEnv[name];
        }
      }
    });

    it("should not warn when no proxy is set", () => {
      expect(emulatorProxyWarning(listenForEmulator)).to.be.undefined;
    });

    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
      it(`should warn when ${name} is set and NO_PROXY is not`, () => {
        process.env[name] = proxy;
        expect(emulatorProxyWarning(listenForEmulator)).to.include(
          "add 127.0.0.1,::1 to NO_PROXY and no_proxy",
        );
      });
    }

    for (const name of ["NO_PROXY", "no_proxy"]) {
      it(`should not warn when ${name} lists the emulator hosts`, () => {
        process.env.HTTPS_PROXY = proxy;
        process.env.HTTP_PROXY = proxy;
        process.env[name] = "localhost,127.0.0.1,::1";
        expect(emulatorProxyWarning(listenForEmulator)).to.be.undefined;
      });
    }

    it("should not warn when NO_PROXY is *", () => {
      process.env.HTTPS_PROXY = proxy;
      process.env.NO_PROXY = "*";
      expect(emulatorProxyWarning(listenForEmulator)).to.be.undefined;
    });

    it("should warn when NO_PROXY lists only localhost", () => {
      process.env.HTTPS_PROXY = proxy;
      process.env.NO_PROXY = "localhost";
      expect(emulatorProxyWarning(listenForEmulator)).to.include("add 127.0.0.1,::1 to NO_PROXY");
    });

    it("should list only the hosts that NO_PROXY misses", () => {
      process.env.HTTPS_PROXY = proxy;
      process.env.NO_PROXY = "localhost,127.0.0.1";
      expect(emulatorProxyWarning(listenForEmulator)).to.include("add ::1 to NO_PROXY");
    });

    it("should warn when NO_PROXY lists only some emulator ports", () => {
      process.env.HTTPS_PROXY = proxy;
      process.env.NO_PROXY = "127.0.0.1:9099,[::1]:8080";
      expect(emulatorProxyWarning(listenForEmulator)).to.include("add 127.0.0.1 to NO_PROXY");
    });

    it("should not warn when NO_PROXY lists every emulator port", () => {
      process.env.HTTPS_PROXY = proxy;
      process.env.NO_PROXY = "127.0.0.1:4400,127.0.0.1:9099,127.0.0.1:5001,[::1]:8080";
      expect(emulatorProxyWarning(listenForEmulator)).to.be.undefined;
    });

    it("should check the address other emulators connect to for a wildcard host", () => {
      process.env.HTTPS_PROXY = proxy;
      const wildcard = { hub: listen("0.0.0.0", 4400), auth: listen("::", 9099) };
      expect(emulatorProxyWarning(wildcard)).to.include("add 127.0.0.1,::1 to NO_PROXY");
      process.env.NO_PROXY = "127.0.0.1,::1";
      expect(emulatorProxyWarning(wildcard)).to.be.undefined;
    });

    it("should not print the proxy URL, which may contain credentials", () => {
      process.env.HTTPS_PROXY = "http://user:secret@proxy.example.com:3128";
      const warning = emulatorProxyWarning(listenForEmulator);
      expect(warning).to.be.a("string");
      expect(warning).not.to.include("secret");
      expect(warning).not.to.include("proxy.example.com");
    });

    it("should not warn when there are no emulators", () => {
      process.env.HTTPS_PROXY = proxy;
      expect(emulatorProxyWarning({})).to.be.undefined;
    });

    it("should skip an address that isn't a valid host", () => {
      process.env.HTTPS_PROXY = proxy;
      const invalid = { hub: listen("not a host", 4400), auth: listen("127.0.0.1", 9099) };
      expect(emulatorProxyWarning(invalid)).to.include("add 127.0.0.1 to NO_PROXY");
      expect(emulatorProxyWarning({ hub: listen("not a host", 4400) })).to.be.undefined;
    });

    it("should list the hosts in the same order whatever order the emulators are in", () => {
      process.env.HTTPS_PROXY = proxy;
      const ipv6First = { firestore: listen("::1", 8080), hub: listen("127.0.0.1", 4400) };
      expect(emulatorProxyWarning(ipv6First)).to.include("add 127.0.0.1,::1 to NO_PROXY");
    });
  });

  describe("getListenConfig", () => {
    it("should use the port set in the App Hosting start command", () => {
      const options = createMockOptions("apphosting", {
        apphosting: { startCommand: "ng serve --port 4000" },
      });
      expect(getListenConfig(options, Emulators.APPHOSTING)).to.deep.include({
        port: 4000,
        portFixed: true,
      });
    });

    it("should use the port set in the deprecated App Hosting start command override", () => {
      const options = createMockOptions("apphosting", {
        apphosting: { startCommandOverride: "next dev -p 4000" },
      });
      expect(getListenConfig(options, Emulators.APPHOSTING)).to.deep.include({
        port: 4000,
        portFixed: true,
      });
    });

    it("should reject a start command port that differs from the configured App Hosting port", () => {
      const options = createMockOptions("apphosting", {
        apphosting: { port: 5004, startCommand: "ng serve --port 4000" },
      });
      expect(() => getListenConfig(options, Emulators.APPHOSTING)).to.throw(
        FirebaseError,
        /The start command sets port 4000, but `firebase.json#emulators.apphosting.port` is 5004/,
      );
    });

    it("should pick the App Hosting port if the start command uses $PORT", () => {
      const options = createMockOptions("apphosting", {
        apphosting: { startCommand: "npm run dev -- --port $PORT" },
      });
      expect(getListenConfig(options, Emulators.APPHOSTING)).to.deep.include({
        port: 5002,
        portFixed: false,
      });
    });
  });
}).timeout(2000);
