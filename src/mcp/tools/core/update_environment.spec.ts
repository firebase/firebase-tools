import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect } from "chai";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { Config } from "../../../config";
import { configstore } from "../../../configstore";
import * as projects from "../../../management/projects";
import { loadRC } from "../../../rc";
import { FirebaseMcpServer } from "../../index";
import { McpContext } from "../../types";
import { update_environment } from "./update_environment";

const EMAIL = "test@example.com";

describe("update_environment tool", () => {
  let tempDir: string;
  let oldDir: string;
  let newDir: string;
  let stored: Record<string, unknown>;
  let getProjectStub: sinon.SinonStub;
  let server: FirebaseMcpServer;

  const createProjectDir = (name: string, aliases?: Record<string, string>): string => {
    const dir = path.join(tempDir, name);
    fs.outputJsonSync(path.join(dir, "firebase.json"), {});
    if (aliases) fs.writeJsonSync(path.join(dir, ".firebaserc"), { projects: aliases });
    return dir;
  };

  const context = (): McpContext => {
    const options = { projectDir: server.cachedProjectDir, cwd: server.cachedProjectDir };
    return {
      projectId: "old-default",
      host: server,
      accountEmail: EMAIL,
      rc: loadRC(options),
      config: Config.load(options, true) || new Config({}, options),
      firebaseCliCommand: "firebase",
      isBillingEnabled: false,
    };
  };

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "update-environment-"));
    oldDir = createProjectDir("old", { default: "old-default", prod: "old-prod" });
    newDir = createProjectDir("new", { default: "new-default", prod: "new-prod" });

    stored = { user: { email: EMAIL }, tokens: { refresh_token: "a-token" } };
    sinon.stub(configstore, "get").callsFake((key: string) => stored[key]);
    sinon.stub(configstore, "set").callsFake((key: string, value?: unknown) => {
      stored[key] = value;
    });
    getProjectStub = sinon
      .stub(projects, "getProject")
      .callsFake((projectId) => Promise.resolve({ projectId } as projects.ProjectInfo));

    server = new FirebaseMcpServer({ projectRoot: oldDir });
    server.cachedProjectDir = oldDir;
    const [transport] = InMemoryTransport.createLinkedPair();
    await server.server.connect(transport);
  });

  afterEach(() => {
    sinon.restore();
    fs.removeSync(tempDir);
  });

  it("should change only the directory", async () => {
    await update_environment.fn({ project_dir: newDir }, context());

    expect(server.cachedProjectDir).to.equal(newDir);
    expect(stored.activeProjects).to.be.undefined;
    expect(await server.getProjectId()).to.equal("new-default");
  });

  it("should change only the project of the current directory", async () => {
    await update_environment.fn({ active_project: "prod" }, context());

    expect(server.cachedProjectDir).to.equal(oldDir);
    expect(stored.activeProjects).to.deep.equal({ [oldDir]: "prod" });
    expect(await server.getProjectId()).to.equal("old-prod");
  });

  it("should use the server directory when the config has none", async () => {
    const config = new Config({}, { cwd: tempDir });

    await update_environment.fn(
      { active_project: "prod", active_user_account: EMAIL },
      { ...context(), config },
    );

    expect(config.projectDir).to.be.undefined;
    expect(stored.activeProjects).to.deep.equal({ [oldDir]: "prod" });
    expect(stored.activeAccounts).to.deep.equal({ [oldDir]: EMAIL });
  });

  it("should save the project for the new directory when both are passed", async () => {
    await update_environment.fn({ project_dir: newDir, active_project: "other" }, context());

    expect(stored.activeProjects).to.deep.equal({ [newDir]: "other" });
    expect(await server.getProjectId()).to.equal("other");
  });

  it("should resolve an alias with the .firebaserc of the new directory", async () => {
    await update_environment.fn({ project_dir: newDir, active_project: "prod" }, context());

    expect(getProjectStub).to.have.been.calledOnceWithExactly("new-prod");
    expect(stored.activeProjects).to.deep.equal({ [newDir]: "prod" });
    expect(await server.getProjectId()).to.equal("new-prod");
  });

  it("should not use old aliases when the new directory has no .firebaserc", async () => {
    const bareDir = createProjectDir("bare");

    await update_environment.fn({ project_dir: bareDir, active_project: "prod" }, context());

    expect(getProjectStub).to.have.been.calledOnceWithExactly("prod");
    expect(stored.activeProjects).to.deep.equal({ [bareDir]: "prod" });
    expect(await server.getProjectId()).to.equal("prod");
  });

  it("should change nothing when the new directory does not exist", async () => {
    const result = await update_environment.fn(
      { project_dir: path.join(tempDir, "missing"), active_project: "prod" },
      context(),
    );

    expect(result.isError).to.be.true;
    expect(server.cachedProjectDir).to.equal(oldDir);
    expect(stored.activeProjects).to.be.undefined;
    expect(getProjectStub).to.not.have.been.called;
  });

  it("should save the project and account of a relative directory by absolute path", async () => {
    stored.additionalAccounts = [
      { user: { email: "second@example.com" }, tokens: { refresh_token: "b-token" } },
    ];

    await update_environment.fn(
      {
        project_dir: path.relative(process.cwd(), newDir),
        active_project: "prod",
        active_user_account: "second@example.com",
      },
      context(),
    );

    expect(server.cachedProjectDir).to.equal(newDir);
    expect(stored.activeProjects).to.deep.equal({ [newDir]: "prod" });
    expect(stored.activeAccounts).to.deep.equal({ [newDir]: "second@example.com" });
    expect(await server.getProjectId()).to.equal("new-prod");
  });
});
