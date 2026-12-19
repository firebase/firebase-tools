import * as sinon from "sinon";
import { expect } from "chai";

import * as iam from "./iam";
import * as secretManager from "./secretManager";
import { secretManagerOrigin } from "../api";
import { FirebaseError } from "../error";
import { logger } from "../logger";
import nock from "../test/helpers/nock";
import { ensureServiceAgentRole } from "./secretManager";

describe("secretManager", () => {
  describe("parseSecretResourceName", () => {
    it("parses valid secret resource name", () => {
      expect(
        secretManager.parseSecretResourceName("projects/my-project/secrets/my-secret"),
      ).to.deep.equal({ projectId: "my-project", name: "my-secret", labels: {}, replication: {} });
    });

    it("throws given invalid resource name", () => {
      expect(() => secretManager.parseSecretResourceName("foo/bar")).to.throw(FirebaseError);
    });

    it("throws given incomplete resource name", () => {
      expect(() => secretManager.parseSecretResourceName("projects/my-project")).to.throw(
        FirebaseError,
      );
    });

    it("parse secret version resource name", () => {
      expect(
        secretManager.parseSecretResourceName("projects/my-project/secrets/my-secret/versions/8"),
      ).to.deep.equal({ projectId: "my-project", name: "my-secret", labels: {}, replication: {} });
    });
  });

  describe("parseSecretVersionResourceName", () => {
    it("parses valid secret resource name", () => {
      expect(
        secretManager.parseSecretVersionResourceName(
          "projects/my-project/secrets/my-secret/versions/7",
        ),
      ).to.deep.equal({
        secret: { projectId: "my-project", name: "my-secret", labels: {}, replication: {} },
        versionId: "7",
        createTime: "",
      });
    });

    it("throws given invalid resource name", () => {
      expect(() => secretManager.parseSecretVersionResourceName("foo/bar")).to.throw(FirebaseError);
    });

    it("throws given incomplete resource name", () => {
      expect(() => secretManager.parseSecretVersionResourceName("projects/my-project")).to.throw(
        FirebaseError,
      );
    });

    it("throws given secret resource name", () => {
      expect(() =>
        secretManager.parseSecretVersionResourceName("projects/my-project/secrets/my-secret"),
      ).to.throw(FirebaseError);
    });
  });

  describe("ensureServiceAgentRole", () => {
    const projectId = "my-project";
    const secret = { projectId, name: "my-secret" };
    const role = "test-role";

    let getIamPolicyStub: sinon.SinonStub;
    let setIamPolicyStub: sinon.SinonStub;

    beforeEach(() => {
      getIamPolicyStub = sinon.stub(secretManager, "getIamPolicy").rejects("Unexpected call");
      setIamPolicyStub = sinon.stub(secretManager, "setIamPolicy").rejects("Unexpected call");
    });

    afterEach(() => {
      getIamPolicyStub.restore();
      setIamPolicyStub.restore();
    });

    function setupStubs(existing: iam.Binding[], expected?: iam.Binding[]) {
      getIamPolicyStub.withArgs(secret).resolves({ bindings: existing });
      if (expected) {
        setIamPolicyStub.withArgs(secret, expected).resolves({ body: { bindings: expected } });
      }
    }

    it("adds new binding for each member", async () => {
      const existing: iam.Binding[] = [];
      const expected: iam.Binding[] = [
        { role, members: ["serviceAccount:1@foobar.com", "serviceAccount:2@foobar.com"] },
      ];

      setupStubs(existing, expected);
      await ensureServiceAgentRole(secret, ["1@foobar.com", "2@foobar.com"], role);
    });

    it("adds bindings only for missing members", async () => {
      const existing: iam.Binding[] = [{ role, members: ["serviceAccount:1@foobar.com"] }];
      const expected: iam.Binding[] = [
        { role, members: ["serviceAccount:1@foobar.com", "serviceAccount:2@foobar.com"] },
      ];

      setupStubs(existing, expected);
      await ensureServiceAgentRole(secret, ["1@foobar.com", "2@foobar.com"], role);
    });

    it("keeps bindings that already exists", async () => {
      const existing: iam.Binding[] = [
        { role: "another-role", members: ["serviceAccount:3@foobar.com"] },
      ];
      const expected: iam.Binding[] = [
        {
          role: "another-role",
          members: ["serviceAccount:3@foobar.com"],
        },
        {
          role,
          members: ["serviceAccount:1@foobar.com", "serviceAccount:2@foobar.com"],
        },
      ];

      setupStubs(existing, expected);
      await ensureServiceAgentRole(secret, ["1@foobar.com", "2@foobar.com"], role);
    });

    it("does nothing if the binding already exists", async () => {
      const existing: iam.Binding[] = [{ role, members: ["serviceAccount:1@foobar.com"] }];

      setupStubs(existing);
      await ensureServiceAgentRole(secret, ["1@foobar.com"], role);
    });
  });

  describe("debug logging of secret values", () => {
    const secretValue = "not-a-real-secret";
    const encodedValue = Buffer.from(secretValue).toString("base64");

    let debugStub: sinon.SinonStub;

    beforeEach(() => {
      debugStub = sinon.stub(logger, "debug");
    });

    afterEach(() => {
      debugStub.restore();
      nock.cleanAll();
    });

    function debugOutput(): string {
      return debugStub.args.map((args) => args.join(" ")).join("\n");
    }

    it("does not log the value returned by accessSecretVersion", async () => {
      nock(secretManagerOrigin())
        .get("/v1/projects/my-project/secrets/MY_SECRET/versions/1:access")
        .reply(200, { payload: { data: encodedValue } });

      const value = await secretManager.accessSecretVersion("my-project", "MY_SECRET", "1");

      expect(value).to.equal(secretValue);
      expect(debugOutput()).to.include("MY_SECRET/versions/1:access");
      expect(debugOutput()).not.to.include(encodedValue);
    });

    it("does not log the value sent by addVersion", async () => {
      nock(secretManagerOrigin())
        .post("/v1/projects/my-project/secrets/MY_SECRET:addVersion", {
          payload: { data: encodedValue },
        })
        .reply(200, {
          name: "projects/my-project/secrets/MY_SECRET/versions/1",
          state: "ENABLED",
        });

      const version = await secretManager.addVersion("my-project", "MY_SECRET", secretValue);

      expect(version.versionId).to.equal("1");
      expect(debugOutput()).to.include("MY_SECRET:addVersion");
      expect(debugOutput()).not.to.include(encodedValue);
    });

    it("does not log the value sent by addVersion when the request fails", async () => {
      nock(secretManagerOrigin())
        .post("/v1/projects/my-project/secrets/MY_SECRET:addVersion")
        .replyWithError("connection reset");

      await expect(
        secretManager.addVersion("my-project", "MY_SECRET", secretValue),
      ).to.be.rejectedWith(FirebaseError, /Failed to make request/);

      expect(debugOutput()).to.include("error from fetch");
      expect(debugOutput()).not.to.include(encodedValue);
    });
  });
});
