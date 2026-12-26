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

    function matchesDir(filter: chokidar.Matcher[], dirPath: string): boolean {
      const stats = { isDirectory: () => true } as fs.Stats;
      return filter.some((matcher) => typeof matcher === "function" && matcher(dirPath, stats));
    }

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

    it("does not ignore a folder that a negated path glob could match inside", () => {
      const filter = createIgnoredFilter(functionsDir, ["!deployment/**"]);
      expect(matchesDir(filter, inFunctions("deployment"))).to.be.false;
      expect(matchesDir(filter, inFunctions("deployment/sub"))).to.be.false;
      expect(matchesDir(filter, inFunctions("src"))).to.be.true;
    });

    it("lets a real watcher see files inside a folder kept by a negated path glob", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ignore-"));
      try {
        for (const f of ["index.js", "deployment/a.json", "deployment/sub/b.json"]) {
          fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
          fs.writeFileSync(path.join(dir, f), "");
        }
        const seen: string[] = [];
        const watcher = chokidar.watch(dir, {
          ignored: createIgnoredFilter(dir, ["!deployment/**"]),
        });
        watcher.on("add", (p) => seen.push(path.relative(dir, p).split(path.sep).join("/")));
        await new Promise<void>((resolve) => watcher.on("ready", resolve));
        await watcher.close();
        expect(seen.sort()).to.deep.equal(["deployment/a.json", "deployment/sub/b.json"]);
      } finally {
        fs.rmSync(dir, { recursive: true });
      }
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
