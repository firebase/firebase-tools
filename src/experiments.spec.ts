import { expect } from "chai";
import * as sinon from "sinon";
import { configstore } from "./configstore";
import {
  enableExperimentsFromCliEnvVariable,
  isEnabled,
  isValidExperiment,
  setEnabled,
} from "./experiments";

describe("experiments", () => {
  let originalCLIState = process.env.FIREBASE_CLI_EXPERIMENTS;

  before(() => {
    originalCLIState = process.env.FIREBASE_CLI_EXPERIMENTS;
  });

  beforeEach(() => {
    process.env.FIREBASE_CLI_EXPERIMENTS = originalCLIState;
  });

  afterEach(() => {
    process.env.FIREBASE_CLI_EXPERIMENTS = originalCLIState;
    sinon.restore();
  });

  describe("enableExperimentsFromCliEnvVariable", () => {
    it("should enable some experiments", () => {
      expect(isEnabled("experiments")).to.be.false;
      process.env.FIREBASE_CLI_EXPERIMENTS = "experiments,not_an_experiment";

      enableExperimentsFromCliEnvVariable();

      expect(isEnabled("experiments")).to.be.true;
      setEnabled("experiments", false);
    });

    it("should silently ignore removed experiments like ailogic and appcheckadmin", () => {
      expect(isValidExperiment("ailogic")).to.be.false;
      expect(isValidExperiment("appcheckadmin")).to.be.false;
      process.env.FIREBASE_CLI_EXPERIMENTS = "ailogic,appcheckadmin";

      expect(() => enableExperimentsFromCliEnvVariable()).to.not.throw();
    });
  });

  describe("legacy configstore previews", () => {
    it("should ignore and prune removed experiment keys like ailogic and appcheckadmin without crashing", () => {
      const getStub = sinon.stub(configstore, "get");
      getStub
        .withArgs("previews")
        .returns({ ailogic: true, appcheckadmin: true, experiments: true });
      const setStub = sinon.stub(configstore, "set");

      const resolvedPath = require.resolve("./experiments");
      const originalModule = require.cache[resolvedPath];
      delete require.cache[resolvedPath];
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const freshExperiments = require("./experiments") as typeof import("./experiments");
        expect(freshExperiments.isEnabled("experiments")).to.be.true;
        freshExperiments.flushToDisk();
        expect(setStub).to.have.been.calledOnceWith("previews", { experiments: true });
      } finally {
        if (originalModule) {
          require.cache[resolvedPath] = originalModule;
        }
      }
    });
  });
});
