import { expect } from "chai";
import * as sinon from "sinon";

import * as apiv2 from "./apiv2";
import { googleOrigin } from "./api";
import * as auth from "./auth";
import {
  assertAccount,
  getAdditionalAccounts,
  getAllAccounts,
  getGlobalDefaultAccount,
  getProjectDefaultAccount,
  loginRemotelyComplete,
  selectAccount,
} from "./auth";
import { configstore } from "./configstore";
import { FirebaseError } from "./error";
import nock from "./test/helpers/nock";
import { Account } from "./types/auth";

describe("auth", () => {
  const sandbox: sinon.SinonSandbox = sinon.createSandbox();

  let fakeConfigStore: any = {};

  beforeEach(() => {
    const configstoreGetStub = sandbox.stub(configstore, "get");
    configstoreGetStub.callsFake((key: string) => {
      return fakeConfigStore[key];
    });

    const configstoreSetStub = sandbox.stub(configstore, "set");
    configstoreSetStub.callsFake((...values: any) => {
      fakeConfigStore[values[0]] = values[1];
    });

    const configstoreDeleteStub = sandbox.stub(configstore, "delete");
    configstoreDeleteStub.callsFake((key: string) => {
      delete fakeConfigStore[key];
    });
  });

  afterEach(() => {
    fakeConfigStore = {};
    nock.cleanAll();
    sandbox.restore();
  });

  describe("no accounts", () => {
    it("returns no global account when config is empty", () => {
      const account = getGlobalDefaultAccount();
      expect(account).to.be.undefined;
    });
  });

  describe("single account", () => {
    const defaultAccount: Account = {
      user: {
        email: "test@test.com",
      },
      tokens: {
        access_token: "abc1234",
      },
    };

    beforeEach(() => {
      configstore.set("user", defaultAccount.user);
      configstore.set("tokens", defaultAccount.tokens);
    });

    it("returns global default account", () => {
      const account = getGlobalDefaultAccount();
      expect(account).to.deep.equal(defaultAccount);
    });

    it("returns no additional accounts", () => {
      const additional = getAdditionalAccounts();
      expect(additional.length).to.equal(0);
    });

    it("returns exactly one total account", () => {
      const all = getAllAccounts();
      expect(all.length).to.equal(1);
      expect(all[0]).to.deep.equal(defaultAccount);
    });
  });

  describe("multi account", () => {
    const defaultAccount: Account = {
      user: {
        email: "test@test.com",
      },
      tokens: {
        access_token: "abc1234",
      },
    };

    const additionalUser1: Account = {
      user: {
        email: "test1@test.com",
      },
      tokens: {
        access_token: "token1",
      },
    };

    const additionalUser2: Account = {
      user: {
        email: "test2@test.com",
      },
      tokens: {
        access_token: "token2",
      },
    };

    const additionalAccounts: Account[] = [additionalUser1, additionalUser2];

    const activeAccounts = {
      "/path/project1": "test1@test.com",
    };

    beforeEach(() => {
      configstore.set("user", defaultAccount.user);
      configstore.set("tokens", defaultAccount.tokens);
      configstore.set("additionalAccounts", additionalAccounts);
      configstore.set("activeAccounts", activeAccounts);
    });

    it("returns global default account", () => {
      const account = getGlobalDefaultAccount();
      expect(account).to.deep.equal(defaultAccount);
    });

    it("returns additional accounts", () => {
      const additional = getAdditionalAccounts();
      expect(additional).to.deep.equal(additionalAccounts);
    });

    it("returns all accounts", () => {
      const all = getAllAccounts();
      expect(all).to.deep.equal([defaultAccount, ...additionalAccounts]);
    });

    it("respects project default when present", () => {
      const account = getProjectDefaultAccount("/path/project1");
      expect(account).to.deep.equal(additionalUser1);
    });

    it("ignores project default when not present", () => {
      const account = getProjectDefaultAccount("/path/project2");
      expect(account).to.deep.equal(defaultAccount);
    });

    it("prefers account flag to project root", () => {
      const account = selectAccount("test2@test.com", "/path/project1");
      expect(account).to.deep.equal(additionalUser2);
    });
  });

  describe("assertAccount", () => {
    const defaultAccount: Account = {
      user: {
        email: "test@test.com",
      },
      tokens: {
        access_token: "abc1234",
      },
    };

    beforeEach(() => {
      configstore.set("user", defaultAccount.user);
      configstore.set("tokens", defaultAccount.tokens);
    });

    it("should not throw an error if the account exists", () => {
      expect(() => assertAccount("test@test.com")).to.not.throw();
    });

    it("should throw an error if the account does not exist", () => {
      expect(() => assertAccount("nonexistent@test.com")).to.throw(
        "Account nonexistent@test.com does not exist",
      );
    });
  });

  describe("TLS and network errors during authentication", () => {
    function callRealGetAccessToken(
      refreshToken: string,
      authScopes: string[],
    ): ReturnType<typeof auth.getAccessToken> {
      const fn = auth.getAccessToken as typeof auth.getAccessToken & {
        wrappedMethod?: typeof auth.getAccessToken;
      };
      const target = fn.wrappedMethod ?? fn;
      return target.call(auth, refreshToken, authScopes);
    }

    it("surfaces SSL/TLS certificate errors from getAccessToken instead of invalid credential errors", async () => {
      nock(googleOrigin()).post("/oauth2/v3/token").once().replyWithError({
        message: "self-signed certificate in certificate chain",
        code: "SELF_SIGNED_CERT_IN_CHAIN",
      });

      const err = await callRealGetAccessToken("valid-refresh-token", []).then(
        () => expect.fail("getAccessToken should have failed"),
        (e: FirebaseError) => e,
      );

      expect(err).to.be.instanceOf(FirebaseError);
      expect(err.message).to.include("SSL/TLS certificate error");
      expect(err.message).to.include("NODE_EXTRA_CA_CERTS");
      expect(err.message).to.not.include("Your credentials are no longer valid");
      expect(nock.isDone()).to.be.true;
    });

    it("surfaces transport errors from getAccessToken without masking as invalid credentials", async () => {
      const transportErr = new FirebaseError("Failed to make request to https://example.com", {
        original: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      });
      sandbox.stub(apiv2.Client.prototype, "request").rejects(transportErr);

      const err = await callRealGetAccessToken("valid-refresh-token", []).then(
        () => expect.fail("getAccessToken should have failed"),
        (e: FirebaseError) => e,
      );

      expect(err).to.equal(transportErr);
      expect(err.message).to.not.include("Your credentials are no longer valid");
    });

    it("still supports --token passthrough when OAuth returns HTTP 400", async () => {
      sandbox.stub(apiv2.Client.prototype, "request").resolves({
        status: 400,
        response: new Response(),
        body: { error: "invalid_request" },
      });

      const tokens = await callRealGetAccessToken("ci-token-value", []);
      expect(tokens).to.deep.equal({ access_token: "ci-token-value" });
    });

    it("still throws invalid credential error for invalid_rapt responses", async () => {
      sandbox.stub(apiv2.Client.prototype, "request").resolves({
        status: 400,
        response: new Response(),
        body: { error: "invalid_grant", error_subtype: "invalid_rapt" },
      });

      const err = await callRealGetAccessToken("reauth-needed-token", []).then(
        () => expect.fail("getAccessToken should have failed"),
        (e: FirebaseError) => e,
      );

      expect(err).to.be.instanceOf(FirebaseError);
      expect(err.message).to.include("Authentication Error: Your credentials are no longer valid");
    });

    it("surfaces SSL/TLS certificate errors from loginRemotelyComplete", async () => {
      const tlsErr = new FirebaseError(
        "Failed to make request to https://accounts.google.com/o/oauth2/token: SSL/TLS certificate error (self-signed certificate). If you are behind a proxy or using a custom CA, set the NODE_EXTRA_CA_CERTS environment variable to the path of your CA certificate.",
        {
          original: Object.assign(new Error("self-signed certificate"), {
            code: "DEPTH_ZERO_SELF_SIGNED_CERT",
          }),
        },
      );
      sandbox.stub(apiv2.Client.prototype, "request").rejects(tlsErr);

      const err = await loginRemotelyComplete("auth-code", "verifier").then(
        () => expect.fail("loginRemotelyComplete should have failed"),
        (e: FirebaseError) => e,
      );

      expect(err).to.equal(tlsErr);
      expect(err.message).to.include("SSL/TLS certificate error");
      expect(err.message).to.include("NODE_EXTRA_CA_CERTS");
    });

    it("still throws unable-to-authenticate error when loginRemotelyComplete fails with an HTTP error", async () => {
      const httpErr = new FirebaseError("Request had HTTP Error: 400", {
        status: 400,
        context: { body: { error: "invalid_grant" } },
      });
      sandbox.stub(apiv2.Client.prototype, "request").rejects(httpErr);

      const err = await loginRemotelyComplete("bad-code", "verifier").then(
        () => expect.fail("loginRemotelyComplete should have failed"),
        (e: FirebaseError) => e,
      );

      expect(err).to.be.instanceOf(FirebaseError);
      expect(err.message).to.equal(
        "Unable to authenticate using the provided code. Please try again.",
      );
    });
  });
});
