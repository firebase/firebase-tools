import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vm from "vm";
import * as ts from "typescript";

const firepitPath = path.resolve(__dirname, "../../standalone/firepit.js");
const source = ts.createSourceFile(
  firepitPath,
  fs.readFileSync(firepitPath, "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.JS,
);
const writer = source.statements.find(
  (statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "createRuntimeBinaries",
);
if (!writer) {
  throw new Error("Could not find Firepit's createRuntimeBinaries function");
}
const writerSource = writer.getText(source);

describe("Firepit runtime shims", () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "firebase-firepit-test-"));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // Firepit starts the CLI when imported. Run its actual writer declaration in
  // isolation, with a private cache directory and real filesystem operations.
  function writeShims(
    overrides: Partial<typeof fs> = {},
    disableWrite = false,
    nodePath = process.execPath,
  ): Promise<void> {
    const createRuntimeBinaries = vm.runInNewContext(`(${writerSource})`, {
      fs: { ...fs, ...overrides },
      path,
      runtimeBinsPath: directory,
      unsafeNodePath: nodePath,
      installPath: path.join(directory, "tools"),
      npmArgs: [],
      FindTool: () => [path.join(directory, "npm-cli")],
      appendToPath: () => undefined,
      getSafeCrossPlatformPath: () => undefined,
      runtime: { Script_ShellJS: () => undefined, Script_NodeJS: () => undefined },
      flags: { "disable-write": disableWrite },
      debug: () => undefined,
      shell: {
        mkdir: (_flags: string, target: string) => fs.mkdirSync(target, { recursive: true }),
        rm: (_flags: string, target: string) => fs.rmSync(target, { recursive: true, force: true }),
        chmod: (_flags: string, target: string) =>
          fs.chmodSync(target, fs.statSync(target).mode | 0o111),
      },
    }) as () => Promise<void>;
    return createRuntimeBinaries();
  }

  it("keeps published shims readable and executable throughout a refresh", async () => {
    await writeShims();
    const expected = new Map(
      fs.readdirSync(directory).map((name) => [name, fs.readFileSync(path.join(directory, name))]),
    );
    let writes = 0;
    const nextNodePath = `${process.execPath}.updated`;
    await writeShims(
      {
        writeFileSync: (target, data, options) => {
          const published = path.join(directory, path.basename(String(target)));
          expect(fs.readFileSync(published)).to.deep.equal(expected.get(path.basename(published)));
          fs.accessSync(published, fs.constants.X_OK);
          fs.writeFileSync(target, data, options);
          expect(fs.readFileSync(published)).to.deep.equal(expected.get(path.basename(published)));
          writes++;
        },
        renameSync: (from, to) => {
          fs.accessSync(from, fs.constants.X_OK);
          fs.renameSync(from, to);
        },
      },
      false,
      nextNodePath,
    );
    expect(writes).to.equal(expected.size);
    expect(fs.readdirSync(directory).sort()).to.deep.equal([...expected.keys()].sort());
    for (const name of expected.keys()) {
      fs.accessSync(path.join(directory, name), fs.constants.X_OK);
    }
    expect(fs.readFileSync(path.join(directory, "node"), "utf8")).to.include(nextNodePath);
    expect(fs.readFileSync(path.join(directory, "node.js"))).to.deep.equal(expected.get("node.js"));
  });

  for (const operation of ["writeFileSync", "chmodSync", "renameSync"] as const) {
    it(`preserves the previous shim and cleans staging files when ${operation} fails`, async () => {
      await writeShims();
      const names = fs.readdirSync(directory).sort();
      const previous = names.map((name) => fs.readFileSync(path.join(directory, name)));
      const error = new Error(`injected ${operation} failure`);
      let rejected: unknown;
      try {
        await writeShims({
          [operation]: () => {
            throw error;
          },
        });
      } catch (err) {
        rejected = err;
      }
      expect(rejected).to.equal(error);
      expect(fs.readdirSync(directory).sort()).to.deep.equal(names);
      for (let i = 0; i < names.length; i++) {
        const published = path.join(directory, names[i]);
        expect(fs.readFileSync(published)).to.deep.equal(previous[i]);
        fs.accessSync(published, fs.constants.X_OK);
      }
    });
  }

  it("does not replace shims when --tool:disable-write is set", async () => {
    const published = path.join(directory, "node");
    fs.writeFileSync(published, "existing shim");
    await writeShims(
      {
        mkdtempSync: () => {
          throw new Error("must not stage files with --tool:disable-write");
        },
        writeFileSync: () => {
          throw new Error("must not write with --tool:disable-write");
        },
      },
      true,
    );
    expect(fs.readdirSync(directory)).to.deep.equal(["node"]);
    expect(fs.readFileSync(published, "utf8")).to.equal("existing shim");
  });
});
