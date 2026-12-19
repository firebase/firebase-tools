import { expect } from "chai";
import * as sinon from "sinon";

import {
  assertAccount,
  getAdditionalAccounts,
  getAllAccounts,
  getGlobalDefaultAccount,
  getProjectDefaultAccount,
  logout,
  recordCredentials,
  selectAccount,
} from "./auth";
import { authOrigin } from "./api";
import { configstore } from "./configstore";
import * as defaultCredentials from "./defaultCredentials";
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

  describe("logout", () => {
    const defaultAccount: Account = {
      user: { email: "default@test.com" },
      tokens: { access_token: "atok-default", refresh_token: "rtok-default" },
    };

    const additionalAccount: Account = {
      user: { email: "other@test.com" },
      tokens: { access_token: "atok-other", refresh_token: "rtok-other" },
    };

    beforeEach(() => {
      sandbox.stub(defaultCredentials, "clearCredentials");
    });

    it("clears activeProjects when logging out the only account", async () => {
      configstore.set("user", defaultAccount.user);
      configstore.set("tokens", defaultAccount.tokens);
      configstore.set("activeProjects", {
        "/path/project1": "proj-1",
      });

      nock(authOrigin()).get("/o/oauth2/revoke").query({ token: "rtok-default" }).reply(200, {});

      await logout("rtok-default");

      expect(configstore.get("user")).to.be.undefined;
      expect(configstore.get("activeProjects")).to.be.undefined;
    });

    it("clears only matching account projects when logging out an additional account", async () => {
      configstore.set("user", defaultAccount.user);
      configstore.set("tokens", defaultAccount.tokens);
      configstore.set("additionalAccounts", [additionalAccount]);
      configstore.set("activeAccounts", {
        "/path/other": "other@test.com",
        "/path/default": "default@test.com",
      });
      configstore.set("activeProjects", {
        "/path/other": "proj-other",
        "/path/default": "proj-default",
        "/path/unassigned": "proj-unassigned",
      });

      nock(authOrigin()).get("/o/oauth2/revoke").query({ token: "rtok-other" }).reply(200, {});

      await logout("rtok-other");

      expect(configstore.get("activeAccounts")).to.deep.equal({
        "/path/default": "default@test.com",
      });
      expect(configstore.get("activeProjects")).to.deep.equal({
        "/path/default": "proj-default",
        "/path/unassigned": "proj-unassigned",
      });
    });

    it("clears unassigned and default-account projects while keeping other-account projects when logging out the default account", async () => {
      configstore.set("user", defaultAccount.user);
      configstore.set("tokens", defaultAccount.tokens);
      configstore.set("additionalAccounts", [additionalAccount]);
      configstore.set("activeAccounts", {
        "/path/other": "other@test.com",
        "/path/default": "default@test.com",
      });
      configstore.set("activeProjects", {
        "/path/other": "proj-other",
        "/path/default": "proj-default",
        "/path/unassigned": "proj-unassigned",
      });

      nock(authOrigin()).get("/o/oauth2/revoke").query({ token: "rtok-default" }).reply(200, {});

      await logout("rtok-default");

      expect(configstore.get("activeAccounts")).to.deep.equal({
        "/path/other": "other@test.com",
      });
      expect(configstore.get("activeProjects")).to.deep.equal({
        "/path/other": "proj-other",
      });
    });

    it("clears all activeProjects when logging out all accounts sequentially", async () => {
      configstore.set("user", defaultAccount.user);
      configstore.set("tokens", defaultAccount.tokens);
      configstore.set("additionalAccounts", [additionalAccount]);
      configstore.set("activeAccounts", {
        "/path/other": "other@test.com",
      });
      configstore.set("activeProjects", {
        "/path/other": "proj-other",
        "/path/unassigned": "proj-unassigned",
      });

      nock(authOrigin()).get("/o/oauth2/revoke").query({ token: "rtok-default" }).reply(200, {});
      nock(authOrigin()).get("/o/oauth2/revoke").query({ token: "rtok-other" }).reply(200, {});

      await logout("rtok-default");
      await logout("rtok-other");

      expect(configstore.get("activeProjects")).to.be.undefined;
    });
  });

  describe("recordCredentials", () => {
    it("clears unassigned activeProjects when switching default account via login", () => {
      configstore.set("user", { email: "first@test.com" });
      configstore.set("additionalAccounts", [
        { user: { email: "other@test.com" }, tokens: { access_token: "atok-other" } },
      ]);
      configstore.set("activeAccounts", {
        "/path/other": "other@test.com",
      });
      configstore.set("activeProjects", {
        "/path/other": "proj-other",
        "/path/unassigned": "proj-first",
      });

      recordCredentials({
        user: { email: "second@test.com" },
        tokens: { access_token: "atok-second" },
        scopes: [],
      });

      expect(configstore.get("activeProjects")).to.deep.equal({
        "/path/other": "proj-other",
      });
    });

    it("preserves activeProjects when reauthenticating as the same account", () => {
      configstore.set("user", { email: "first@test.com" });
      configstore.set("activeProjects", {
        "/path/project1": "proj-1",
      });

      recordCredentials({
        user: { email: "first@test.com" },
        tokens: { access_token: "atok-refreshed" },
        scopes: [],
      });

      expect(configstore.get("activeProjects")).to.deep.equal({
        "/path/project1": "proj-1",
      });
    });
  });
});
