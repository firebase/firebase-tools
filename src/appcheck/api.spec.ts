import { URLSearchParams } from "url";
import { expect } from "chai";
import * as sinon from "sinon";

import { ClientResponse } from "../apiv2";
import {
  batchGetProviderConfigs,
  client,
  createDebugToken,
  deleteDebugToken,
  listDebugTokens,
} from "./api";
import { DebugToken } from "./types";
import { FirebaseError } from "../error";

function mockResponse<T>(body: T): ClientResponse<T> {
  return { status: 200, response: new Response(), body };
}

describe("appcheck", () => {
  const projectNumber = "123456789";
  const appId = "1:123456789:web:abc123def456";
  const parent = `projects/${projectNumber}/apps/${appId}`;
  const debugTokenId = "debug-token-id-123";
  const debugTokenName = `${parent}/debugTokens/${debugTokenId}`;
  const dummyDebugToken: DebugToken = {
    name: debugTokenName,
    displayName: "My Debug Token",
    token: "00000000-0000-0000-0000-000000000000",
    updateTime: "2023-01-01T00:00:00Z",
  };

  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("createDebugToken", () => {
    it("should resolve with created DebugToken on success", async () => {
      const postStub = sandbox.stub(client, "post").resolves({ body: dummyDebugToken } as any);

      const result = await createDebugToken(
        projectNumber,
        appId,
        dummyDebugToken.displayName,
        dummyDebugToken.token,
      );

      expect(result).to.deep.equal(dummyDebugToken);
      expect(postStub.calledOnce).to.be.true;
      expect(postStub.firstCall.args[0]).to.match(/.*debugTokens.*/);
      expect(postStub.firstCall.args[1]).to.deep.equal({
        displayName: dummyDebugToken.displayName,
        token: dummyDebugToken.token,
      });
    });

    it("should throw error on failure", async () => {
      const postStub = sandbox.stub(client, "post").rejects(new FirebaseError("Invalid request"));

      await expect(
        createDebugToken(projectNumber, appId, dummyDebugToken.displayName, dummyDebugToken.token),
      ).to.be.rejectedWith(FirebaseError, "Invalid request");
      expect(postStub.calledOnce).to.be.true;
    });
  });

  describe("listDebugTokens", () => {
    it("should resolve with list of DebugTokens on success", async () => {
      const getStub = sandbox
        .stub(client, "get")
        .resolves({ body: { debugTokens: [dummyDebugToken] } } as any);

      const result = await listDebugTokens(projectNumber, appId);
      expect(result).to.deep.equal([dummyDebugToken]);
      expect(getStub.calledOnce).to.be.true;
      expect(getStub.firstCall.args[0]).to.match(/.*debugTokens.*/);
    });

    it("should handle pagination", async () => {
      const secondToken: DebugToken = {
        ...dummyDebugToken,
        name: `${parent}/debugTokens/token-2`,
      };
      const getStub = sandbox.stub(client, "get");
      getStub
        .onFirstCall()
        .resolves({ body: { debugTokens: [dummyDebugToken], nextPageToken: "page-2" } } as any);
      getStub.onSecondCall().resolves({ body: { debugTokens: [secondToken] } } as any);

      const result = await listDebugTokens(projectNumber, appId);
      expect(result).to.deep.equal([dummyDebugToken, secondToken]);
      expect(getStub.calledTwice).to.be.true;
      expect(getStub.secondCall.args[0]).to.match(/.*debugTokens.*/);
      expect(getStub.secondCall.args[1]).to.deep.equal({ queryParams: { pageToken: "page-2" } });
    });
  });

  describe("deleteDebugToken", () => {
    it("should resolve on success", async () => {
      const deleteStub = sandbox.stub(client, "delete").resolves({ body: {} } as any);

      await expect(deleteDebugToken(debugTokenName)).to.be.eventually.fulfilled;
      expect(deleteStub.calledOnce).to.be.true;
      expect(deleteStub.firstCall.args[0]).to.match(/.*debugTokens.*/);
    });
  });

  describe("batchGetProviderConfigs", () => {
    it("should return an empty array without calling the API when appIds is empty", async () => {
      const getStub = sandbox.stub(client, "get");

      const result = await batchGetProviderConfigs(projectNumber, "device-check", []);

      expect(result).to.deep.equal([]);
      expect(getStub.called).to.be.false;
    });

    it("should send repeated deduplicated names query params for the requested app IDs", async () => {
      const iosApp1 = `1:${projectNumber}:ios:aaa`;
      const iosApp2 = `1:${projectNumber}:ios:bbb`;
      const expectedConfigs = [
        {
          name: `projects/${projectNumber}/apps/${iosApp1}/deviceCheckConfig`,
          keyId: "ABC1234567",
          privateKeySet: true,
        },
        {
          name: `projects/${projectNumber}/apps/${iosApp2}/deviceCheckConfig`,
          privateKeySet: false,
        },
      ];
      const getStub = sandbox
        .stub(client, "get")
        .resolves(mockResponse({ configs: expectedConfigs }));

      const result = await batchGetProviderConfigs(projectNumber, "device-check", [
        iosApp1,
        iosApp1,
        iosApp2,
      ]);

      expect(result).to.deep.equal(expectedConfigs);
      expect(getStub.calledOnce).to.be.true;
      expect(getStub.firstCall.args[0]).to.equal(
        `projects/${projectNumber}/apps/-/deviceCheckConfig:batchGet`,
      );
      const queryParams = getStub.firstCall.args[1]?.queryParams as URLSearchParams;
      expect(queryParams).to.be.instanceOf(URLSearchParams);
      expect(queryParams.getAll("names")).to.deep.equal([
        `projects/${projectNumber}/apps/${iosApp1}/deviceCheckConfig`,
        `projects/${projectNumber}/apps/${iosApp2}/deviceCheckConfig`,
      ]);
    });

    it("should chunk requests in batches of 50 when given more than 50 app IDs", async () => {
      const appIds = Array.from({ length: 105 }, (_, i) => `1:${projectNumber}:web:app${i}`);
      const getStub = sandbox.stub(client, "get");
      getStub.onCall(0).resolves(
        mockResponse({
          configs: [
            {
              name: `projects/${projectNumber}/apps/${appIds[0]}/recaptchaEnterpriseConfig`,
              siteKey: "key-0",
            },
          ],
        }),
      );
      getStub.onCall(1).resolves(mockResponse({}));
      getStub.onCall(2).resolves(
        mockResponse({
          configs: [
            {
              name: `projects/${projectNumber}/apps/${appIds[104]}/recaptchaEnterpriseConfig`,
              siteKey: "key-104",
            },
          ],
        }),
      );

      const result = await batchGetProviderConfigs(projectNumber, "recaptcha-enterprise", appIds);

      expect(getStub.callCount).to.equal(3);
      expect(
        (getStub.getCall(0).args[1]?.queryParams as URLSearchParams).getAll("names"),
      ).to.have.lengthOf(50);
      expect(
        (getStub.getCall(1).args[1]?.queryParams as URLSearchParams).getAll("names"),
      ).to.have.lengthOf(50);
      expect(
        (getStub.getCall(2).args[1]?.queryParams as URLSearchParams).getAll("names"),
      ).to.deep.equal(
        appIds
          .slice(100)
          .map((id) => `projects/${projectNumber}/apps/${id}/recaptchaEnterpriseConfig`),
      );
      expect(result).to.deep.equal([
        {
          name: `projects/${projectNumber}/apps/${appIds[0]}/recaptchaEnterpriseConfig`,
          siteKey: "key-0",
        },
        {
          name: `projects/${projectNumber}/apps/${appIds[104]}/recaptchaEnterpriseConfig`,
          siteKey: "key-104",
        },
      ]);
    });
  });
});
