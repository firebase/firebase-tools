import { expect } from "chai";
import * as sinon from "sinon";

import nock from "../test/helpers/nock";
import { firebaseApiOrigin, rtdbManagementOrigin } from "../api";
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
      .patch("/projects.json", "null")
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
      .patch("/projects.json", { p1: null, p2: null })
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

  it("preserves ns=local in confirmation and requests when emulator host is localhost", async () => {
    process.env[Constants.FIREBASE_DATABASE_EMULATOR_HOST] = "localhost:9000";
    const confirmStub = sinon.stub(prompt, "confirm").resolves(true);

    nock(rtdbManagementOrigin())
      .get("/v1beta/projects/test-project/locations/-/instances/local")
      .reply(404, { error: { message: "Not found" } });

    const emulatorScope = nock("http://localhost:9000")
      .patch("/projects.json", "null")
      .query({
        ns: "local",
        print: "silent",
        writeSizeLimit: "tiny",
        disableTriggers: "false",
      })
      .reply(400, { error: "Payload too large" })
      .get("/projects.json")
      .query({
        ns: "local",
        shallow: "true",
        limitToFirst: "100",
      })
      .reply(200, { p1: true, p2: true })
      .patch("/projects.json", { p1: null, p2: null })
      .query({
        ns: "local",
        print: "silent",
        writeSizeLimit: "tiny",
        disableTriggers: "false",
      })
      .reply(204)
      .get("/projects.json")
      .query({
        ns: "local",
        shallow: "true",
        limitToFirst: "200",
      })
      .reply(200, null);

    await databaseRemove.runner()("/projects", {
      project: "test-project",
      instance: "local",
      force: true,
      nonInteractive: true,
    });

    expect(emulatorScope.isDone()).to.be.true;
    expect(confirmStub.calledOnce).to.be.true;
    expect(confirmStub.firstCall.args[0]).to.deep.include({
      message:
        "You are about to remove all data at http://localhost:9000/projects?ns=local. Are you sure?",
      force: true,
    });
  });

  it("routes the resolved default instance to the emulator instead of the production URL", async () => {
    process.env[Constants.FIREBASE_DATABASE_EMULATOR_HOST] = "localhost:9000";
    const confirmStub = sinon.stub(prompt, "confirm").resolves(true);
    const prodUrl = "https://default-instance.europe-west1.firebasedatabase.app";

    const projectScope = nock(firebaseApiOrigin())
      .get("/v1beta1/projects/test-project")
      .reply(200, {
        name: "projects/test-project",
        projectId: "test-project",
        projectNumber: "1234567890",
        resources: {
          realtimeDatabaseInstance: "default-instance",
        },
      });

    const mgmtScope = nock(rtdbManagementOrigin())
      .get("/v1beta/projects/test-project/locations/-/instances/default-instance")
      .reply(200, {
        name: "projects/test-project/locations/europe-west1/instances/default-instance",
        project: "test-project",
        databaseUrl: prodUrl,
        type: "default_database",
        state: "active",
      });

    const prodScope = nock(prodUrl).patch("/projects.json").query(true).reply(204);
    const emulatorScope = nock("http://localhost:9000")
      .patch("/projects.json", "null")
      .query({
        ns: "default-instance",
        print: "silent",
        writeSizeLimit: "tiny",
        disableTriggers: "false",
      })
      .reply(204);

    await databaseRemove.runner()("/projects", {
      project: "test-project",
      force: true,
      nonInteractive: true,
    });

    expect(projectScope.isDone()).to.be.true;
    expect(mgmtScope.isDone()).to.be.true;
    expect(emulatorScope.isDone()).to.be.true;
    expect(prodScope.isDone()).to.be.false;
    expect(confirmStub.calledOnce).to.be.true;
    expect(confirmStub.firstCall.args[0]).to.deep.include({
      message:
        "You are about to remove all data at http://localhost:9000/projects?ns=default-instance. Are you sure?",
      force: true,
    });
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
