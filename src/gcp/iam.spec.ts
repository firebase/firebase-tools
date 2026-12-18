import { expect } from "chai";
import * as sinon from "sinon";
import nock from "../test/helpers/nock";

import { resourceManagerOrigin, iamOrigin } from "../api";
import { FirebaseError } from "../error";
import * as utils from "../utils";
import * as iam from "./iam";

const BINDING = {
  role: "some/role",
  members: ["someuser"],
};

describe("iam", () => {
  afterEach(() => {
    nock.cleanAll();
    sinon.restore();
  });

  describe("mergeBindings", () => {
    it("should not update the policy when the bindings are present", () => {
      const policy = {
        etag: "etag",
        version: 3,
        bindings: [BINDING],
      };

      const updated = iam.mergeBindings(policy, [BINDING]);

      expect(updated).to.be.false;
      expect(policy.bindings).to.deep.equal([BINDING]);
    });

    it("should update the members of a binding in the policy", () => {
      const policy = {
        etag: "etag",
        version: 3,
        bindings: [BINDING],
      };

      const updated = iam.mergeBindings(policy, [{ role: "some/role", members: ["newuser"] }]);

      expect(updated).to.be.true;
      expect(policy.bindings).to.deep.equal([
        {
          role: "some/role",
          members: ["someuser", "newuser"],
        },
      ]);
    });

    it("should add a new binding to the policy", () => {
      const policy = {
        etag: "etag",
        version: 3,
        bindings: [],
      };

      const updated = iam.mergeBindings(policy, [BINDING]);

      expect(updated).to.be.true;
      expect(policy.bindings).to.deep.equal([BINDING]);
    });

    it("should initialize bindings when policy.bindings is undefined", () => {
      const policy = {
        etag: "etag",
        version: 3,
      } as unknown as iam.Policy;

      const updated = iam.mergeBindings(policy, [BINDING]);

      expect(updated).to.be.true;
      expect(policy.bindings).to.deep.equal([BINDING]);
    });

    it("should not merge an unconditional binding into an existing conditional binding", () => {
      const conditionalBinding: iam.Binding = {
        role: "some/role",
        members: ["conditionaluser"],
        condition: {
          title: "temporary",
          expression: "request.time < timestamp('2030-01-01T00:00:00Z')",
        },
      };
      const policy: iam.Policy = {
        etag: "etag",
        version: 3,
        bindings: [conditionalBinding],
      };

      const updated = iam.mergeBindings(policy, [
        { role: "some/role", members: ["unconditionaluser"] },
      ]);

      expect(updated).to.be.true;
      expect(policy.bindings).to.deep.equal([
        conditionalBinding,
        { role: "some/role", members: ["unconditionaluser"] },
      ]);
    });
  });

  describe("isRetryableIamError", () => {
    it("should return true for HTTP 409 conflict errors", () => {
      const err = new FirebaseError("Conflict", { status: 409 });
      expect(iam.isRetryableIamError(err)).to.be.true;
    });

    it("should return true for HTTP 400 service account replication lag errors", () => {
      const err = new FirebaseError(
        "Service account service-123@gcp-sa-crashlytics.iam.gserviceaccount.com does not exist.",
        { status: 400 },
      );
      expect(iam.isRetryableIamError(err)).to.be.true;
    });

    it("should return false for non-retryable 400, 403, or 500 errors", () => {
      expect(iam.isRetryableIamError(new FirebaseError("Role does not exist.", { status: 400 }))).to
        .be.false;
      expect(iam.isRetryableIamError(new FirebaseError("Forbidden", { status: 403 }))).to.be.false;
      expect(iam.isRetryableIamError(new FirebaseError("Server Error", { status: 500 }))).to.be
        .false;
    });
  });

  describe("testIamPermissions", () => {
    const tests: {
      desc: string;
      permissionsToCheck: string[];
      permissionsToReturn: string[];
      wantAllowedPermissions: string[];
      wantMissingPermissions?: string[];
      wantedPassed: boolean;
    }[] = [
      {
        desc: "should pass if we have all permissions",
        permissionsToCheck: ["foo", "bar"],
        permissionsToReturn: ["foo", "bar"],
        wantAllowedPermissions: ["foo", "bar"].sort(),
        wantedPassed: true,
      },
      {
        desc: "should fail if we don't have all permissions",
        permissionsToCheck: ["foo", "bar"],
        permissionsToReturn: ["foo"],
        wantAllowedPermissions: ["foo"].sort(),
        wantMissingPermissions: ["bar"].sort(),
        wantedPassed: false,
      },
    ];

    for (const t of tests) {
      it(t.desc, async () => {
        nock(resourceManagerOrigin())
          .post(`/v1/projects/foo:testIamPermissions`)
          .matchHeader("x-goog-user-project", "foo")
          .reply(200, { permissions: t.permissionsToReturn });

        const res = await iam.testIamPermissions("foo", t.permissionsToCheck);

        expect(res.allowed).to.deep.equal(t.wantAllowedPermissions);
        expect(res.missing).to.deep.equal(t.wantMissingPermissions || []);
        expect(res.passed).to.equal(t.wantedPassed);

        expect(nock.isDone()).to.be.true;
      });
    }
  });

  describe("service account management", () => {
    const PROJECT_ID = "test-project";
    const ACCOUNT_ID = "test-account";
    const EMAIL = `${ACCOUNT_ID}@${PROJECT_ID}.iam.gserviceaccount.com`;
    const DISPLAY_NAME = "Test Account";
    const DESCRIPTION = "Test Description";

    describe("createServiceAccount", () => {
      it("should create a service account", async () => {
        nock("https://iam.googleapis.com")
          .post(`/v1/projects/${PROJECT_ID}/serviceAccounts`, {
            accountId: ACCOUNT_ID,
            serviceAccount: {
              displayName: DISPLAY_NAME,
              description: DESCRIPTION,
            },
          })
          .reply(200, {
            name: `projects/${PROJECT_ID}/serviceAccounts/${EMAIL}`,
            projectId: PROJECT_ID,
            uniqueId: "123",
            email: EMAIL,
            displayName: DISPLAY_NAME,
            description: DESCRIPTION,
          });

        const account = await iam.createServiceAccount(
          PROJECT_ID,
          ACCOUNT_ID,
          DESCRIPTION,
          DISPLAY_NAME,
        );

        expect(account).to.deep.include({
          projectId: PROJECT_ID,
          email: EMAIL,
          displayName: DISPLAY_NAME,
        });
        expect(nock.isDone()).to.be.true;
      });
    });

    describe("getServiceAccount", () => {
      it("should get a service account", async () => {
        nock("https://iam.googleapis.com")
          .get(`/v1/projects/${PROJECT_ID}/serviceAccounts/${EMAIL}`)
          .reply(200, {
            name: `projects/${PROJECT_ID}/serviceAccounts/${EMAIL}`,
            email: EMAIL,
          });

        const account = await iam.getServiceAccount(PROJECT_ID, ACCOUNT_ID);

        expect(account.email).to.equal(EMAIL);
        expect(nock.isDone()).to.be.true;
      });

      it("should get a service account when passed a full email address", async () => {
        nock("https://iam.googleapis.com")
          .get(`/v1/projects/${PROJECT_ID}/serviceAccounts/${EMAIL}`)
          .reply(200, {
            name: `projects/${PROJECT_ID}/serviceAccounts/${EMAIL}`,
            email: EMAIL,
          });

        const account = await iam.getServiceAccount(PROJECT_ID, EMAIL);

        expect(account.email).to.equal(EMAIL);
        expect(nock.isDone()).to.be.true;
      });
    });

    describe("createServiceAccountKey", () => {
      it("should create a service account key", async () => {
        nock("https://iam.googleapis.com")
          .post(`/v1/projects/${PROJECT_ID}/serviceAccounts/${EMAIL}/keys`, {
            keyAlgorithm: "KEY_ALG_UNSPECIFIED",
            privateKeyType: "TYPE_GOOGLE_CREDENTIALS_FILE",
          })
          .reply(200, {
            name: "key-name",
            privateKeyData: "data",
          });

        const key = await iam.createServiceAccountKey(PROJECT_ID, ACCOUNT_ID);

        expect(key.name).to.equal("key-name");
        expect(nock.isDone()).to.be.true;
      });
    });

    describe("deleteServiceAccount", () => {
      it("should delete a service account", async () => {
        nock("https://iam.googleapis.com")
          .delete(`/v1/projects/${PROJECT_ID}/serviceAccounts/${EMAIL}`)
          .reply(200, {});

        await iam.deleteServiceAccount(PROJECT_ID, EMAIL);

        expect(nock.isDone()).to.be.true;
      });

      it("should not throw if deleting a non-existent service account", async () => {
        nock("https://iam.googleapis.com")
          .delete(`/v1/projects/${PROJECT_ID}/serviceAccounts/${EMAIL}`)
          .reply(404);

        await iam.deleteServiceAccount(PROJECT_ID, EMAIL);

        expect(nock.isDone()).to.be.true;
      });
    });

    describe("listServiceAccountKeys", () => {
      it("should list service account keys", async () => {
        nock("https://iam.googleapis.com")
          .get(`/v1/projects/${PROJECT_ID}/serviceAccounts/${EMAIL}/keys`)
          .reply(200, {
            keys: [{ name: "key1" }, { name: "key2" }],
          });

        const keys = await iam.listServiceAccountKeys(PROJECT_ID, ACCOUNT_ID);

        expect(keys).to.have.lengthOf(2);
        expect(keys[0].name).to.equal("key1");
        expect(nock.isDone()).to.be.true;
      });
    });

    describe("getRole", () => {
      it("should get a role", async () => {
        const ROLE_NAME = "roles/viewer";
        nock("https://iam.googleapis.com").get(`/v1/roles/${ROLE_NAME}`).reply(200, {
          name: ROLE_NAME,
          title: "Viewer",
        });

        const role = await iam.getRole(ROLE_NAME);

        expect(role.name).to.equal(ROLE_NAME);
        expect(role.title).to.equal("Viewer");
        expect(nock.isDone()).to.be.true;
      });
    });

    describe("getRoleName", () => {
      it("should return human readable title from known roles map", async () => {
        const name = await iam.getRoleName("roles/bigquery.dataEditor");

        expect(name).to.equal("BigQuery Data Editor");
      });

      it("should fall back to getRole API for unknown roles", async () => {
        nock("https://iam.googleapis.com")
          .get("/v1/roles/roles/customRole")
          .reply(200, { name: "roles/customRole", title: "My Custom Role" });

        const name = await iam.getRoleName("roles/customRole");
        expect(name).to.equal("My Custom Role");
        expect(nock.isDone()).to.be.true;
      });
    });

    describe("generateManagedServiceAccountName", () => {
      it("should return first account Id if it does not exist (404)", async () => {
        nock("https://iam.googleapis.com")
          .get(new RegExp(`/v1/projects/${PROJECT_ID}/serviceAccounts/firebase-fn-.*`))
          .reply(404);

        const name = await iam.generateManagedServiceAccountName(PROJECT_ID, "firebase-fn");
        expect(name).to.match(/^firebase-fn-\d{10}$/);
        expect(nock.isDone()).to.be.true;
      });
    });

    describe("computeRolesEtag", () => {
      it("should return a 32-character base38 hash starting with [a-z]", () => {
        const etag = iam.computeRolesEtag(["roles/viewer"]);
        expect(etag).to.have.lengthOf(32);
        expect(etag).to.match(/^[a-z][a-z0-9_-]{31}$/);
      });

      it("should be deterministic regardless of role order", () => {
        const etag1 = iam.computeRolesEtag(["roles/viewer", "roles/editor"]);
        const etag2 = iam.computeRolesEtag(["roles/editor", "roles/viewer"]);
        expect(etag1).to.equal(etag2);
      });

      it("should be deterministic regardless of duplicate roles", () => {
        const etag1 = iam.computeRolesEtag(["roles/viewer"]);
        const etag2 = iam.computeRolesEtag(["roles/viewer", "roles/viewer"]);
        expect(etag1).to.equal(etag2);
      });

      it("should produce different etags for different role sets", () => {
        const etag1 = iam.computeRolesEtag(["roles/viewer"]);
        const etag2 = iam.computeRolesEtag(["roles/editor"]);
        expect(etag1).to.not.equal(etag2);
      });
    });

    describe("service account IAM policy", () => {
      const PROJECT_ID = "test-project";
      const EMAIL = `firebase-fn-123@${PROJECT_ID}.iam.gserviceaccount.com`;
      const MEMBER = `serviceAccount:${EMAIL}`;
      const POLICY_PATH = `/v1/projects/${PROJECT_ID}/serviceAccounts/${EMAIL}`;
      const origRetryWithBackoff = utils.retryWithBackoff;

      beforeEach(() => {
        sinon
          .stub(utils, "retryWithBackoff")
          .callsFake((fn, opts) => origRetryWithBackoff(fn, { ...opts, delay: 1, maxDelay: 5 }));
      });

      it("hasServiceAccountRole returns true when unconditional binding exists", async () => {
        nock(iamOrigin())
          .post(`${POLICY_PATH}:getIamPolicy`)
          .reply(200, {
            etag: "etag1",
            version: 1,
            bindings: [{ role: iam.SERVICE_ACCOUNT_USER_ROLE, members: [MEMBER] }],
          });

        const hasRole = await iam.hasServiceAccountRole({
          projectId: PROJECT_ID,
          targetServiceAccount: EMAIL,
          member: MEMBER,
          role: iam.SERVICE_ACCOUNT_USER_ROLE,
        });

        expect(hasRole).to.be.true;
        expect(nock.isDone()).to.be.true;
      });

      it("hasServiceAccountRole ignores conditional bindings and returns false when missing", async () => {
        nock(iamOrigin())
          .post(`${POLICY_PATH}:getIamPolicy`)
          .reply(200, {
            etag: "etag1",
            version: 3,
            bindings: [
              {
                role: iam.SERVICE_ACCOUNT_USER_ROLE,
                members: [MEMBER],
                condition: { title: "temp", expression: "true" },
              },
            ],
          });

        const hasRole = await iam.hasServiceAccountRole({
          projectId: PROJECT_ID,
          targetServiceAccount: EMAIL,
          member: MEMBER,
          role: iam.SERVICE_ACCOUNT_USER_ROLE,
        });

        expect(hasRole).to.be.false;
        expect(nock.isDone()).to.be.true;
      });

      it("grantServiceAccountRole adds the binding when missing", async () => {
        const expectedPolicy: iam.Policy = {
          etag: "etag2",
          version: 1,
          bindings: [{ role: iam.SERVICE_ACCOUNT_USER_ROLE, members: [MEMBER] }],
        };

        nock(iamOrigin())
          .post(`${POLICY_PATH}:getIamPolicy`)
          .reply(200, { etag: "etag1", version: 1, bindings: [] });
        nock(iamOrigin())
          .post(`${POLICY_PATH}:setIamPolicy`, {
            policy: {
              etag: "etag1",
              version: 1,
              bindings: [{ role: iam.SERVICE_ACCOUNT_USER_ROLE, members: [MEMBER] }],
            },
          })
          .reply(200, expectedPolicy);

        const result = await iam.grantServiceAccountRole({
          projectId: PROJECT_ID,
          targetServiceAccount: EMAIL,
          member: MEMBER,
          role: iam.SERVICE_ACCOUNT_USER_ROLE,
        });

        expect(result).to.deep.equal(expectedPolicy);
        expect(nock.isDone()).to.be.true;
      });

      it("grantServiceAccountRole skips setIamPolicy when binding already exists", async () => {
        const existingPolicy: iam.Policy = {
          etag: "etag1",
          version: 1,
          bindings: [{ role: iam.SERVICE_ACCOUNT_USER_ROLE, members: [MEMBER] }],
        };

        nock(iamOrigin()).post(`${POLICY_PATH}:getIamPolicy`).reply(200, existingPolicy);

        const result = await iam.grantServiceAccountRole({
          projectId: PROJECT_ID,
          targetServiceAccount: EMAIL,
          member: MEMBER,
          role: iam.SERVICE_ACCOUNT_USER_ROLE,
        });

        expect(result).to.deep.equal(existingPolicy);
        expect(nock.isDone()).to.be.true;
      });

      it("grantServiceAccountRole retries transient 404 propagation and 409 conflict errors", async () => {
        const expectedPolicy: iam.Policy = {
          etag: "etag2",
          version: 1,
          bindings: [{ role: iam.SERVICE_ACCOUNT_USER_ROLE, members: [MEMBER] }],
        };

        nock(iamOrigin())
          .post(`${POLICY_PATH}:getIamPolicy`)
          .reply(404, { error: { code: 404, message: "Unknown service account" } });
        nock(iamOrigin())
          .post(`${POLICY_PATH}:getIamPolicy`)
          .reply(200, { etag: "etag1", version: 1, bindings: [] });
        nock(iamOrigin())
          .post(`${POLICY_PATH}:setIamPolicy`)
          .reply(409, { error: { code: 409, message: "Concurrent policy change" } });
        nock(iamOrigin())
          .post(`${POLICY_PATH}:getIamPolicy`)
          .reply(200, { etag: "etag1b", version: 1, bindings: [] });
        nock(iamOrigin()).post(`${POLICY_PATH}:setIamPolicy`).reply(200, expectedPolicy);

        const result = await iam.grantServiceAccountRole({
          projectId: PROJECT_ID,
          targetServiceAccount: EMAIL,
          member: MEMBER,
          role: iam.SERVICE_ACCOUNT_USER_ROLE,
        });

        expect(result).to.deep.equal(expectedPolicy);
        expect(nock.isDone()).to.be.true;
      });

      it("revokeServiceAccountRole removes unconditional binding and leaves conditional ones", async () => {
        const conditionalBinding: iam.Binding = {
          role: iam.SERVICE_ACCOUNT_USER_ROLE,
          members: [MEMBER],
          condition: { title: "temp", expression: "true" },
        };
        const expectedPolicy: iam.Policy = {
          etag: "etag2",
          version: 3,
          bindings: [conditionalBinding],
        };

        nock(iamOrigin())
          .post(`${POLICY_PATH}:getIamPolicy`)
          .reply(200, {
            etag: "etag1",
            version: 3,
            bindings: [
              { role: iam.SERVICE_ACCOUNT_USER_ROLE, members: [MEMBER] },
              conditionalBinding,
            ],
          });
        nock(iamOrigin())
          .post(`${POLICY_PATH}:setIamPolicy`, {
            policy: {
              etag: "etag1",
              version: 3,
              bindings: [conditionalBinding],
            },
          })
          .reply(200, expectedPolicy);

        const result = await iam.revokeServiceAccountRole({
          projectId: PROJECT_ID,
          targetServiceAccount: EMAIL,
          member: MEMBER,
          role: iam.SERVICE_ACCOUNT_USER_ROLE,
        });

        expect(result).to.deep.equal(expectedPolicy);
        expect(nock.isDone()).to.be.true;
      });
    });
  });
});
