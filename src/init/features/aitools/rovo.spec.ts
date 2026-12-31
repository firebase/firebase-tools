import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";

import { Config } from "../../../config";
import * as prompt from "../../../prompt";
import { AI_TOOLS } from "./index";

describe("Rovo CLI setup", () => {
  let projectDir: string;
  let config: Config;
  let confirm: sinon.SinonStub;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "rovo-test-"));
    config = new Config({}, { projectDir });
    confirm = sinon.stub(prompt, "confirm");
  });

  afterEach(() => {
    sinon.restore();
    if (projectDir) {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("creates only AGENTS.md and skips an unchanged project on the next run", async () => {
    const result = await AI_TOOLS.rovo.configure(config, projectDir, ["functions"]);

    expect(result.files).to.deep.equal([{ path: "AGENTS.md", updated: true }]);
    expect(fs.readdirSync(projectDir)).to.deep.equal(["AGENTS.md"]);
    const content = fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8");
    expect(content).to.include("# Firebase CLI Context");
    expect(content).to.include("# Firebase Functions Context");

    const repeat = await AI_TOOLS.rovo.configure(config, projectDir, ["functions"]);
    expect(repeat.files).to.deep.equal([{ path: "AGENTS.md", updated: false }]);
    expect(fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8")).to.equal(content);
    sinon.assert.notCalled(confirm);
  });

  it("preserves project instructions when updating the Firebase section with consent", async () => {
    config.writeProjectFile("AGENTS.md", "Before\n<firebase_prompts>old</firebase_prompts>\nAfter");
    confirm.resolves(true);

    await AI_TOOLS.rovo.configure(config, projectDir, []);

    sinon.assert.calledOnce(confirm);
    const content = fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8");
    expect(content).to.match(/^Before\n<firebase_prompts hash="[^"]+">/);
    expect(content).to.match(/<\/firebase_prompts>\nAfter$/);
    expect(content).not.to.include("old</firebase_prompts>");
  });

  it("leaves an existing AGENTS.md untouched when the user declines", async () => {
    config.writeProjectFile("AGENTS.md", "User guidance");
    confirm.resolves(false);

    const result = await AI_TOOLS.rovo.configure(config, projectDir, []);

    sinon.assert.calledOnce(confirm);
    expect(result.files).to.deep.equal([{ path: "AGENTS.md", updated: false }]);
    expect(fs.readFileSync(path.join(projectDir, "AGENTS.md"), "utf8")).to.equal("User guidance");
  });
});
