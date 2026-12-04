import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";

import { EmulatorRegistry } from "./registry";
import { Emulators } from "./types";
import { HubExport, getFirestoreExportPaths } from "./hubExport";
import * as track from "../track";

describe("getFirestoreExportPaths", () => {
  it("always exports (default) to the historical folder", () => {
    expect(getFirestoreExportPaths()).to.deep.equal([
      { database: "(default)", path: "firestore_export" },
    ]);
    expect(getFirestoreExportPaths(["(default)"])).to.deep.equal([
      { database: "(default)", path: "firestore_export" },
    ]);
  });

  it("gives each named database its own folder", () => {
    expect(getFirestoreExportPaths(["(default)", "a-db", "b_db"])).to.deep.equal([
      { database: "(default)", path: "firestore_export" },
      { database: "a-db", path: "firestore_export_a-db" },
      { database: "b_db", path: "firestore_export_b_db" },
    ]);
  });

  it("makes folder names filesystem-safe and unique", () => {
    const paths = getFirestoreExportPaths(["a/b", "a_b", "A_B", "a-b", "a-b"]).map((p) => p.path);
    expect(paths).to.deep.equal([
      "firestore_export",
      "firestore_export_a_b",
      "firestore_export_a_b_2",
      "firestore_export_A_B_3",
      "firestore_export_a-b",
    ]);
  });
});

describe("HubExport firestore", () => {
  let sandbox: sinon.SinonSandbox;
  let cwd: string;
  let posts: any[];

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    cwd = process.cwd();
    process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "hubexport-")));
    posts = [];
    sandbox.stub(track, "trackEmulator").resolves();
    sandbox
      .stub(EmulatorRegistry, "isRunning")
      .callsFake((e: Emulators) => e === Emulators.FIRESTORE);
    sandbox.stub(EmulatorRegistry, "client").returns({
      post: (url: string, body: any) => {
        posts.push({ url, body });
        return Promise.resolve();
      },
    } as any);
  });

  afterEach(() => {
    process.chdir(cwd);
    sandbox.restore();
  });

  async function runExport(firestoreDatabases?: string[]): Promise<any> {
    const out = path.join(process.cwd(), "out");
    await new HubExport("demo-test", {
      path: out,
      initiatedBy: "test",
      targets: ["firestore"],
      firestoreDatabases,
    }).exportAll();
    return HubExport.readMetadata(out);
  }

  it("exports only (default) with the unchanged metadata when no databases are given", async () => {
    const md = await runExport();
    expect(posts.map((p) => p.body)).to.deep.equal([
      {
        database: "projects/demo-test/databases/(default)",
        export_directory: posts[0].body.export_directory,
        export_name: "firestore_export",
      },
    ]);
    expect(md.firestore.path).to.equal("firestore_export");
    expect(md.firestore.metadata_file).to.equal(
      "firestore_export/firestore_export.overall_export_metadata",
    );
    expect(md.firestore).to.not.have.property("databases");
  });

  it("exports every listed database into its own folder and records it", async () => {
    const md = await runExport(["(default)", "other-db"]);
    expect(posts.map((p) => [p.body.database, p.body.export_name])).to.deep.equal([
      ["projects/demo-test/databases/(default)", "firestore_export"],
      ["projects/demo-test/databases/other-db", "firestore_export_other-db"],
    ]);
    expect(md.firestore.path).to.equal("firestore_export");
    expect(md.firestore.databases).to.deep.equal([
      {
        database: "other-db",
        path: "firestore_export_other-db",
        metadata_file:
          "firestore_export_other-db/firestore_export_other-db.overall_export_metadata",
      },
    ]);
  });
});
