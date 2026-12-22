import { expect } from "chai";

import { getRelevantConfigs } from "./lifecycleHooks";
import { Options } from "../options";

describe("lifecycleHooks", () => {
  describe("getRelevantConfigs", () => {
    const codebaseA = { source: "a", codebase: "a", predeploy: ["echo a"] };
    const codebaseB = { source: "b", codebase: "b", predeploy: ["echo b"] };
    const codebaseC = { source: "c", codebase: "c", predeploy: ["echo c"] };
    const allCodebases = [codebaseB, codebaseA, codebaseC];

    function select(only: string | undefined) {
      const options = {
        only,
        config: { get: (key: string) => (key === "functions" ? allCodebases : undefined) },
      } as unknown as Options;
      return getRelevantConfigs("functions", options);
    }

    it("returns every config when there is no --only", () => {
      expect(select(undefined)).to.deep.equal(allCodebases);
    });

    it("returns only the codebase named by --only", () => {
      expect(select("functions:a")).to.deep.equal([codebaseA]);
    });

    it("returns only the codebase for one function in it", () => {
      expect(select("functions:a:fn1")).to.deep.equal([codebaseA]);
    });

    it("returns only the codebase for several functions in the same codebase", () => {
      expect(select("functions:a:fn1,functions:a:fn2")).to.deep.equal([codebaseA]);
    });

    it("returns only the codebase when it and one of its functions are listed", () => {
      expect(select("functions:a,functions:a:fn1")).to.deep.equal([codebaseA]);
    });

    it("returns only the codebases of the functions listed across codebases", () => {
      const only = "functions:a:fn1,functions:a:fn2,functions:b:fn3";
      expect(select(only)).to.deep.equal([codebaseB, codebaseA]);
    });

    it("falls back to every config for a function without a codebase prefix", () => {
      expect(select("functions:fn1")).to.deep.equal(allCodebases);
    });
  });

  describe("getRelevantConfigs for storage", () => {
    const bucketA = { target: "a", rules: "a.rules", predeploy: ["echo a"] };
    const bucketB = { target: "b", rules: "b.rules", predeploy: ["echo b"] };
    const allBuckets = [bucketA, bucketB];

    function selectStorage(only: string | undefined, configs = allBuckets) {
      const options = {
        only,
        config: { get: (key: string) => (key === "storage" ? configs : undefined) },
      } as unknown as Options;
      return getRelevantConfigs("storage", options);
    }

    it("returns every storage config for --only storage:rules", () => {
      expect(selectStorage("storage:rules")).to.deep.equal(allBuckets);
    });

    it("returns only the matching storage config for --only storage:<target>:rules", () => {
      expect(selectStorage("storage:b:rules")).to.deep.equal([bucketB]);
    });

    it("preserves matching a storage target literally named 'rules'", () => {
      const rulesBucket = { target: "rules", rules: "rules.rules", predeploy: ["echo rules"] };
      expect(selectStorage("storage:rules", [rulesBucket, bucketB])).to.deep.equal([rulesBucket]);
    });
  });
});
