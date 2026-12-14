import { expect } from "chai";
import * as sinon from "sinon";
import nock from "../../../test/helpers/nock";
import { validate_security_rules } from "./validate_security_rules";
import * as defaultInstance from "../../../getDefaultDatabaseInstance";
import { rtdbManagementOrigin } from "../../../api";
import { Config } from "../../../config";
import { McpContext } from "../../types";

const PROJECT_ID = "demo-project";
const INSTANCE = "demo-project-default-rtdb";
const RTDB_ORIGIN = `https://${INSTANCE}.europe-west1.firebasedatabase.app`;
const RULES = '{\n  "rules": { ".read": false, ".write": false }\n}\n';

describe("validate_security_rules tool", () => {
  let readProjectFile: sinon.SinonStub;
  let context: McpContext;

  beforeEach(() => {
    sinon.stub(defaultInstance, "getDefaultDatabaseInstance").resolves(INSTANCE);
    const config = new Config({}, { projectDir: "/test-dir", cwd: "/test-dir" });
    readProjectFile = sinon.stub(config, "readProjectFile").returns(RULES);
    context = {
      projectId: PROJECT_ID,
      config,
      host: { cachedProjectDir: "/test-dir", logger: { debug: sinon.stub() } },
    } as unknown as McpContext;
  });

  afterEach(() => {
    sinon.restore();
    nock.cleanAll();
  });

  function mockInstanceDetails(): void {
    nock(rtdbManagementOrigin())
      .get(`/v1beta/projects/${PROJECT_ID}/locations/-/instances/${INSTANCE}`)
      .reply(200, {
        name: `projects/${PROJECT_ID}/locations/europe-west1/instances/${INSTANCE}`,
        project: PROJECT_ID,
        databaseUrl: RTDB_ORIGIN,
        type: "DEFAULT_DATABASE",
        state: "ACTIVE",
      });
  }

  function mockDryRun(status: number, body: Record<string, unknown> = {}): void {
    nock(RTDB_ORIGIN)
      .put("/.settings/rules.json", RULES)
      .query({ dryRun: "true" })
      .reply(status, body);
  }

  it("sends source_file contents to the rtdb dry run", async () => {
    mockInstanceDetails();
    mockDryRun(200);

    const result = await validate_security_rules.fn(
      { type: "rtdb", source_file: "database.rules.json" },
      context,
    );

    expect(readProjectFile).to.have.been.calledWith("database.rules.json");
    expect(result).to.deep.equal({
      content: [{ type: "text", text: "The inputted rules are valid!" }],
    });
    expect(nock.isDone()).to.be.true;
  });

  it("sends inline source to the rtdb dry run", async () => {
    mockInstanceDetails();
    mockDryRun(200);

    const result = await validate_security_rules.fn({ type: "rtdb", source: RULES }, context);

    expect(result.isError).to.be.undefined;
    expect(nock.isDone()).to.be.true;
  });

  it("returns the syntax error when the dry run rejects the rules", async () => {
    mockInstanceDetails();
    mockDryRun(400, { error: "Line 2: Expected '}'" });

    const result = await validate_security_rules.fn(
      { type: "rtdb", source_file: "database.rules.json" },
      context,
    );

    expect(result.isError).to.be.true;
    expect(result.content[0]).to.deep.include({
      text: "Error: Syntax error in database rules:\n\nLine 2: Expected '}'",
    });
    expect(nock.isDone()).to.be.true;
  });

  it("returns an error when the project has no default rtdb instance", async () => {
    (defaultInstance.getDefaultDatabaseInstance as sinon.SinonStub).resolves("");

    const result = await validate_security_rules.fn({ type: "rtdb", source: RULES }, context);

    expect(result.isError).to.be.true;
    expect(result.content[0]).to.deep.include({
      text: `Error: No default Realtime Database instance found for project ${PROJECT_ID}`,
    });
  });

  it("returns an error when the default rtdb instance lookup fails", async () => {
    (defaultInstance.getDefaultDatabaseInstance as sinon.SinonStub).rejects(
      new Error("permission denied"),
    );

    const result = await validate_security_rules.fn({ type: "rtdb", source: RULES }, context);

    expect(result.isError).to.be.true;
    expect(result.content[0]).to.deep.include({
      text: "Error: Failed to look up the default Realtime Database instance: permission denied",
    });
  });

  it("rejects an absolute source_file path without reading it", async () => {
    const result = await validate_security_rules.fn(
      { type: "firestore", source_file: "/etc/passwd" },
      context,
    );

    expect(result.isError).to.be.true;
    expect(result.content[0]).to.deep.include({
      text: "Error: Cannot read files outside of the project directory.",
    });
    expect(readProjectFile).to.not.have.been.called;
  });

  it("rejects a source_file that escapes the project directory without reading it", async () => {
    const result = await validate_security_rules.fn(
      { type: "firestore", source_file: "../../../etc/passwd" },
      context,
    );

    expect(result.isError).to.be.true;
    expect(result.content[0]).to.deep.include({
      text: "Error: Cannot read files outside of the project directory.",
    });
    expect(readProjectFile).to.not.have.been.called;
  });
});
