import * as chai from "chai";
import * as sinon from "sinon";
import nock from "../test/helpers/nock";
import * as chaiAsPromised from "chai-as-promised";

import { getIssue, updateIssue } from "./issues";
import { State } from "./types";
import * as ensureApiEnabled from "../ensureApiEnabled";
import { FirebaseError } from "../error";
import { crashlyticsApiOrigin } from "../api";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("issues", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const requestProjectNumber = "1234567890";
  const issueId = "test_issue_id";

  beforeEach(() => {
    sinon.stub(ensureApiEnabled, "ensure").resolves();
  });

  afterEach(() => {
    sinon.restore();
    nock.cleanAll();
  });

  describe("getIssue", () => {
    afterEach(() => {
      nock.cleanAll();
    });

    it("should resolve with the response body on success", async () => {
      const mockResponse = { id: issueId, title: "Crash" };

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/issues/${issueId}`)
        .reply(200, mockResponse);

      const result = await getIssue(appId, issueId);

      expect(result).to.deep.equal(mockResponse);
      expect(nock.isDone()).to.be.true;
    });

    it("should throw a FirebaseError if the appId is invalid", async () => {
      const invalidAppId = "invalid-app-id";

      await expect(getIssue(invalidAppId, issueId)).to.be.rejectedWith(
        FirebaseError,
        "Unable to get the projectId from the AppId.",
      );
    });
  });

  describe("updateIssue", () => {
    it("should resolve with the updated issue on success", async () => {
      const state = State.CLOSED;
      const mockResponse = {
        id: issueId,
        state: state,
      };

      nock(crashlyticsApiOrigin())
        .patch(`/v1alpha/projects/${requestProjectNumber}/apps/${appId}/issues/${issueId}`, {
          state,
        })
        .query({ updateMask: "state" })
        .reply(200, mockResponse);

      const result = await updateIssue(appId, issueId, state);

      expect(result).to.deep.equal(mockResponse);
      expect(nock.isDone()).to.be.true;
    });

    it("should throw a FirebaseError if the appId is invalid", async () => {
      const invalidAppId = "invalid-app-id";
      await expect(updateIssue(invalidAppId, issueId, State.CLOSED)).to.be.rejectedWith(
        FirebaseError,
        "Unable to get the projectId from the AppId.",
      );
    });
  });
});
