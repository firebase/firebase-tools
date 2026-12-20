import { expect } from "chai";
import nock from "../../../test/helpers/nock";
import { firebaseApiOrigin, rtdbManagementOrigin } from "../../../api";
import { McpContext } from "../../types";
import { toContent } from "../../util";
import { get_security_rules } from "./get_security_rules";

const PROJECT_ID = "my-project";
const INSTANCE = "my-project-default-rtdb";
const DATABASE_URL = `https://${INSTANCE}.europe-west1.firebasedatabase.app`;
const CONTEXT = { projectId: PROJECT_ID } as McpContext;

function mockProject(resources: { realtimeDatabaseInstance?: string }): void {
  nock(firebaseApiOrigin())
    .get(`/v1beta1/projects/${PROJECT_ID}`)
    .reply(200, { projectId: PROJECT_ID, resources });
}

function mockInstance(): void {
  nock(rtdbManagementOrigin())
    .get(`/v1beta/projects/${PROJECT_ID}/locations/-/instances/${INSTANCE}`)
    .reply(200, {
      name: `projects/${PROJECT_ID}/locations/europe-west1/instances/${INSTANCE}`,
      databaseUrl: DATABASE_URL,
    });
}

describe("get_security_rules", () => {
  afterEach(() => {
    nock.cleanAll();
  });

  it("should read rtdb rules from the URL of the default instance", async () => {
    const rules = '{"rules":{".read":false}}';
    mockProject({ realtimeDatabaseInstance: INSTANCE });
    mockInstance();
    nock(DATABASE_URL).get("/.settings/rules.json").reply(200, rules);

    const result = await get_security_rules.fn({ type: "rtdb" }, CONTEXT);

    expect(result).to.deep.equal(toContent(rules));
    expect(nock.isDone()).to.be.true;
  });

  it("should return an error if the rtdb rules cannot be fetched", async () => {
    mockProject({ realtimeDatabaseInstance: INSTANCE });
    mockInstance();
    nock(DATABASE_URL).get("/.settings/rules.json").reply(403);

    const result = await get_security_rules.fn({ type: "rtdb" }, CONTEXT);

    expect(result.isError).to.be.true;
    expect(result.content[0]).to.deep.include({
      text: "Error: Failed to fetch current rules. Code: 403",
    });
  });

  it("should return an error if there is no default rtdb instance", async () => {
    mockProject({});

    const result = await get_security_rules.fn({ type: "rtdb" }, CONTEXT);

    expect(result.isError).to.be.true;
    expect(result.content[0]).to.deep.include({
      text: `Error: No default RTDB instance found for project ${PROJECT_ID}`,
    });
  });
});
