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
  isAsyncEntryError,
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

  describe("isAsyncEntryError", () => {
    const MESSAGE =
      "require() cannot be used on an ESM graph with top-level await. Use import() instead. " +
      "To see where the top-level await comes from, use --experimental-print-required-tla.";
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "async-entry-"));
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    function write(file: string, contents = ""): string {
      const filePath = path.join(dir, file);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, contents);
      return filePath;
    }

    function asyncModuleError(from?: string, requiring?: string): Error {
      let message = MESSAGE;
      if (from) {
        message += `\n  From ${from} `;
      }
      if (requiring) {
        message += `\n  Requiring ${requiring} `;
      }
      return new Error(message);
    }

    it("should be true when the Requiring line names the entry", () => {
      const entry = write("index.js");
      write("package.json", "{}");

      expect(isAsyncEntryError(asyncModuleError(undefined, entry), entry)).to.be.true;
    });

    it("should be false when the Requiring line names a dependency, even in an ESM package", () => {
      const entry = write("index.js");
      write("package.json", JSON.stringify({ type: "module" }));

      expect(isAsyncEntryError(asyncModuleError(entry, path.join(dir, "dep.mjs")), entry)).to.be
        .false;
    });

    it("should be false without a Requiring line when the entry is CommonJS", () => {
      const entry = write("index.js", 'module.exports = require("./dep.mjs");\n');
      write("package.json", JSON.stringify({ main: "index.js" }));

      expect(isAsyncEntryError(asyncModuleError(), entry)).to.be.false;
    });

    it("should be true without a Requiring line when an entry with no package type uses ESM syntax", () => {
      write("package.json", JSON.stringify({ main: "index.js" }));
      const topLevelAwait = write("index.js", "await Promise.resolve();\n");
      const exported = write("exported.js", "export const a = 1;\n");

      expect(isAsyncEntryError(asyncModuleError(), topLevelAwait)).to.be.true;
      expect(isAsyncEntryError(asyncModuleError(), exported)).to.be.true;
    });

    it("should check the syntax after a shebang line without a Requiring line", () => {
      write("package.json", JSON.stringify({ main: "index.js" }));
      const cjs = write(
        "index.js",
        '#!/usr/bin/env node\nmodule.exports = require("./dep.mjs");\n',
      );
      const esm = write("esm.js", "#!/usr/bin/env node\nawait Promise.resolve();\n");

      expect(isAsyncEntryError(asyncModuleError(), cjs)).to.be.false;
      expect(isAsyncEntryError(asyncModuleError(), esm)).to.be.true;
    });

    it("should be false without a Requiring line when the package type is commonjs, whatever the syntax", () => {
      write("package.json", JSON.stringify({ type: "commonjs" }));
      const entry = write("index.js", "export const a = 1;\n");

      expect(isAsyncEntryError(asyncModuleError(), entry)).to.be.false;
    });

    it("should be true without a Requiring line when the package type is module", () => {
      const entry = write("index.js");
      write("package.json", JSON.stringify({ type: "module" }));

      expect(isAsyncEntryError(asyncModuleError(), entry)).to.be.true;
    });

    it("should check the syntax without a Requiring line when the package type is not recognized", () => {
      write("package.json", JSON.stringify({ type: "foo" }));
      const esm = write("index.js", "await Promise.resolve();\n");
      const cjs = write("cjs.js", 'module.exports = require("./dep.mjs");\n');

      expect(isAsyncEntryError(asyncModuleError(), esm)).to.be.true;
      expect(isAsyncEntryError(asyncModuleError(), cjs)).to.be.false;
    });

    it("should follow the file extension over the package type without a Requiring line", () => {
      write("package.json", JSON.stringify({ type: "module" }));
      const mjs = write("cjs-pkg/index.mjs");
      write("cjs-pkg/package.json", "{}");
      const cjs = write("index.cjs");

      expect(isAsyncEntryError(asyncModuleError(), mjs)).to.be.true;
      expect(isAsyncEntryError(asyncModuleError(), cjs)).to.be.false;
    });

    it("should use the nearest package.json without a Requiring line", () => {
      write("package.json", JSON.stringify({ type: "module" }));
      const inherited = write("lib/index.js");
      const overridden = write("nested/lib/index.js");
      write("nested/package.json", JSON.stringify({ type: "commonjs" }));

      expect(isAsyncEntryError(asyncModuleError(), inherited)).to.be.true;
      expect(isAsyncEntryError(asyncModuleError(), overridden)).to.be.false;
    });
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
});
