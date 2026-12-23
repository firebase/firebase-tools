import { expect } from "chai";
import nock from "../../../test/helpers/nock";
import { firebaseApiOrigin, rtdbManagementOrigin } from "../../../api";
import { McpContext } from "../../types";
import { toContent } from "../../util";
import { get_data } from "./get_data";
import { set_data } from "./set_data";

const PROJECT_ID = "my-project";
const DEFAULT_INSTANCE = `${PROJECT_ID}-default-rtdb`;
const LEGACY_URL = `https://${PROJECT_ID}.firebaseio.com`;
const EUROPE_URL = `https://${DEFAULT_INSTANCE}.europe-west1.firebasedatabase.app`;
const EMULATOR_HOST = "127.0.0.1:9000";
const DATA = '{"ada":true}';

function contextFor(projectId: string): McpContext {
  return { projectId, host: { logger: { debug: () => undefined } } } as unknown as McpContext;
}

function mockProject(resources: { realtimeDatabaseInstance?: string }): void {
  nock(firebaseApiOrigin())
    .get(`/v1beta1/projects/${PROJECT_ID}`)
    .reply(200, { projectId: PROJECT_ID, resources });
}

function mockInstance(instance: string, location: string, databaseUrl: string): void {
  nock(rtdbManagementOrigin())
    .get(`/v1beta/projects/${PROJECT_ID}/locations/-/instances/${instance}`)
    .reply(200, {
      name: `projects/${PROJECT_ID}/locations/${location}/instances/${instance}`,
      databaseUrl,
    });
}

function mockInstanceFailure(): void {
  nock(rtdbManagementOrigin())
    .get(`/v1beta/projects/${PROJECT_ID}/locations/-/instances/${DEFAULT_INSTANCE}`)
    .reply(403, {});
}

const TOOLS = [
  {
    name: "get_data",
    call: (args: { path: string; databaseUrl?: string }, projectId = PROJECT_ID) =>
      get_data.fn(args, contextFor(projectId)),
    mockData: (origin: string, path: string, query?: Record<string, string>) =>
      nock(origin).get(path).query(query).reply(200, DATA),
    success: toContent(DATA),
  },
  {
    name: "set_data",
    call: (args: { path: string; databaseUrl?: string }, projectId = PROJECT_ID) =>
      set_data.fn({ ...args, data: DATA }, contextFor(projectId)),
    mockData: (origin: string, path: string, query?: Record<string, string>) =>
      nock(origin).put(path).query(query).reply(200, {}),
    success: toContent("write successful!"),
  },
];

for (const { name, call, mockData, success } of TOOLS) {
  describe(`${name} database URL`, () => {
    afterEach(() => {
      delete process.env.FIREBASE_DATABASE_EMULATOR_HOST;
      nock.cleanAll();
    });

    for (const { kind, instance, location, databaseUrl } of [
      {
        kind: "us-central1",
        instance: DEFAULT_INSTANCE,
        location: "us-central1",
        databaseUrl: `https://${DEFAULT_INSTANCE}.firebaseio.com`,
      },
      {
        kind: "regional",
        instance: DEFAULT_INSTANCE,
        location: "europe-west1",
        databaseUrl: EUROPE_URL,
      },
      {
        kind: "legacy",
        instance: PROJECT_ID,
        location: "us-central1",
        databaseUrl: LEGACY_URL,
      },
    ]) {
      it(`should use the URL of a ${kind} default instance`, async () => {
        mockProject({ realtimeDatabaseInstance: instance });
        mockInstance(instance, location, databaseUrl);
        mockData(databaseUrl, "/users.json", {});

        expect(await call({ path: "/users" })).to.deep.equal(success);
        expect(nock.isDone()).to.be.true;
      });
    }

    it("should stay on the default instance when the path looks like a host", async () => {
      mockProject({ realtimeDatabaseInstance: DEFAULT_INSTANCE });
      mockInstance(DEFAULT_INSTANCE, "europe-west1", EUROPE_URL);
      mockData(EUROPE_URL, "//example.com/users.json");

      expect(await call({ path: "//example.com/users" })).to.deep.equal(success);
      expect(nock.isDone()).to.be.true;
    });

    it("should use the emulator and its namespace when the instance lookup succeeds", async () => {
      process.env.FIREBASE_DATABASE_EMULATOR_HOST = EMULATOR_HOST;
      mockProject({ realtimeDatabaseInstance: DEFAULT_INSTANCE });
      mockInstance(DEFAULT_INSTANCE, "europe-west1", EUROPE_URL);
      mockData(`http://${EMULATOR_HOST}`, "/users.json", { ns: DEFAULT_INSTANCE });

      expect(await call({ path: "/users" })).to.deep.equal(success);
      expect(nock.isDone()).to.be.true;
    });

    it("should use the emulator and its namespace when the instance lookup fails", async () => {
      process.env.FIREBASE_DATABASE_EMULATOR_HOST = EMULATOR_HOST;
      mockProject({ realtimeDatabaseInstance: DEFAULT_INSTANCE });
      mockInstanceFailure();
      mockData(`http://${EMULATOR_HOST}`, "/users.json", { ns: DEFAULT_INSTANCE });

      expect(await call({ path: "/users" })).to.deep.equal(success);
      expect(nock.isDone()).to.be.true;
    });

    it("should ask for a project or databaseUrl when there is neither", async () => {
      await expect(call({ path: "/users" }, "")).to.be.rejectedWith(
        /No active project.*`firebase_update_environment`.*`databaseUrl`/,
      );
    });

    it("should say so when the project has no default instance", async () => {
      mockProject({});

      await expect(call({ path: "/users" })).to.be.rejectedWith(
        /No default Realtime Database instance found for project my-project.*`firebase init database`/,
      );
    });

    it("should explain a failed project lookup", async () => {
      nock(firebaseApiOrigin()).get(`/v1beta1/projects/${PROJECT_ID}`).reply(403, {});

      await expect(call({ path: "/users" })).to.be.rejectedWith(
        /Failed to get Firebase project my-project.*`firebase_login`.*`databaseUrl`/,
      );
    });

    it("should explain a failed instance lookup", async () => {
      mockProject({ realtimeDatabaseInstance: DEFAULT_INSTANCE });
      mockInstanceFailure();

      await expect(call({ path: "/users" })).to.be.rejectedWith(
        /Failed to get instance details.*`firebase_login`.*`databaseUrl`/,
      );
    });

    it("should use an explicit databaseUrl without looking up the default instance", async () => {
      process.env.FIREBASE_DATABASE_EMULATOR_HOST = EMULATOR_HOST;
      mockData(EUROPE_URL, "//users.json");

      expect(await call({ path: "/users", databaseUrl: EUROPE_URL }, "")).to.deep.equal(success);
      expect(nock.isDone()).to.be.true;
    });
  });
}
