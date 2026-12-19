import { expect } from "chai";
import * as sinon from "sinon";

import nock from "../test/helpers/nock";
import { rtdbManagementOrigin } from "../api";
import { command as databaseRemove } from "./database-remove";
import { Constants } from "../emulator/constants";
import { FirebaseError } from "../error";
import * as iam from "../gcp/iam";
import * as prompt from "../prompt";
import * as requireAuthModule from "../requireAuth";
import * as utils from "../utils";

describe("database:remove", () => {
  let prevEmulatorHost: string | undefined;

  beforeEach(() => {
    prevEmulatorHost = process.env[Constants.FIREBASE_DATABASE_EMULATOR_HOST];
    sinon.stub(requireAuthModule, "requireAuth").resolves("user@example.com");
    sinon.stub(iam, "testIamPermissions").resolves({ allowed: [], missing: [], passed: true });
  });

  afterEach(() => {
    if (prevEmulatorHost === undefined) {
      delete process.env[Constants.FIREBASE_DATABASE_EMULATOR_HOST];
    } else {
      process.env[Constants.FIREBASE_DATABASE_EMULATOR_HOST] = prevEmulatorHost;
    }
    sinon.restore();
    nock.cleanAll();
  });

  it("executes against the Realtime Database emulator when FIREBASE_DATABASE_EMULATOR_HOST is set", async () => {
    process.env[Constants.FIREBASE_DATABASE_EMULATOR_HOST] = "localhost:9000";
    const logBulletSpy = sinon.spy(utils, "logBullet");
    const logWarningSpy = sinon.spy(utils, "logWarning");
    const confirmStub = sinon.stub(prompt, "confirm").resolves(true);

    nock(rtdbManagementOrigin())
      .get("/v1beta/projects/test-project/locations/-/instances/test-instance")
      .reply(404, { error: { message: "Not found" } });

    const emulatorScope = nock("http://localhost:9000")
      .patch("/projects.json")
      .query({
        ns: "test-instance",
        print: "silent",
        writeSizeLimit: "tiny",
        disableTriggers: "false",
      })
      .reply(204);

    await databaseRemove.runner()("/projects", {
      project: "test-project",
      instance: "test-instance",
      force: true,
      nonInteractive: true,
    });

    expect(emulatorScope.isDone()).to.be.true;
    expect(logBulletSpy.calledOnce).to.be.true;
    expect(logBulletSpy.firstCall.args[0]).to.include("Database Emulator");
    expect(logWarningSpy.called).to.be.false;
    expect(confirmStub.calledOnce).to.be.true;
    expect(confirmStub.firstCall.args[0]).to.deep.include({
      message: `You are about to remove all data at http://localhost:9000/projects?ns=test-instance. Are you sure?`,
      force: true,
    });
  });

  it("performs chunked deletes against the Realtime Database emulator with namespace and disableTriggers", async () => {
    process.env[Constants.FIREBASE_DATABASE_EMULATOR_HOST] = "localhost:9000";
    sinon.stub(prompt, "confirm").resolves(true);

    nock(rtdbManagementOrigin())
      .get("/v1beta/projects/test-project/locations/-/instances/test-instance")
      .reply(404, { error: { message: "Not found" } });

    const emulatorScope = nock("http://localhost:9000")
      .patch("/projects.json")
      .query({
        ns: "test-instance",
        print: "silent",
        writeSizeLimit: "tiny",
        disableTriggers: "true",
      })
      .reply(400, { error: "Payload too large" })
      .get("/projects.json")
      .query({
        ns: "test-instance",
        shallow: "true",
        limitToFirst: "100",
      })
      .reply(200, { p1: true, p2: true })
      .patch("/projects.json")
      .query({
        ns: "test-instance",
        print: "silent",
        writeSizeLimit: "tiny",
        disableTriggers: "true",
      })
      .reply(204)
      .get("/projects.json")
      .query({
        ns: "test-instance",
        shallow: "true",
        limitToFirst: "200",
      })
      .reply(200, null);

    await databaseRemove.runner()("/projects", {
      project: "test-project",
      instance: "test-instance",
      disableTriggers: true,
      force: true,
      nonInteractive: true,
    });

    expect(emulatorScope.isDone()).to.be.true;
  });

  it("rejects paths that do not start with /", async () => {
    delete process.env[Constants.FIREBASE_DATABASE_EMULATOR_HOST];
    nock(rtdbManagementOrigin())
      .get("/v1beta/projects/test-project/locations/-/instances/test-instance")
      .reply(200, {
        name: "projects/test-project/locations/us-central1/instances/test-instance",
        project: "test-project",
        databaseUrl: "https://test-instance.firebaseio.com",
        type: "default_database",
        state: "active",
      });

    await expect(
      databaseRemove.runner()("projects", {
        project: "test-project",
        instance: "test-instance",
        force: true,
        nonInteractive: true,
      }),
    ).to.be.rejectedWith(FirebaseError, "Path must begin with /");
  });
});
