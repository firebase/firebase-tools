import { expect } from "chai";
import { Tenant } from "./state";
import { expectStatusCode, registerTenant } from "./testing/helpers";
import { describeAuthEmulator } from "./testing/setup";

describeAuthEmulator("tenant management", ({ authApi }) => {
  function makeTestPhoneNumbers(count: number, start = 0): Record<string, string> {
    const numbers: Record<string, string> = {};
    for (let i = start; i < start + count; i++) {
      numbers[`+155555501${String(i).padStart(2, "0")}`] = String(100000 + i);
    }
    return numbers;
  }

  describe("createTenant", () => {
    it("should create tenants", async () => {
      await authApi()
        .post("/identitytoolkit.googleapis.com/v2/projects/project-id/tenants")
        .set("Authorization", "Bearer owner")
        .send({
          allowPasswordSignup: true,
          disableAuth: false,
          displayName: "display",
          enableAnonymousUser: true,
          enableEmailLinkSignin: true,
          mfaConfig: {
            enabledProviders: ["PROVIDER_UNSPECIFIED", "PHONE_SMS"],
            state: "ENABLED",
          },
        })
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.allowPasswordSignup).to.be.true;
          expect(res.body.disableAuth).to.be.false;
          expect(res.body.displayName).to.eql("display");
          expect(res.body.enableAnonymousUser).to.be.true;
          expect(res.body.enableEmailLinkSignin).to.be.true;
          expect(res.body.mfaConfig).to.eql({
            enabledProviders: ["PROVIDER_UNSPECIFIED", "PHONE_SMS"],
            state: "ENABLED",
          });

          // Should have a non-empty tenantId and matching resource name
          expect(res.body).to.have.property("tenantId");
          expect(res.body.tenantId).to.not.eql("");
          expect(res.body).to.have.property("name");
          expect(res.body.name).to.eql(`projects/project-id/tenants/${res.body.tenantId}`);
        });
    });

    it("should create a tenant with default disabled settings", async () => {
      await authApi()
        .post("/identitytoolkit.googleapis.com/v2/projects/project-id/tenants")
        .set("Authorization", "Bearer owner")
        .send({})
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.allowPasswordSignup).to.be.false;
          expect(res.body.disableAuth).to.be.false;
          expect(res.body.enableAnonymousUser).to.be.false;
          expect(res.body.enableEmailLinkSignin).to.be.false;
          expect(res.body.mfaConfig).to.eql({
            state: "DISABLED",
            enabledProviders: [],
          });
        });
    });

    it("should allow up to 10 testPhoneNumbers and reject 11", async () => {
      const projectId = "project-id";
      const tenNumbers = makeTestPhoneNumbers(10);
      const tenant = await registerTenant(authApi(), projectId, {
        testPhoneNumbers: tenNumbers,
      });
      expect(tenant.testPhoneNumbers).to.eql(tenNumbers);

      await authApi()
        .post(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants`)
        .set("Authorization", "Bearer owner")
        .send({ testPhoneNumbers: makeTestPhoneNumbers(11) })
        .then((res) => {
          expectStatusCode(400, res);
          expect(res.body.error).to.have.property("message").contains("INVALID_ARGUMENT");
        });

      await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants`)
        .set("Authorization", "Bearer owner")
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.tenants).to.have.length(1);
          expect(res.body.tenants[0].tenantId).to.equal(tenant.tenantId);
        });
    });
  });

  describe("getTenants", () => {
    it("should get tenants", async () => {
      const projectId = "project-id";
      const tenant = await registerTenant(authApi(), projectId, {});

      await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`)
        .set("Authorization", "Bearer owner")
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body).to.eql(tenant);
        });
    });

    it("should create tenants with default enabled settings if they do not exist", async () => {
      // No projects exist initially
      const projectId = "project-id";
      await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants`)
        .set("Authorization", "Bearer owner")
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.tenants).to.have.length(0);
        });

      // Get should implicitly create a tenant that does not exist
      const tenantId = "tenant-id";
      const createdTenant: Tenant = {
        tenantId,
        name: `projects/${projectId}/tenants/${tenantId}`,
        allowPasswordSignup: true,
        disableAuth: false,
        enableAnonymousUser: true,
        enableEmailLinkSignin: true,
        mfaConfig: {
          enabledProviders: ["PHONE_SMS"],
          state: "ENABLED",
        },
      };
      await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenantId}`)
        .set("Authorization", "Bearer owner")
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body).to.eql(createdTenant);
        });

      // The newly created tenant should be returned
      await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants`)
        .set("Authorization", "Bearer owner")
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.tenants).to.have.length(1);
          expect(res.body.tenants[0].tenantId).to.eql(tenantId);
        });
    });
  });

  describe("deleteTenants", () => {
    it("should delete tenants", async () => {
      const projectId = "project-id";
      const tenant = await registerTenant(authApi(), projectId, {});

      await authApi()
        .delete(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .then((res) => {
          expectStatusCode(200, res);
        });
    });

    it("should delete tenants if request body is passed", async () => {
      const projectId = "project-id";
      const tenant = await registerTenant(authApi(), projectId, {});

      await authApi()
        .delete(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        // Sets content-type and sends "{}" in request payload. This is very
        // uncommon for HTTP DELETE requests, but clients like the Node.js Admin
        // SDK do it anyway. We want the emulator to tolerate this.
        .send({})
        .then((res) => {
          expectStatusCode(200, res);
        });
    });
  });

  describe("listTenants", () => {
    it("should list tenants", async () => {
      const projectId = "project-id";
      const tenant1 = await registerTenant(authApi(), projectId, {});
      const tenant2 = await registerTenant(authApi(), projectId, {});

      await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants`)
        .set("Authorization", "Bearer owner")
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.tenants).to.have.length(2);
          expect(res.body.tenants.map((tenant: Tenant) => tenant.tenantId)).to.have.members([
            tenant1.tenantId,
            tenant2.tenantId,
          ]);
          expect(res.body).not.to.have.property("nextPageToken");
        });
    });

    it("should allow specifying pageSize and pageToken", async () => {
      const projectId = "project-id";
      const tenant1 = await registerTenant(authApi(), projectId, {});
      const tenant2 = await registerTenant(authApi(), projectId, {});
      const tenantIds = [tenant1.tenantId, tenant2.tenantId].sort();

      const nextPageToken = await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants`)
        .set("Authorization", "Bearer owner")
        .query({ pageSize: 1 })
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.tenants).to.have.length(1);
          expect(res.body.tenants[0].tenantId).to.eql(tenantIds[0]);
          expect(res.body).to.have.property("nextPageToken").which.is.a("string");
          return res.body.nextPageToken;
        });

      await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants`)
        .set("Authorization", "Bearer owner")
        .query({ pageToken: nextPageToken })
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.tenants).to.have.length(1);
          expect(res.body.tenants[0].tenantId).to.eql(tenantIds[1]);
          expect(res.body).not.to.have.property("nextPageToken");
        });
    });

    it("should always return a page token even if page is full", async () => {
      const projectId = "project-id";
      const tenant1 = await registerTenant(authApi(), projectId, {});
      const tenant2 = await registerTenant(authApi(), projectId, {});
      const tenantIds = [tenant1.tenantId, tenant2.tenantId].sort();

      const nextPageToken = await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants`)
        .set("Authorization", "Bearer owner")
        .query({ pageSize: 2 })
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.tenants).to.have.length(2);
          expect(res.body.tenants[0].tenantId).to.eql(tenantIds[0]);
          expect(res.body.tenants[1].tenantId).to.eql(tenantIds[1]);
          expect(res.body).to.have.property("nextPageToken").which.is.a("string");
          return res.body.nextPageToken;
        });

      await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants`)
        .set("Authorization", "Bearer owner")
        .query({ pageToken: nextPageToken })
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.tenants || []).to.have.length(0);
          expect(res.body).not.to.have.property("nextPageToken");
        });
    });
  });

  describe("updateTenants", () => {
    it("updates tenant config", async () => {
      const projectId = "project-id";
      const tenant = await registerTenant(authApi(), projectId, {});
      const updateMask =
        "allowPasswordSignup,disableAuth,displayName,enableAnonymousUser,enableEmailLinkSignin,mfaConfig";

      await authApi()
        .patch(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .query({ updateMask })
        .send({
          allowPasswordSignup: true,
          disableAuth: false,
          displayName: "display",
          enableAnonymousUser: true,
          enableEmailLinkSignin: true,
          mfaConfig: {
            enabledProviders: ["PROVIDER_UNSPECIFIED", "PHONE_SMS"],
            state: "ENABLED",
          },
        })
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.allowPasswordSignup).to.be.true;
          expect(res.body.disableAuth).to.be.false;
          expect(res.body.displayName).to.eql("display");
          expect(res.body.enableAnonymousUser).to.be.true;
          expect(res.body.enableEmailLinkSignin).to.be.true;
          expect(res.body.mfaConfig).to.eql({
            enabledProviders: ["PROVIDER_UNSPECIFIED", "PHONE_SMS"],
            state: "ENABLED",
          });
        });
    });

    it("does not update if the field does not exist on the update tenant", async () => {
      const projectId = "project-id";
      const tenant = await registerTenant(authApi(), projectId, {});
      const updateMask = "displayName";

      await authApi()
        .patch(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .query({ updateMask })
        .send({})
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body).not.to.have.property("displayName");
        });
    });

    it("does not update if indexing a primitive field or array on the update tenant", async () => {
      const projectId = "project-id";
      const tenant = await registerTenant(authApi(), projectId, {
        displayName: "display",
        mfaConfig: {
          enabledProviders: ["PROVIDER_UNSPECIFIED", "PHONE_SMS"],
        },
      });
      const updateMask = "displayName.0,mfaConfig.enabledProviders.nonexistentField";

      await authApi()
        .patch(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .query({ updateMask })
        .send({
          displayName: "unused",
          mfaConfig: {
            enabledProviders: ["PROVIDER_UNSPECIFIED"],
          },
        })
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.displayName).to.eql("display");
          expect(res.body.mfaConfig.enabledProviders).to.eql(["PROVIDER_UNSPECIFIED", "PHONE_SMS"]);
        });
    });

    it("performs a full update if the update mask is empty", async () => {
      const projectId = "project-id";
      const tenant = await registerTenant(authApi(), projectId, {});

      await authApi()
        .patch(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .send({
          allowPasswordSignup: true,
          disableAuth: false,
          displayName: "display",
          enableAnonymousUser: true,
          enableEmailLinkSignin: true,
          mfaConfig: {
            enabledProviders: ["PROVIDER_UNSPECIFIED", "PHONE_SMS"],
            state: "ENABLED",
          },
        })
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.allowPasswordSignup).to.be.true;
          expect(res.body.disableAuth).to.be.false;
          expect(res.body.displayName).to.eql("display");
          expect(res.body.enableAnonymousUser).to.be.true;
          expect(res.body.enableEmailLinkSignin).to.be.true;
          expect(res.body.mfaConfig).to.eql({
            enabledProviders: ["PROVIDER_UNSPECIFIED", "PHONE_SMS"],
            state: "ENABLED",
          });
        });
    });

    it("performs a full update with production defaults if the update mask is empty", async () => {
      const projectId = "project-id";
      const tenant = await registerTenant(authApi(), projectId, {
        testPhoneNumbers: { "+15555550100": "123456" },
      });
      expect(tenant.testPhoneNumbers).to.eql({ "+15555550100": "123456" });

      await authApi()
        .patch(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .send({})
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.allowPasswordSignup).to.be.false;
          expect(res.body.disableAuth).to.be.false;
          expect(res.body.enableAnonymousUser).to.be.false;
          expect(res.body.enableEmailLinkSignin).to.be.false;
          expect(res.body.mfaConfig).to.eql({
            enabledProviders: [],
            state: "DISABLED",
          });
          expect(res.body).to.not.have.property("testPhoneNumbers");
        });
    });

    it("updates and validates testPhoneNumbers on tenant", async () => {
      const projectId = "project-id";
      const tenant = await registerTenant(authApi(), projectId, {
        testPhoneNumbers: { "+15555550100": "123456" },
      });
      expect(tenant.testPhoneNumbers).to.eql({ "+15555550100": "123456" });

      await authApi()
        .patch(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .query({ updateMask: "testPhoneNumbers" })
        .send({
          testPhoneNumbers: { "+15555550101": "654321" },
        })
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.testPhoneNumbers).to.eql({ "+15555550101": "654321" });
        });

      await authApi()
        .patch(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .query({ updateMask: "testPhoneNumbers" })
        .send({
          testPhoneNumbers: { "+15555550101": "bad" },
        })
        .then((res) => {
          expectStatusCode(400, res);
          expect(res.body.error).to.have.property("message").contains("INVALID_ARGUMENT");
        });
    });

    it("allows up to 10 testPhoneNumbers and preserves prior map when 11 are rejected", async () => {
      const projectId = "project-id";
      const tenant = await registerTenant(authApi(), projectId, {
        displayName: "initial",
        testPhoneNumbers: { "+15555550100": "123456" },
      });
      const tenNumbers = makeTestPhoneNumbers(10, 10);

      await authApi()
        .patch(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .query({ updateMask: "testPhoneNumbers" })
        .send({ testPhoneNumbers: tenNumbers })
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.testPhoneNumbers).to.eql(tenNumbers);
        });

      const elevenNumbers = makeTestPhoneNumbers(11, 30);

      // Masked PATCH exceeding limit fails without mutating existing map
      await authApi()
        .patch(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .query({ updateMask: "testPhoneNumbers" })
        .send({ testPhoneNumbers: elevenNumbers })
        .then((res) => {
          expectStatusCode(400, res);
          expect(res.body.error).to.have.property("message").contains("INVALID_ARGUMENT");
        });

      // Full PATCH exceeding limit also fails without mutating existing map or other fields
      await authApi()
        .patch(
          `/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`,
        )
        .set("Authorization", "Bearer owner")
        .send({ displayName: "should-not-apply", testPhoneNumbers: elevenNumbers })
        .then((res) => {
          expectStatusCode(400, res);
          expect(res.body.error).to.have.property("message").contains("INVALID_ARGUMENT");
        });

      await authApi()
        .get(`/identitytoolkit.googleapis.com/v2/projects/${projectId}/tenants/${tenant.tenantId}`)
        .set("Authorization", "Bearer owner")
        .then((res) => {
          expectStatusCode(200, res);
          expect(res.body.displayName).to.equal("initial");
          expect(res.body.testPhoneNumbers).to.eql(tenNumbers);
        });
    });
  });
});
