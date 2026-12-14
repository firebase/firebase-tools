import { expect } from "chai";
import { filterTargets } from "./filterTargets";
import { Options } from "./options";
import { RC } from "./rc";

const SAMPLE_OPTIONS: Options = {
  cwd: "/",
  configPath: "/",
  /* eslint-disable-next-line */
  config: {} as any,
  only: "",
  except: "",
  nonInteractive: false,
  debug: false,
  force: false,
  filteredTargets: [],
  rc: new RC(),
};

const VALID_TARGETS = ["hosting", "functions"];

describe("filterTargets", () => {
  it("should leave targets alone if no filtering is specified", () => {
    const o = Object.assign(SAMPLE_OPTIONS, {
      config: {
        has: () => true,
      },
    });
    expect(filterTargets(o, VALID_TARGETS)).to.deep.equal(["hosting", "functions"]);
  });

  it("should filter targets from --only", () => {
    const o = Object.assign(SAMPLE_OPTIONS, {
      config: {
        has: () => true,
      },
      only: "hosting",
    });
    expect(filterTargets(o, VALID_TARGETS)).to.deep.equal(["hosting"]);
  });

  it("should filter out targets with --except", () => {
    const o = Object.assign(SAMPLE_OPTIONS, {
      config: {
        has: () => true,
      },
      except: "functions",
    });
    expect(filterTargets(o, VALID_TARGETS)).to.deep.equal(["hosting"]);
  });

  describe("when no targets are left", () => {
    function optionsWith(
      configured: string[],
      filters: { only?: string; except?: string },
    ): Options {
      return {
        ...SAMPLE_OPTIONS,
        config: { has: (t: string) => configured.includes(t) } as Partial<
          Options["config"]
        > as Options["config"],
        only: filters.only ?? "",
        except: filters.except ?? "",
      };
    }

    it("should list the configured targets when --only matches none of them", () => {
      const o = optionsWith(["hosting"], { only: "firestore" });
      expect(() => filterTargets(o, VALID_TARGETS)).to.throw(
        "No targets in firebase.json match '--only firestore'. Targets configured in firebase.json: hosting.",
      );
    });

    it("should list the configured targets when --except excludes all of them", () => {
      const o = optionsWith(["hosting", "functions"], { except: "hosting,functions" });
      expect(() => filterTargets(o, VALID_TARGETS)).to.throw(
        "No targets in firebase.json match '--except hosting,functions'. Targets configured in firebase.json: hosting, functions.",
      );
    });

    it("should say when firebase.json configures none of the valid targets", () => {
      const o = optionsWith([], { only: "hosting" });
      expect(() => filterTargets(o, VALID_TARGETS)).to.throw(
        "firebase.json does not configure any of these targets: hosting, functions.",
      );
    });
  });
});
