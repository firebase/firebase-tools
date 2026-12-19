import { expect } from "chai";
import * as chokidar from "chokidar";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createIgnoredFilter } from "./functionsEmulator";
import {
  extractParamsFromPath,
  isValidWildcardMatch,
  trimSlashes,
  compareVersionStrings,
  parseRuntimeVersion,
  isLocalHost,
  isEntryModuleEsmError,
} from "./functionsEmulatorUtils";

describe("FunctionsEmulatorUtils", () => {
  describe("extractParamsFromPath", () => {
    it("should match a path which fits a wildcard template", () => {
      const params = extractParamsFromPath(
        "companies/{company}/users/{user}",
        "/companies/firebase/users/abe",
      );
      expect(params).to.deep.equal({ company: "firebase", user: "abe" });
    });

    it("should not match unfilled wildcards", () => {
      const params = extractParamsFromPath(
        "companies/{company}/users/{user}",
        "companies/{still_wild}/users/abe",
      );
      expect(params).to.deep.equal({ user: "abe" });
    });

    it("should not match a path which is too long", () => {
      const params = extractParamsFromPath(
        "companies/{company}/users/{user}",
        "companies/firebase/users/abe/boots",
      );
      expect(params).to.deep.equal({});
    });

    it("should not match a path which is too short", () => {
      const params = extractParamsFromPath(
        "companies/{company}/users/{user}",
        "companies/firebase/users/",
      );
      expect(params).to.deep.equal({});
    });

    it("should not match a path which has different chunks", () => {
      const params = extractParamsFromPath(
        "locations/{company}/users/{user}",
        "companies/firebase/users/{user}",
      );
      expect(params).to.deep.equal({});
    });
  });

  describe("isValidWildcardMatch", () => {
    it("should match a path which fits a wildcard template", () => {
      const valid = isValidWildcardMatch(
        "companies/{company}/users/{user}",
        "/companies/firebase/users/abe",
      );
      expect(valid).to.equal(true);
    });

    it("should not match a path which is too long", () => {
      const tooLong = isValidWildcardMatch(
        "companies/{company}/users/{user}",
        "companies/firebase/users/abe/boots",
      );
      expect(tooLong).to.equal(false);
    });

    it("should not match a path which is too short", () => {
      const tooShort = isValidWildcardMatch(
        "companies/{company}/users/{user}",
        "companies/firebase/users/",
      );
      expect(tooShort).to.equal(false);
    });

    it("should not match a path which has different chunks", () => {
      const differentChunk = isValidWildcardMatch(
        "locations/{company}/users/{user}",
        "companies/firebase/users/{user}",
      );
      expect(differentChunk).to.equal(false);
    });
  });

  describe("trimSlashes", () => {
    it("should remove leading and trailing slashes", () => {
      expect(trimSlashes("///a/b/c////")).to.equal("a/b/c");
    });
    it("should replace multiple adjacent slashes with a single slash", () => {
      expect(trimSlashes("a////b//c")).to.equal("a/b/c");
    });
    it("should do both", () => {
      expect(trimSlashes("///a////b//c/")).to.equal("a/b/c");
    });
  });

  describe("compareVersonStrings", () => {
    it("should detect a higher major version", () => {
      expect(compareVersionStrings("4.0.0", "3.2.1")).to.be.gt(0);
      expect(compareVersionStrings("3.2.1", "4.0.0")).to.be.lt(0);
    });

    it("should detect a higher minor version", () => {
      expect(compareVersionStrings("4.1.0", "4.0.1")).to.be.gt(0);
      expect(compareVersionStrings("4.0.1", "4.1.0")).to.be.lt(0);
    });

    it("should detect a higher patch version", () => {
      expect(compareVersionStrings("4.0.1", "4.0.0")).to.be.gt(0);
      expect(compareVersionStrings("4.0.0", "4.0.1")).to.be.lt(0);
    });

    it("should detect the same version", () => {
      expect(compareVersionStrings("4.0.0", "4.0.0")).to.eql(0);
      expect(compareVersionStrings("4.0", "4.0.0")).to.eql(0);
      expect(compareVersionStrings("4", "4.0.0")).to.eql(0);
    });
  });

  describe("parseRuntimeVerson", () => {
    it("should parse fully specified runtime strings", () => {
      expect(parseRuntimeVersion("nodejs6")).to.eql(6);
      expect(parseRuntimeVersion("nodejs8")).to.eql(8);
      expect(parseRuntimeVersion("nodejs10")).to.eql(10);
      expect(parseRuntimeVersion("nodejs12")).to.eql(12);
    });

    it("should parse plain number strings", () => {
      expect(parseRuntimeVersion("6")).to.eql(6);
      expect(parseRuntimeVersion("8")).to.eql(8);
      expect(parseRuntimeVersion("10")).to.eql(10);
      expect(parseRuntimeVersion("12")).to.eql(12);
    });

    it("should ignore unknown", () => {
      expect(parseRuntimeVersion("banana")).to.eql(undefined);
    });
  });

  describe("isLocalHost", () => {
    const testCases: {
      desc: string;
      href: string;
      expected: boolean;
    }[] = [
      {
        desc: "should return true for localhost",
        href: "http://localhost:4000",
        expected: true,
      },
      {
        desc: "should return true for 127.0.0.1",
        href: "127.0.0.1:5001/firestore",
        expected: true,
      },
      {
        desc: "should return true for ipv6 loopback",
        href: "[::1]:5001/firestore",
        expected: true,
      },
      {
        desc: "should work with https",
        href: "https://127.0.0.1:5001/firestore",
        expected: true,
      },
      {
        desc: "should return false for external uri",
        href: "http://google.com/what-is-localhost",
        expected: false,
      },
      {
        desc: "should return false for external ip",
        href: "123:100:99:12",
        expected: false,
      },
    ];
    for (const t of testCases) {
      it(t.desc, () => {
        expect(isLocalHost(t.href)).to.eq(t.expected);
      });
    }
  });

  describe("createIgnoredFilter", () => {
    function matches(filter: chokidar.Matcher[], filePath: string): boolean {
      return filter.some((matcher) => {
        if (typeof matcher === "function") {
          return matcher(filePath);
        }
        if (matcher instanceof RegExp) {
          return matcher.test(filePath);
        }
        return false;
      });
    }

    const functionsDir = path.join(path.sep, "project", "functions");
    const inFunctions = (p: string): string => path.join(functionsDir, p);

    it("should ignore hidden files and directories", () => {
      const filter = createIgnoredFilter(functionsDir);
      expect(matches(filter, ".git/config")).to.be.true;
      expect(matches(filter, "src/.hidden.js")).to.be.true;
      expect(matches(filter, ".dart_tool/package_config.json")).to.be.true;
    });

    it("should ignore log files", () => {
      const filter = createIgnoredFilter(functionsDir);
      expect(matches(filter, "firebase-debug.log")).to.be.true;
      expect(matches(filter, "path/to/debug.log")).to.be.true;
    });

    it("should ignore node_modules and venv", () => {
      const filter = createIgnoredFilter(functionsDir);
      expect(matches(filter, "functions/node_modules/express/index.js")).to.be.true;
      expect(matches(filter, "functions/venv/bin/activate")).to.be.true;
    });

    it("should not ignore regular source files when no custom ignore is provided", () => {
      const filter = createIgnoredFilter(functionsDir);
      expect(matches(filter, "src/index.ts")).to.be.false;
      expect(matches(filter, "package.json")).to.be.false;
    });

    it("should support custom globs in ignore list", () => {
      const filter = createIgnoredFilter(functionsDir, ["*.tmp", "dist/**", "ignored.txt"]);
      expect(matches(filter, inFunctions("cache.tmp"))).to.be.true;
      expect(matches(filter, inFunctions("sub/cache.tmp"))).to.be.true;
      expect(matches(filter, inFunctions("dist/bundle.js"))).to.be.true;
      expect(matches(filter, inFunctions("ignored.txt"))).to.be.true;
      expect(matches(filter, inFunctions("src/index.ts"))).to.be.false;
    });

    it("matches path globs relative to the functions directory", () => {
      const filter = createIgnoredFilter(functionsDir, ["deployment/*"]);
      expect(matches(filter, inFunctions("deployment/a.json"))).to.be.true;
      expect(matches(filter, inFunctions("src/deployment/a.json"))).to.be.false;
    });

    it("does not ignore files matched by a negated path glob", () => {
      const filter = createIgnoredFilter(functionsDir, ["!deployment/**"]);
      expect(matches(filter, inFunctions("deployment/a.json"))).to.be.false;
      expect(matches(filter, inFunctions("src/index.js"))).to.be.true;
    });

    it("never ignores the functions directory itself", () => {
      const filter = createIgnoredFilter(functionsDir, ["functions", "!visible"]);
      expect(matches(filter, functionsDir)).to.be.false;
    });

    it("still matches globs that name folders above the functions directory", () => {
      const filter = createIgnoredFilter(functionsDir, ["**/functions/deployment/**"]);
      expect(matches(filter, inFunctions("deployment/a.json"))).to.be.true;
      expect(matches(filter, inFunctions("deployment/sub/b.json"))).to.be.true;
      expect(matches(filter, inFunctions("src/deployment/a.json"))).to.be.false;
    });
  });

  describe("isEntryModuleEsmError", () => {
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "esm-entry-err-"));
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    function writeFile(relPath: string, contents = ""): string {
      const fullPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, contents);
      return fullPath;
    }

    it("returns true when the ERR_REQUIRE_ESM message targets the entry module", () => {
      const entry = writeFile("index.js");
      const err = new Error(
        `require() of ES Module ${entry} from /path/to/runtime.js not supported.`,
      );
      expect(isEntryModuleEsmError(err, entry)).to.be.true;
    });

    it("returns true for the older ERR_REQUIRE_ESM message format targeting the entry", () => {
      const entry = writeFile("index.js");
      const err = new Error(
        `Must use import to load ES Module: ${entry}\nrequire() of ES modules is not supported.`,
      );
      expect(isEntryModuleEsmError(err, entry)).to.be.true;
    });

    it("returns false when ERR_REQUIRE_ESM targets a dependency instead of the entry", () => {
      const entry = writeFile("index.js");
      const dep = writeFile("node_modules/node-fetch/src/index.js");
      const err = new Error(`require() of ES Module ${dep} from ${entry} not supported.`);
      expect(isEntryModuleEsmError(err, entry)).to.be.false;
    });

    it("returns false for the older ERR_REQUIRE_ESM message format targeting a dependency", () => {
      const entry = writeFile("index.js");
      const dep = writeFile("node_modules/node-fetch/src/index.js");
      const err = new Error(`Must use import to load ES Module: ${dep}`);
      expect(isEntryModuleEsmError(err, entry)).to.be.false;
    });

    it("returns false when a dependency path shares the entry path as a prefix", () => {
      const entry = writeFile("index.js");
      const dep = `${entry}.mjs`;
      const err = new Error(`require() of ES Module ${dep} from ${entry} not supported.`);
      expect(isEntryModuleEsmError(err, entry)).to.be.false;
    });

    it("falls back to entry metadata when the message format is unrecognized", () => {
      writeFile("esm-pkg/package.json", JSON.stringify({ type: "module" }));
      const esmEntry = writeFile("esm-pkg/index.js");
      const mjsEntry = writeFile("cjs-pkg/index.mjs");
      writeFile("cjs-pkg/package.json", JSON.stringify({ type: "commonjs" }));
      const cjsEntry = writeFile("cjs-pkg/index.js", 'require("node-fetch");\n');
      const customErr = new Error("unrecognized message");

      expect(isEntryModuleEsmError(customErr, esmEntry)).to.be.true;
      expect(isEntryModuleEsmError(customErr, mjsEntry)).to.be.true;
      expect(isEntryModuleEsmError(customErr, cjsEntry)).to.be.false;
    });

    it("detects ESM syntax in fallback mode when package.json has no type", () => {
      writeFile("package.json", JSON.stringify({ main: "index.js" }));
      const esmSyntaxEntry = writeFile("esm.js", "#!/usr/bin/env node\nexport const a = 1;\n");
      const cjsSyntaxEntry = writeFile("cjs.js", "#!/usr/bin/env node\nexports.a = 1;\n");
      const customErr = new Error("unrecognized message");

      expect(isEntryModuleEsmError(customErr, esmSyntaxEntry)).to.be.true;
      expect(isEntryModuleEsmError(customErr, cjsSyntaxEntry)).to.be.false;
    });
  });
});
