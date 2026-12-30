import { expect } from "chai";
import * as sinon from "sinon";

import { githubApiOrigin, iamOrigin, resourceManagerOrigin } from "../../../api";
import * as auth from "../../../auth";
import * as hostingApi from "../../../hosting/api";
import * as prompt from "../../../prompt";
import nock from "../../../test/helpers/nock";
import * as utils from "../../../utils";
import { Setup } from "../..";
import { initGitHub } from "./github";

const PROJECT_ID = "test-project";
const REPO = "test-owner/test-repo";
const REPO_ID = "1234";
const ACCOUNT_ID = `github-action-${REPO_ID}`;
const ACCOUNT_EMAIL = `${ACCOUNT_ID}@${PROJECT_ID}.iam.gserviceaccount.com`;
const ACCOUNTS_PATH = `/v1/projects/${PROJECT_ID}/serviceAccounts`;
const KEYS_PATH = `${ACCOUNTS_PATH}/${ACCOUNT_EMAIL}/keys`;
const KEY_ATTEMPTS = 8;

describe("hosting github init", () => {
  let sandbox: sinon.SinonSandbox;
  let ensureApiEnabledStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    ensureApiEnabledStub = sandbox.stub(hostingApi, "ensureApiEnabled").resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("should reject without ensuring Hosting API when projectId is missing", async () => {
    const setup: Setup = {
      config: { hosting: { public: "public" } },
      rcfile: { projects: {}, targets: {}, etags: {} },
      instructions: [],
    };

    await expect(initGitHub(setup)).to.be.rejectedWith(
      /Could not determine Project ID, can't set up GitHub workflow/,
    );
    expect(ensureApiEnabledStub.called).to.be.false;
  });

  it("should reject without ensuring Hosting API when Hosting config is missing", async () => {
    const setup: Setup = {
      config: {},
      rcfile: { projects: {}, targets: {}, etags: {} },
      projectId: "test-project",
      instructions: [],
    };

    await expect(initGitHub(setup)).to.be.rejectedWith(
      /Didn't find a Hosting config in firebase\.json/,
    );
    expect(ensureApiEnabledStub.called).to.be.false;
  });

  it("should ensure Hosting API is enabled before authenticating when firebase.json has hosting", async () => {
    const setup: Setup = {
      config: { hosting: { public: "public" } },
      rcfile: { projects: {}, targets: {}, etags: {} },
      projectId: "test-project",
      instructions: [],
    };
    const stopError = new Error("stop-after-api-check");
    const loginGithubStub = sandbox.stub(auth, "loginGithub").rejects(stopError);

    await expect(initGitHub(setup)).to.be.rejectedWith(stopError);
    expect(ensureApiEnabledStub).to.have.been.calledOnceWith("test-project");
    expect(ensureApiEnabledStub.calledBefore(loginGithubStub)).to.be.true;
  });

  it("should ensure Hosting API is enabled when hosting config comes from featureInfo", async () => {
    const setup: Setup = {
      config: {},
      rcfile: { projects: {}, targets: {}, etags: {} },
      projectId: "test-project",
      featureInfo: { hosting: { public: "public", spa: false } },
      instructions: [],
    };
    const stopError = new Error("stop-after-api-check");
    const loginGithubStub = sandbox.stub(auth, "loginGithub").rejects(stopError);

    await expect(initGitHub(setup)).to.be.rejectedWith(stopError);
    expect(ensureApiEnabledStub).to.have.been.calledOnceWith("test-project");
    expect(ensureApiEnabledStub.calledBefore(loginGithubStub)).to.be.true;
  });

  describe("service account key", () => {
    const NOT_FOUND = { error: { message: `Service account ${ACCOUNT_EMAIL} does not exist.` } };
    const NOT_ALLOWED = { error: { message: "Key creation is not allowed" } };
    const KEY = { privateKeyData: Buffer.from("{}").toString("base64") };

    let confirmStub: sinon.SinonStub;

    beforeEach(() => {
      const origRetryWithBackoff = utils.retryWithBackoff;
      sandbox
        .stub(utils, "retryWithBackoff")
        .callsFake((fn, opts) => origRetryWithBackoff(fn, { ...opts, delay: 1, maxDelay: 1 }));
      sandbox.stub(auth, "loginGithub").resolves("gh-token");
      sandbox.stub(prompt, "input").callsFake(async (opts) => {
        // The prompt's validator also fetches the repository's public key.
        await (opts as { validate: (repo: string) => Promise<boolean> }).validate(REPO);
        return REPO;
      });
      // The first confirm comes right after the secret upload; stop there.
      confirmStub = sandbox.stub(prompt, "confirm").rejects(new Error("stop-after-upload"));

      nock(githubApiOrigin()).get("/user").reply(200, { login: "test-owner" });
      nock(githubApiOrigin())
        .get(`/repos/${REPO}/actions/secrets/public-key`)
        .query({ type: "owner" })
        .reply(200, { key: Buffer.alloc(32, 9).toString("base64"), key_id: "key-id" });
      nock(githubApiOrigin())
        .get(`/repos/${REPO}`)
        .reply(200, { default_branch: "main", id: REPO_ID });
    });

    afterEach(() => {
      nock.cleanAll();
    });

    function mockCreateAccount(): void {
      nock(iamOrigin()).post(ACCOUNTS_PATH).reply(200, { email: ACCOUNT_EMAIL });
    }

    function mockGrantRoles(): void {
      nock(resourceManagerOrigin())
        .post(`/v1/projects/${PROJECT_ID}:getIamPolicy`)
        .reply(200, { bindings: [] });
      nock(resourceManagerOrigin())
        .post(
          `/v1/projects/${PROJECT_ID}:setIamPolicy`,
          (body: { policy: { bindings: { members: string[] }[] } }) =>
            body.policy.bindings.length > 0 &&
            body.policy.bindings.every((b) => b.members[0] === `serviceAccount:${ACCOUNT_EMAIL}`),
        )
        .reply(200, {});
    }

    function runInit(): Promise<void> {
      return initGitHub({
        config: { hosting: { public: "public" } },
        rcfile: { projects: {}, targets: {}, etags: {} },
        projectId: PROJECT_ID,
        instructions: [],
      });
    }

    it("should retry the key request while the new service account is not visible yet", async () => {
      mockCreateAccount();
      mockGrantRoles();
      nock(iamOrigin()).post(KEYS_PATH).times(2).reply(404, NOT_FOUND);
      nock(iamOrigin()).post(KEYS_PATH).reply(200, KEY);
      nock(githubApiOrigin())
        .put(`/repos/${REPO}/actions/secrets/FIREBASE_SERVICE_ACCOUNT_TEST_PROJECT`)
        .reply(201, {});

      await expect(runInit()).to.be.rejectedWith("stop-after-upload");
      expect(nock.isDone()).to.be.true;
    });

    it("should grant roles without looking up the new service account", async () => {
      const lookup = nock(iamOrigin())
        .get(`${ACCOUNTS_PATH}/${ACCOUNT_EMAIL}`)
        .reply(404, NOT_FOUND);
      mockCreateAccount();
      mockGrantRoles();
      nock(iamOrigin()).post(KEYS_PATH).reply(200, KEY);
      nock(githubApiOrigin())
        .put(`/repos/${REPO}/actions/secrets/FIREBASE_SERVICE_ACCOUNT_TEST_PROJECT`)
        .reply(201, {});

      await expect(runInit()).to.be.rejectedWith("stop-after-upload");
      expect(lookup.isDone()).to.be.false;
    });

    it("should report the key error when the service account never becomes visible", async () => {
      mockCreateAccount();
      mockGrantRoles();
      const attempts = nock(iamOrigin()).post(KEYS_PATH).times(KEY_ATTEMPTS).reply(404, NOT_FOUND);
      const listKeys = nock(iamOrigin()).get(KEYS_PATH).reply(200, {});

      await expect(runInit()).to.be.rejectedWith(/does not exist/);
      expect(attempts.isDone()).to.be.true;
      expect(listKeys.isDone()).to.be.false;
      expect(confirmStub.called).to.be.false;
    });

    it("should not retry other key errors or hide them when listing keys fails", async () => {
      mockCreateAccount();
      mockGrantRoles();
      nock(iamOrigin()).post(KEYS_PATH).reply(400, NOT_ALLOWED);
      const secondAttempt = nock(iamOrigin()).post(KEYS_PATH).reply(200, KEY);
      nock(iamOrigin())
        .get(KEYS_PATH)
        .reply(403, { error: { message: "list failed" } });

      await expect(runInit()).to.be.rejectedWith(/Key creation is not allowed/);
      expect(secondAttempt.isDone()).to.be.false;
    });

    it("should report the key error when the service account has no keys", async () => {
      mockCreateAccount();
      mockGrantRoles();
      nock(iamOrigin()).post(KEYS_PATH).reply(400, NOT_ALLOWED);
      nock(iamOrigin()).get(KEYS_PATH).reply(200, {});

      await expect(runInit()).to.be.rejectedWith(/Key creation is not allowed/);
    });

    it("should explain when the service account has the max number of keys", async () => {
      mockCreateAccount();
      mockGrantRoles();
      nock(iamOrigin())
        .post(KEYS_PATH)
        .reply(400, { error: { message: "Precondition check failed." } });
      nock(iamOrigin())
        .get(KEYS_PATH)
        .reply(200, { keys: Array(10).fill(KEY) });

      await expect(runInit()).to.be.rejectedWith(/already contains the max number of keys: 10/);
    });

    it("should not recreate the service account when only the error text contains 429", async () => {
      mockCreateAccount();
      mockGrantRoles();
      nock(iamOrigin())
        .post(KEYS_PATH)
        .reply(400, { error: { message: "Precondition check failed for github-action-14290." } });
      const deletion = nock(iamOrigin()).delete(`${ACCOUNTS_PATH}/${ACCOUNT_EMAIL}`).reply(200, {});
      nock(iamOrigin())
        .get(KEYS_PATH)
        .reply(200, { keys: Array(10).fill(KEY) });

      await expect(runInit()).to.be.rejectedWith(/already contains the max number of keys: 10/);
      expect(deletion.isDone()).to.be.false;
    });

    it("should recreate the service account when the key request is rate limited", async () => {
      mockCreateAccount();
      mockGrantRoles();
      nock(iamOrigin())
        .post(KEYS_PATH)
        .reply(429, { error: { message: "Quota exceeded" } });
      nock(iamOrigin()).delete(`${ACCOUNTS_PATH}/${ACCOUNT_EMAIL}`).reply(200, {});
      mockCreateAccount();
      mockGrantRoles();
      nock(iamOrigin()).post(KEYS_PATH).reply(200, KEY);
      nock(githubApiOrigin())
        .put(`/repos/${REPO}/actions/secrets/FIREBASE_SERVICE_ACCOUNT_TEST_PROJECT`)
        .reply(201, {});

      await expect(runInit()).to.be.rejectedWith("stop-after-upload");
      expect(nock.isDone()).to.be.true;
    });

    it("should reuse a service account that already exists", async () => {
      nock(iamOrigin())
        .post(ACCOUNTS_PATH)
        .reply(409, { error: { message: "Already exists" } });
      mockGrantRoles();
      nock(iamOrigin()).post(KEYS_PATH).reply(200, KEY);
      nock(githubApiOrigin())
        .put(`/repos/${REPO}/actions/secrets/FIREBASE_SERVICE_ACCOUNT_TEST_PROJECT`)
        .reply(201, {});

      await expect(runInit()).to.be.rejectedWith("stop-after-upload");
      expect(nock.isDone()).to.be.true;
    });

    it("should report a create error when only its text contains 409", async () => {
      nock(iamOrigin())
        .post(ACCOUNTS_PATH)
        .reply(403, { error: { message: "Permission denied on project app-409" } });
      const listKeys = nock(iamOrigin())
        .get(KEYS_PATH)
        .reply(200, { keys: Array(10).fill(KEY) });
      const policy = nock(resourceManagerOrigin())
        .post(`/v1/projects/${PROJECT_ID}:getIamPolicy`)
        .reply(403, { error: { message: "policy failed" } });

      await expect(runInit()).to.be.rejectedWith(/Permission denied on project app-409/);
      expect(policy.isDone()).to.be.false;
      expect(listKeys.isDone()).to.be.false;
    });
  });
});
