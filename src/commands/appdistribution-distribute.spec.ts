import { expect } from "chai";
import * as fs from "fs-extra";
import * as sinon from "sinon";

import { command, CREATE_RELEASE_TEST_CONCURRENCY } from "./appdistribution-distribute";
import { AppDistributionClient } from "../appdistribution/client";
import * as distribution from "../appdistribution/distribution";
import { IntegrationState, Release, ReleaseTest } from "../appdistribution/types";
import * as auth from "../auth";
import * as utils from "../utils";

describe("appdistribution:distribute", () => {
  const app = "1:123456789:ios:abc123";
  const release: Release = {
    name: `projects/123456789/apps/${app}/releases/release-id`,
    releaseNotes: { text: "Existing notes" },
    displayVersion: "1.2.3",
    buildVersion: "42",
    createTime: new Date("2026-01-01T00:00:00Z"),
    firebaseConsoleUri: "https://console.firebase.google.com/project/test/appdistribution",
    testingUri: "https://appdistribution.firebase.google.com/testerapps/test/releases/release-id",
    binaryDownloadUri: "https://firebaseappdistribution.googleapis.com/app-binary-downloads/test",
  };

  let sandbox: sinon.SinonSandbox;
  let uploadStub: sinon.SinonStub;
  let updateReleaseNotesStub: sinon.SinonStub;
  let distributeStub: sinon.SinonStub;
  let createReleaseTestStub: sinon.SinonStubbedMember<AppDistributionClient["createReleaseTest"]>;
  let awaitTestResultsStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sandbox.stub(command, "prepare").resolves();
    sandbox.stub(auth, "setRefreshToken");
    sandbox.stub(fs, "statSync").returns({ isFile: () => true } as fs.Stats);
    sandbox.stub(utils, "logBullet");
    sandbox.stub(utils, "logSuccess");
    sandbox.stub(utils, "logWarning");
    uploadStub = sandbox.stub(distribution, "upload").resolves(release);
    updateReleaseNotesStub = sandbox
      .stub(AppDistributionClient.prototype, "updateReleaseNotes")
      .resolves(undefined);
    distributeStub = sandbox.stub(AppDistributionClient.prototype, "distribute").resolves();
    sandbox.stub(AppDistributionClient.prototype, "getAabInfo").resolves({
      name: `projects/123456789/apps/${app}/aabInfo`,
      integrationState: IntegrationState.INTEGRATED,
      testCertificate: null,
    });
    createReleaseTestStub = sandbox
      .stub(AppDistributionClient.prototype, "createReleaseTest")
      .resolves({
        name: "test-runs/test-id",
        deviceExecutions: [],
      });
    awaitTestResultsStub = sandbox.stub(distribution, "awaitTestResults").resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  for (const extension of ["ipa", "apk", "aab"]) {
    it(`returns the complete release for an ${extension.toUpperCase()} upload`, async () => {
      const result = await command.runner()(`app.${extension}`, {
        app,
        token: "test-token",
        json: true,
      });

      expect(result).to.deep.equal(release);
      expect(updateReleaseNotesStub).to.have.been.calledOnceWithExactly(release.name, "");
      expect(distributeStub).to.have.been.calledOnceWithExactly(release.name, [], []);
    });
  }

  it("returns the updated API release after setting notes and distributing", async () => {
    const updatedRelease = { ...release, releaseNotes: { text: "New notes" } };
    updateReleaseNotesStub.resolves(updatedRelease);

    const result = await command.runner()("app.ipa", {
      app,
      token: "test-token",
      json: true,
      releaseNotes: "New notes",
      groups: "qa,beta",
      testers: "tester@example.com",
    });

    expect(result).to.deep.equal(updatedRelease);
    expect(updateReleaseNotesStub).to.have.been.calledOnceWithExactly(release.name, "New notes");
    expect(distributeStub).to.have.been.calledOnceWithExactly(
      release.name,
      ["tester@example.com"],
      ["qa", "beta"],
    );
    sinon.assert.callOrder(uploadStub, updateReleaseNotesStub, distributeStub);
  });

  it("returns the release when no release notes update is requested", async () => {
    const result = await command.runner()("app.ipa", { app, token: "test-token" });

    expect(result).to.deep.equal(release);
    expect(result.releaseNotes).to.deep.equal({ text: "Existing notes" });
  });

  it("propagates an upload failure", async () => {
    uploadStub.rejects(new Error("upload failed"));

    await expect(
      command.runner()("app.ipa", { app, token: "test-token", json: true }),
    ).to.be.rejectedWith("upload failed");
    expect(updateReleaseNotesStub).not.to.have.been.called;
    expect(distributeStub).not.to.have.been.called;
  });

  it("propagates a release notes failure without distributing", async () => {
    updateReleaseNotesStub.rejects(new Error("notes failed"));

    await expect(
      command.runner()("app.ipa", { app, token: "test-token", json: true, releaseNotes: "Notes" }),
    ).to.be.rejectedWith("notes failed");
    expect(distributeStub).not.to.have.been.called;
  });

  it("propagates a distribution failure instead of returning the uploaded release", async () => {
    distributeStub.rejects(new Error("distribution failed"));

    await expect(
      command.runner()("app.ipa", { app, token: "test-token", json: true, groups: "qa" }),
    ).to.be.rejectedWith("distribution failed");
  });

  it("returns the release after blocking tests complete", async () => {
    const result = await command.runner()("app.apk", {
      app,
      token: "test-token",
      json: true,
      testDevices: "model=shiba,version=34,locale=en_US,orientation=portrait",
    });

    expect(result).to.deep.equal(release);
    expect(awaitTestResultsStub).to.have.been.calledOnce;
    sinon.assert.callOrder(distributeStub, awaitTestResultsStub);
  });

  it("propagates a blocking test failure", async () => {
    awaitTestResultsStub.rejects(new Error("test failed"));

    await expect(
      command.runner()("app.apk", {
        app,
        token: "test-token",
        json: true,
        testDevices: "model=shiba,version=34,locale=en_US,orientation=portrait",
      }),
    ).to.be.rejectedWith("test failed");
  });

  it("returns the release without waiting for non-blocking tests", async () => {
    const result = await command.runner()("app.apk", {
      app,
      token: "test-token",
      json: true,
      testDevices: "model=shiba,version=34,locale=en_US,orientation=portrait",
      testNonBlocking: true,
    });

    expect(result).to.deep.equal(release);
    expect(awaitTestResultsStub).not.to.have.been.called;
  });

  it("limits concurrent createReleaseTest requests when running multiple test cases", async () => {
    const testCaseIds = Array.from({ length: 12 }, (_, i) => `tc-${i + 1}`);
    let inFlight = 0;
    let maxInFlight = 0;

    createReleaseTestStub.callsFake(async (_releaseName, _devices, opts) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      return {
        name: `test-runs/${opts?.testCaseName}`,
        deviceExecutions: [],
      };
    });

    await command.runner()("app.apk", {
      app,
      token: "test-token",
      json: true,
      testDevices: "model=shiba,version=34,locale=en_US,orientation=portrait",
      testCaseIds: testCaseIds.join(","),
    });

    expect(createReleaseTestStub.callCount).to.equal(12);
    expect(maxInFlight).to.be.greaterThan(1);
    expect(maxInFlight).to.be.at.most(CREATE_RELEASE_TEST_CONCURRENCY);
    expect(awaitTestResultsStub).to.have.been.calledOnce;
    const passedTests = awaitTestResultsStub.firstCall.args[0] as ReleaseTest[];
    expect(passedTests).to.have.lengthOf(12);
    expect(passedTests.map((t) => t.name)).to.deep.equal(
      testCaseIds.map((id) => `test-runs/projects/123456789/apps/${app}/testCases/${id}`),
    );
  });

  it("propagates a createReleaseTest failure when running multiple test cases", async () => {
    createReleaseTestStub.onSecondCall().rejects(new Error("create test failed"));

    await expect(
      command.runner()("app.apk", {
        app,
        token: "test-token",
        json: true,
        testDevices: "model=shiba,version=34,locale=en_US,orientation=portrait",
        testCaseIds: "tc-1,tc-2,tc-3",
      }),
    ).to.be.rejectedWith("create test failed");
    expect(awaitTestResultsStub).not.to.have.been.called;
  });

  it("does not start queued createReleaseTest requests after a failure", async () => {
    const testCaseIds = Array.from({ length: 12 }, (_, i) => `tc-${i + 1}`);
    const started: string[] = [];
    const deferreds: Array<{
      resolve: (value: ReleaseTest) => void;
      reject: (err: Error) => void;
    }> = [];
    let notifyInitialBatchStarted!: () => void;
    const initialBatchStarted = new Promise<void>((resolve) => {
      notifyInitialBatchStarted = resolve;
    });

    createReleaseTestStub.callsFake((_releaseName, _devices, opts) => {
      started.push(opts?.testCaseName ?? "");
      return new Promise<ReleaseTest>((resolve, reject) => {
        deferreds.push({ resolve, reject });
        if (deferreds.length === CREATE_RELEASE_TEST_CONCURRENCY) {
          notifyInitialBatchStarted();
        }
      });
    });

    const runPromise = command.runner()("app.apk", {
      app,
      token: "test-token",
      json: true,
      testDevices: "model=shiba,version=34,locale=en_US,orientation=portrait",
      testCaseIds: testCaseIds.join(","),
    });

    await initialBatchStarted;
    expect(createReleaseTestStub.callCount).to.equal(CREATE_RELEASE_TEST_CONCURRENCY);

    deferreds[1].reject(new Error("create test failed"));
    await expect(runPromise).to.be.rejectedWith("create test failed");

    // Settle remaining in-flight requests (including a second failure) and verify
    // queued test cases never start and no unhandled rejection occurs.
    for (let i = 0; i < deferreds.length; i++) {
      if (i === 1) {
        continue;
      }
      if (i === 2) {
        deferreds[i].reject(new Error("secondary failure"));
      } else {
        deferreds[i].resolve({ name: `test-runs/${started[i]}`, deviceExecutions: [] });
      }
    }
    await new Promise((resolve) => setImmediate(resolve));

    expect(createReleaseTestStub.callCount).to.equal(CREATE_RELEASE_TEST_CONCURRENCY);
    expect(started).to.deep.equal(
      testCaseIds
        .slice(0, CREATE_RELEASE_TEST_CONCURRENCY)
        .map((id) => `projects/123456789/apps/${app}/testCases/${id}`),
    );
    expect(awaitTestResultsStub).not.to.have.been.called;
  });
});
