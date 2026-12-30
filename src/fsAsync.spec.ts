import { expect } from "chai";
import * as crypto from "crypto";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { rmSync } from "node:fs";

import { FirebaseError } from "./error";
import * as fsAsync from "./fsAsync";

// These tests work on the following directory structure:
// <basedir>
//   .hidden
//   visible
//   subdir/
//     subfile
//     nesteddir/
//       nestedfile
//       nestedfile2
//     node_modules/
//       nestednodemodules
//   node_modules
//     subfile
describe("fsAsync", () => {
  let baseDir = "";
  const files = [
    ".hidden",
    "visible",
    "subdir/subfile",
    "subdir/nesteddir/nestedfile",
    "subdir/nesteddir/nestedfile2",
    "subdir/node_modules/nestednodemodules",
    "node_modules/subfile",
  ];

  before(() => {
    baseDir = path.join(os.tmpdir(), crypto.randomBytes(10).toString("hex"));
    fs.mkdirSync(baseDir);
    fs.mkdirSync(path.join(baseDir, "subdir"));
    fs.mkdirSync(path.join(baseDir, "subdir", "nesteddir"));
    fs.mkdirSync(path.join(baseDir, "subdir", "node_modules"));
    fs.mkdirSync(path.join(baseDir, "node_modules"));
    for (const file of files) {
      fs.writeFileSync(path.join(baseDir, file), file);
    }
  });

  after(() => {
    rmSync(baseDir, { recursive: true });
    expect(() => {
      fs.statSync(baseDir);
    }).to.throw();
  });

  describe("readdirRecursive", () => {
    it("can recurse directories", async () => {
      const results = await fsAsync.readdirRecursive({ path: baseDir });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = files.map((file) => path.join(baseDir, file)).sort();
      return expect(gotFileNames).to.deep.equal(expectFiles);
    });

    it("can ignore directories", async () => {
      const results = await fsAsync.readdirRecursive({
        path: baseDir,
        ignoreStrings: ["node_modules"],
      });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = files
        .filter((file) => !file.includes("node_modules"))
        .map((file) => path.join(baseDir, file))
        .sort();
      return expect(gotFileNames).to.deep.equal(expectFiles);
    });

    it("supports blob rules", async () => {
      const results = await fsAsync.readdirRecursive({
        path: baseDir,
        ignoreStrings: ["**/node_modules/**"],
      });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = files
        .filter((file) => !file.includes("node_modules"))
        .map((file) => path.join(baseDir, file))
        .sort();
      return expect(gotFileNames).to.deep.equal(expectFiles);
    });

    it("matches path rules relative to the base directory", async () => {
      const results = await fsAsync.readdirRecursive({
        path: baseDir,
        ignoreStrings: ["node_modules/*"],
      });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = files
        .filter((file) => file !== "node_modules/subfile")
        .map((file) => path.join(baseDir, file))
        .sort();
      return expect(gotFileNames).to.deep.equal(expectFiles);
    });

    it("still matches path rules that name folders above the base directory", async () => {
      const results = await fsAsync.readdirRecursive({
        path: baseDir,
        ignoreStrings: [`**/${path.basename(baseDir)}/subdir/nesteddir/**`],
      });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = files
        .filter((file) => !file.startsWith("subdir/nesteddir/"))
        .map((file) => path.join(baseDir, file))
        .sort();
      return expect(gotFileNames).to.deep.equal(expectFiles);
    });

    it("should support negation rules", async () => {
      const results = await fsAsync.readdirRecursive({
        path: baseDir,
        ignoreStrings: ["!visible"],
      });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = files
        .filter((file) => file === "visible")
        .map((file) => path.join(baseDir, file))
        .sort();
      return expect(gotFileNames).to.deep.equal(expectFiles);
    });

    it("keeps files inside a folder matched only by a negated path rule", async () => {
      const results = await fsAsync.readdirRecursive({
        path: baseDir,
        ignoreStrings: ["!subdir/nesteddir/**"],
      });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = files
        .filter((file) => file.startsWith("subdir/nesteddir/"))
        .map((file) => path.join(baseDir, file))
        .sort();
      return expect(gotFileNames).to.deep.equal(expectFiles);
    });

    it("keeps every file listed in a negated brace rule", async () => {
      const results = await fsAsync.readdirRecursive({
        path: baseDir,
        ignoreStrings: ["!{subdir/nesteddir/**,visible}"],
      });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = files
        .filter((file) => file.startsWith("subdir/nesteddir/") || file === "visible")
        .map((file) => path.join(baseDir, file))
        .sort();
      return expect(gotFileNames).to.deep.equal(expectFiles);
    });

    it("ignores a path that any rule ignores, including a negated rule", async () => {
      const results = await fsAsync.readdirRecursive({
        path: baseDir,
        ignoreStrings: ["subdir/**", "!subdir/subfile"],
      });

      return expect(results).to.deep.equal([]);
    });

    it("should support .gitignore rules via options", async () => {
      const results = await fsAsync.readdirRecursive({
        path: baseDir,
        ignoreStrings: ["subdir/nesteddir/*", "!subdir/nesteddir/nestedfile"],
        supportGitIgnore: true,
      });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = files
        .map((file) => path.join(baseDir, file))
        .filter((file) => file !== path.join(baseDir, "subdir/nesteddir/nestedfile2"))
        .sort();
      return expect(gotFileNames).to.deep.equal(expectFiles);
    });

    it("should support .gitignore files in subdirectories dynamically", async () => {
      const testDir = path.join(os.tmpdir(), crypto.randomBytes(10).toString("hex"));
      fs.mkdirSync(testDir);
      fs.mkdirSync(path.join(testDir, "a"));
      fs.mkdirSync(path.join(testDir, "b"));

      fs.writeFileSync(path.join(testDir, "b.txt"), "b.txt");
      fs.writeFileSync(path.join(testDir, "a", "foo.txt"), "foo.txt");
      fs.writeFileSync(path.join(testDir, "a", ".env"), ".env");
      fs.writeFileSync(path.join(testDir, "b", "bar.txt"), "bar.txt");

      fs.writeFileSync(path.join(testDir, ".gitignore"), "b.txt");
      fs.writeFileSync(path.join(testDir, "a", ".gitignore"), ".env");

      try {
        const results = await fsAsync.readdirRecursive({
          path: testDir,
          supportGitIgnore: true,
          ignoreStrings: ["node_modules", ".git", "b.txt"],
        });

        const gotFileNames = results.map((r) => path.relative(testDir, r.name)).sort();
        const expectedFiles = [".gitignore", "a/.gitignore", "a/foo.txt", "b/bar.txt"].sort();

        expect(gotFileNames).to.deep.equal(expectedFiles);
      } finally {
        rmSync(testDir, { recursive: true, force: true });
      }
    });

    it("should respect nested subdirectory overrides and path scoping", async () => {
      const testDir = path.join(os.tmpdir(), crypto.randomBytes(10).toString("hex"));
      fs.mkdirSync(testDir);
      fs.mkdirSync(path.join(testDir, "subdir"));
      fs.mkdirSync(path.join(testDir, "subdir", "nested"));

      fs.writeFileSync(path.join(testDir, "subdir", "foo.txt"), "foo");
      fs.writeFileSync(path.join(testDir, "subdir", "bar.txt"), "bar");
      fs.writeFileSync(path.join(testDir, "subdir", "nested", "foo.txt"), "nested foo");
      fs.writeFileSync(path.join(testDir, "subdir", "nested", "baz.txt"), "nested baz");

      fs.writeFileSync(path.join(testDir, ".gitignore"), "*.txt");
      fs.writeFileSync(
        path.join(testDir, "subdir", ".gitignore"),
        ["!foo.txt", "/nested/baz.txt"].join("\n"),
      );

      try {
        const results = await fsAsync.readdirRecursive({
          path: testDir,
          supportGitIgnore: true,
        });

        const gotFileNames = results.map((r) => path.relative(testDir, r.name)).sort();
        const expectedFiles = [
          ".gitignore",
          "subdir/.gitignore",
          "subdir/foo.txt",
          "subdir/nested/foo.txt",
        ].sort();

        expect(gotFileNames).to.deep.equal(expectedFiles);
      } finally {
        rmSync(testDir, { recursive: true, force: true });
      }
    });

    it("should handle subdirectories without .gitignore and directories named .gitignore gracefully", async () => {
      const testDir = path.join(os.tmpdir(), crypto.randomBytes(10).toString("hex"));
      fs.mkdirSync(testDir);

      fs.mkdirSync(path.join(testDir, "a"));
      fs.writeFileSync(path.join(testDir, "a", "keep.log"), "keep");
      fs.writeFileSync(path.join(testDir, "a", "ignore.log"), "ignore");

      fs.mkdirSync(path.join(testDir, "b"));
      fs.mkdirSync(path.join(testDir, "b", ".gitignore"));
      fs.writeFileSync(path.join(testDir, "b", "file.txt"), "file");

      fs.writeFileSync(path.join(testDir, ".gitignore"), "ignore.log");

      try {
        const results = await fsAsync.readdirRecursive({
          path: testDir,
          supportGitIgnore: true,
        });

        const gotFileNames = results.map((r) => path.relative(testDir, r.name)).sort();
        const expectedFiles = [".gitignore", "a/keep.log", "b/file.txt"].sort();

        expect(gotFileNames).to.deep.equal(expectedFiles);
      } finally {
        rmSync(testDir, { recursive: true, force: true });
      }
    });

    describe("with gitIgnoreRoot", () => {
      // Like a Firebase project with a self-contained app in web/:
      // <testDir>
      //   .gitignore       *.pem, build/
      //   web/
      //     .gitignore     !keep.pem
      //     app/page.tsx
      //     app/secrets/build/page.tsx
      //     public/key.pem
      //     public/keep.pem
      let testDir = "";
      let webDir = "";

      before(() => {
        testDir = path.join(os.tmpdir(), crypto.randomBytes(10).toString("hex"));
        webDir = path.join(testDir, "web");
        fs.mkdirsSync(path.join(webDir, "app", "secrets", "build"));
        fs.mkdirsSync(path.join(webDir, "public"));
        fs.writeFileSync(path.join(testDir, ".gitignore"), ["*.pem", "build/"].join("\n"));
        fs.writeFileSync(path.join(webDir, ".gitignore"), "!keep.pem");
        fs.writeFileSync(path.join(webDir, "app", "page.tsx"), "page");
        fs.writeFileSync(path.join(webDir, "app", "secrets", "build", "page.tsx"), "page");
        fs.writeFileSync(path.join(webDir, "public", "key.pem"), "key");
        fs.writeFileSync(path.join(webDir, "public", "keep.pem"), "keep");
      });

      after(() => {
        rmSync(testDir, { recursive: true, force: true });
      });

      /** Walks web/ and returns the files found, relative to it, with forward slashes. */
      async function walkWeb(gitIgnoreRoot?: string): Promise<string[]> {
        const results = await fsAsync.readdirRecursive({
          path: webDir,
          supportGitIgnore: true,
          gitIgnoreRoot,
        });
        return results.map((r) => path.relative(webDir, r.name).split(path.sep).join("/")).sort();
      }

      it("applies the .gitignore files above the directory, like git", async () => {
        // Without gitIgnoreRoot, only web/.gitignore applies.
        expect(await walkWeb()).to.deep.equal([
          ".gitignore",
          "app/page.tsx",
          "app/secrets/build/page.tsx",
          "public/keep.pem",
          "public/key.pem",
        ]);
        // With it, the top-level .gitignore applies too, and web/.gitignore still overrides it.
        expect(await walkWeb(testDir)).to.deep.equal([
          ".gitignore",
          "app/page.tsx",
          "public/keep.pem",
        ]);
      });

      it("matches each .gitignore's rules against paths from its own folder, like git", async () => {
        // Walks apps/web/ in this tree. Each comment says whether git ignores the file and why.
        const root = path.join(os.tmpdir(), crypto.randomBytes(10).toString("hex"));
        const web = path.join(root, "apps", "web");
        const files = {
          "example.txt": "ignored: a rule without a slash matches at any depth",
          "anchored.txt": "kept: /anchored.txt is only the one next to the root .gitignore",
          "rooted.txt": "ignored: apps/web/rooted.txt is relative to the root .gitignore",
          "build/out.js": "kept: /build/ is only the build folder next to the root .gitignore",
          "gen.txt": "ignored: /web/gen.txt is relative to apps/.gitignore",
          "other/gen.txt": "kept: /web/gen.txt doesn't match deeper folders",
        };
        try {
          fs.mkdirsSync(path.join(web, "build"));
          fs.mkdirsSync(path.join(web, "other"));
          fs.writeFileSync(
            path.join(root, ".gitignore"),
            ["example.txt", "/anchored.txt", "apps/web/rooted.txt", "/build/"].join("\n"),
          );
          fs.writeFileSync(path.join(root, "apps", ".gitignore"), "/web/gen.txt");
          for (const [file, why] of Object.entries(files)) {
            fs.writeFileSync(path.join(web, file), why);
          }

          const results = await fsAsync.readdirRecursive({
            path: web,
            supportGitIgnore: true,
            gitIgnoreRoot: root,
          });

          const found = results.map((r) => path.relative(web, r.name).split(path.sep).join("/"));
          expect(found.sort()).to.deep.equal(["anchored.txt", "build/out.js", "other/gen.txt"]);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });

      it("fails, instead of skipping it, if a .gitignore can't be read", async () => {
        const readFileSync = sinon.stub(fs, "readFileSync").callThrough();
        const denied = new Error("EACCES: permission denied");
        try {
          readFileSync.withArgs(path.join(testDir, ".gitignore")).throws(denied);
          await expect(walkWeb(testDir)).to.be.rejectedWith(FirebaseError, "Could not read");

          readFileSync.withArgs(path.join(webDir, ".gitignore")).throws(denied);
          await expect(walkWeb()).to.be.rejectedWith(FirebaseError, "Could not read");
        } finally {
          readFileSync.restore();
        }
      });
    });

    it("should support maximum recursion depth", async () => {
      const results = await fsAsync.readdirRecursive({ path: baseDir, maxDepth: 2 });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = [".hidden", "visible", "subdir/subfile", "node_modules/subfile"];
      const expectPaths = expectFiles.map((file) => path.join(baseDir, file)).sort();
      return expect(gotFileNames).to.deep.equal(expectPaths);
    });

    it("should ignore invalid maximum recursion depth", async () => {
      const results = await fsAsync.readdirRecursive({ path: baseDir, maxDepth: 0 });

      const gotFileNames = results.map((r) => r.name).sort();
      const expectFiles = files.map((file) => path.join(baseDir, file)).sort();
      return expect(gotFileNames).to.deep.equal(expectFiles);
    });

    it("should ignore symlinks when option is set", async () => {
      const symlinkPath = path.join(baseDir, "symlink");
      fs.symlinkSync(path.join(baseDir, "visible"), symlinkPath);

      try {
        const resultsWithSymlinks = await fsAsync.readdirRecursive({
          path: baseDir,
          ignoreSymlinks: true,
        });
        const gotFileNamesWithSymlinks = resultsWithSymlinks.map((r) => r.name).sort();
        const expectFiles = files.map((file) => path.join(baseDir, file)).sort();
        expect(gotFileNamesWithSymlinks).to.deep.equal(expectFiles);

        const resultsWithoutSymlinks = await fsAsync.readdirRecursive({
          path: baseDir,
          ignoreSymlinks: false,
        });
        const gotFileNamesWithoutSymlinks = resultsWithoutSymlinks.map((r) => r.name).sort();
        const expectFilesWithSymlinks = [...files, "symlink"]
          .map((file) => path.join(baseDir, file))
          .sort();
        expect(gotFileNamesWithoutSymlinks).to.deep.equal(expectFilesWithSymlinks);
      } finally {
        fs.unlinkSync(symlinkPath);
      }
    });
  });
});
