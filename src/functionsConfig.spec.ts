import { expect } from "chai";
import nock from "./test/helpers/nock";

import * as functionsConfig from "./functionsConfig";
import { firebaseApiOrigin } from "./api";
import { setDefaultQuotaProject } from "./apiv2";
import { FirebaseError } from "./error";

const FAKE_PROJECT_ID = "my-project";

describe("config.parseSetArgs", () => {
  it("should throw if a reserved namespace is used", () => {
    expect(() => {
      functionsConfig.parseSetArgs(["firebase.something=else"]);
    }).to.throw("reserved namespace");
  });

  it("should throw if a malformed arg is used", () => {
    expect(() => {
      functionsConfig.parseSetArgs(["foo.bar=baz", "qux"]);
    }).to.throw("must be in key=val format");
  });

  it("should parse args into correct config and variable IDs", () => {
    expect(functionsConfig.parseSetArgs(["foo.bar.faz=val"])).to.deep.eq([
      {
        configId: "foo",
        varId: "bar/faz",
        val: "val",
      },
    ]);
  });
});

describe("config.parseUnsetArgs", () => {
  it("should throw if a reserved namespace is used", () => {
    expect(() => {
      functionsConfig.parseUnsetArgs(["firebase.something"]);
    }).to.throw("reserved namespace");
  });

  it("should parse args into correct config and variable IDs", () => {
    expect(functionsConfig.parseUnsetArgs(["foo.bar.faz"])).to.deep.eq([
      {
        configId: "foo",
        varId: "bar/faz",
      },
    ]);
  });
});

describe("config.getFirebaseConfig", () => {
  afterEach(() => {
    // Read isDone before cleaning, but clean before asserting, so a test that
    // fails before its interceptor is used doesn't leak it into the next test.
    const isDone = nock.isDone();
    nock.cleanAll();
    expect(isDone).to.equal(true, "all nock stubs should have been called");
  });

  it("should return the admin SDK config on success", async () => {
    nock(firebaseApiOrigin())
      .get(`/v1beta1/projects/${FAKE_PROJECT_ID}/adminSdkConfig`)
      .reply(200, { projectId: FAKE_PROJECT_ID });

    const config = await functionsConfig.getFirebaseConfig({ project: FAKE_PROJECT_ID });

    expect(config).to.deep.eq({ projectId: FAKE_PROJECT_ID });
  });

  it("should throw a friendly error on 404 that points at projects:addfirebase", async () => {
    nock(firebaseApiOrigin())
      .get(`/v1beta1/projects/${FAKE_PROJECT_ID}/adminSdkConfig`)
      .reply(404, { error: { message: "Requested entity was not found." } });

    let caught: unknown;
    try {
      await functionsConfig.getFirebaseConfig({ project: FAKE_PROJECT_ID });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).to.be.instanceOf(FirebaseError);
    if (!(caught instanceof FirebaseError)) {
      throw caught;
    }
    expect(caught.status).to.eq(404);
    expect(caught.exit).to.eq(1);
    expect(caught.original).to.be.instanceOf(FirebaseError);
    expect(caught.message).to.contain(`firebase projects:addfirebase ${FAKE_PROJECT_ID}`);
    // getFirebaseConfig also backs functions:delete, functions:export and ext:*,
    // so the message must not be phrased as a deploy failure.
    expect(caught.message).to.not.contain("deploy");
  });

  it("should rethrow non-404 errors as-is", async () => {
    nock(firebaseApiOrigin())
      .get(`/v1beta1/projects/${FAKE_PROJECT_ID}/adminSdkConfig`)
      .reply(500, { error: { message: "Internal error" } });

    await expect(functionsConfig.getFirebaseConfig({ project: FAKE_PROJECT_ID }))
      .to.be.rejectedWith(FirebaseError, "Internal error")
      .and.eventually.have.property("status", 500);
  });

  describe("when the default quota project is set", () => {
    const CONFIG_PATH = `/v1beta1/projects/${FAKE_PROJECT_ID}/adminSdkConfig`;
    const serviceDisabledBody = (
      service: string,
      reason = "SERVICE_DISABLED",
    ): Record<string, unknown> => ({
      error: {
        code: 403,
        message: `Firebase Management API has not been used in project ${FAKE_PROJECT_ID} before or it is disabled.`,
        status: "PERMISSION_DENIED",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason,
            metadata: { service },
          },
        ],
      },
    });
    // The nock shim ignores matchHeader() and badheaders, so headers are read in the reply callback.
    function recordQuotaHeaders(...replies: nock.ReplyFnResult[]): (string | undefined)[] {
      const seen: (string | undefined)[] = [];
      for (const result of replies) {
        nock(firebaseApiOrigin())
          .get(CONFIG_PATH)
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            seen.push(this.req.headers["x-goog-user-project"]);
            return result;
          });
      }
      return seen;
    }
    let savedEnvQuotaProject: string | undefined;

    beforeEach(() => {
      savedEnvQuotaProject = process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
      delete process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
      setDefaultQuotaProject(FAKE_PROJECT_ID);
    });

    afterEach(() => {
      setDefaultQuotaProject("");
      if (savedEnvQuotaProject === undefined) {
        delete process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
      } else {
        process.env.GOOGLE_CLOUD_QUOTA_PROJECT = savedEnvQuotaProject;
      }
    });

    it("should retry without x-goog-user-project on 403 SERVICE_DISABLED and show the 404 message", async () => {
      const quotaHeaders = recordQuotaHeaders(
        [403, serviceDisabledBody("firebase.googleapis.com")],
        [404, { error: { message: "Requested entity was not found." } }],
      );

      await expect(functionsConfig.getFirebaseConfig({ project: FAKE_PROJECT_ID }))
        .to.be.rejectedWith(FirebaseError, `firebase projects:addfirebase ${FAKE_PROJECT_ID}`)
        .and.eventually.have.property("status", 404);
      expect(quotaHeaders).to.deep.equal([FAKE_PROJECT_ID, undefined]);
    });

    it("should accept SERVICE_NOT_ACTIVATED and return the config from the retry", async () => {
      const quotaHeaders = recordQuotaHeaders(
        [403, serviceDisabledBody("firebase.googleapis.com", "SERVICE_NOT_ACTIVATED")],
        [200, { projectId: FAKE_PROJECT_ID }],
      );

      const config = await functionsConfig.getFirebaseConfig({ project: FAKE_PROJECT_ID });

      expect(config).to.deep.eq({ projectId: FAKE_PROJECT_ID });
      expect(quotaHeaders).to.deep.equal([FAKE_PROJECT_ID, undefined]);
    });

    it("should not retry when another service is disabled", async () => {
      nock(firebaseApiOrigin())
        .get(CONFIG_PATH)
        .reply(403, serviceDisabledBody("cloudresourcemanager.googleapis.com"));

      await expect(functionsConfig.getFirebaseConfig({ project: FAKE_PROJECT_ID }))
        .to.be.rejectedWith(FirebaseError)
        .and.eventually.have.property("status", 403);
    });

    it("should not retry a 403 without a service-disabled reason", async () => {
      nock(firebaseApiOrigin())
        .get(CONFIG_PATH)
        .reply(403, { error: { code: 403, message: "The caller does not have permission" } });

      await expect(functionsConfig.getFirebaseConfig({ project: FAKE_PROJECT_ID }))
        .to.be.rejectedWith(FirebaseError, "The caller does not have permission")
        .and.eventually.have.property("status", 403);
    });

    it("should not retry when GOOGLE_CLOUD_QUOTA_PROJECT is set", async () => {
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT = "explicit-quota-project";
      const quotaHeaders = recordQuotaHeaders([
        403,
        serviceDisabledBody("firebase.googleapis.com"),
      ]);

      await expect(functionsConfig.getFirebaseConfig({ project: FAKE_PROJECT_ID }))
        .to.be.rejectedWith(FirebaseError)
        .and.eventually.have.property("status", 403);
      expect(quotaHeaders).to.deep.equal(["explicit-quota-project"]);
    });
  });
});
