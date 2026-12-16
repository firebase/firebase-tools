import { expect } from "chai";
import * as sinon from "sinon";
import nock from "../test/helpers/nock";

import { crashlyticsApiOrigin } from "../api";
import { ClientRequestOptions, GOOG_USER_PROJECT_HEADER, setDefaultQuotaProject } from "../apiv2";
import * as auth from "../auth";
import * as ensureApiEnabled from "../ensureApiEnabled";
import { FirebaseError } from "../error";
import { Tokens } from "../types/auth";
import {
  CRASHLYTICS_API_CLIENT,
  crashlyticsRequest,
  resetCrashlyticsQuotaProjectCacheForTests,
} from "./utils";
import { generateAlertPolicy } from "./alerts";
import { batchGetEvents, listEvents } from "./events";
import { getIssue, updateIssue } from "./issues";
import { createNote, deleteNote, listNotes } from "./notes";
import { getProfilingManagerConfig, updateProfilingManagerConfig } from "./profilingManager";
import { getReport, listReports, reportsCache } from "./reports";
import { AlertType, State } from "./types";

describe("Crashlytics API enablement and quota project handling", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const projectNumber = "1234567890";
  const projectId = "test-project";
  let originalQuotaProjectEnv: string | undefined;

  beforeEach(() => {
    originalQuotaProjectEnv = process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
    delete process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
    setDefaultQuotaProject("");
    resetCrashlyticsQuotaProjectCacheForTests();
  });

  afterEach(() => {
    if (originalQuotaProjectEnv === undefined) {
      delete process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
    } else {
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT = originalQuotaProjectEnv;
    }
    setDefaultQuotaProject("");
    resetCrashlyticsQuotaProjectCacheForTests();
    sinon.restore();
    nock.cleanAll();
    reportsCache.clear();
  });

  describe("callers ensure Crashlytics API and set quota project header", () => {
    let requestStub: sinon.SinonStub;
    let ensureStub: sinon.SinonStub;

    beforeEach(() => {
      ensureStub = sinon.stub(ensureApiEnabled, "ensure").resolves();
      requestStub = sinon.stub(CRASHLYTICS_API_CLIENT, "request").resolves({
        status: 200,
        response: new Response(),
        body: { events: [], notes: [], reports: [], alertPolicy: "alert-policy-1" },
      });
    });

    const calls: [string, string, () => Promise<unknown>][] = [
      ["getIssue", projectNumber, () => getIssue(appId, "issue")],
      ["updateIssue", projectNumber, () => updateIssue(appId, "issue", State.CLOSED)],
      ["listEvents", projectNumber, () => listEvents(appId, {})],
      ["batchGetEvents", projectNumber, () => batchGetEvents(appId, ["event"])],
      ["createNote", projectNumber, () => createNote(appId, "issue", "note")],
      ["deleteNote", projectNumber, () => deleteNote(appId, "issue", "note")],
      ["listNotes", projectNumber, () => listNotes(appId, "issue")],
      ["listReports", projectNumber, () => listReports(appId)],
      [
        "getReport",
        projectNumber,
        () => {
          reportsCache.set(appId, {
            reports: [{ name: `projects/${projectNumber}/apps/${appId}/reports/topIssues` }],
          });
          return getReport("topIssues", appId, {});
        },
      ],
      ["getProfilingManagerConfig", projectNumber, () => getProfilingManagerConfig(appId)],
      [
        "updateProfilingManagerConfig",
        projectNumber,
        () => updateProfilingManagerConfig(appId, { heapDumpCollectionEnabled: true }, "enabled"),
      ],
      [
        "generateAlertPolicy",
        projectId,
        () => generateAlertPolicy(projectId, appId, AlertType.ALERT_TYPE_NEW_ISSUE),
      ],
    ];

    for (const [name, expectedProject, call] of calls) {
      it(`${name} ensures API on ${expectedProject} and sends x-goog-user-project`, async () => {
        await call();

        expect(ensureStub).to.have.been.calledOnceWithExactly(
          expectedProject,
          crashlyticsApiOrigin(),
          "crashlytics",
          true,
        );
        expect(requestStub).to.have.been.calledOnce;
        expect(ensureStub.calledBefore(requestStub)).to.be.true;
        const options = requestStub.firstCall.args[0] as ClientRequestOptions<unknown>;
        expect(options.headers).to.include({ [GOOG_USER_PROJECT_HEADER]: expectedProject });
      });
    }
  });

  describe("apiv2 integration and error handling", () => {
    let ensureStub: sinon.SinonStub;
    let uncacheStub: sinon.SinonStub;

    beforeEach(() => {
      ensureStub = sinon.stub(ensureApiEnabled, "ensure").resolves();
      uncacheStub = sinon.stub(ensureApiEnabled, "uncacheEnabledAPI");
      if (!("restore" in auth.getAccessToken)) {
        sinon.stub(auth, "getAccessToken").resolves({ access_token: "test-token" } as Tokens);
      }
    });

    it("sends target project as x-goog-user-project even when global defaultQuotaProject is empty or different", async () => {
      setDefaultQuotaProject("other-project");

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
          return [200, { id: "issue-1" }];
        });

      const res = await getIssue(appId, "issue-1");
      expect(res).to.deep.equal({ id: "issue-1" });
      expect(nock.isDone()).to.be.true;
    });

    it("uses GOOGLE_CLOUD_QUOTA_PROJECT for ensure and requests without falling back on USER_PROJECT_DENIED", async () => {
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT = "env-quota-proj";
      ensureStub.rejects(
        new FirebaseError("Caller does not have serviceusage.services.use.", {
          status: 403,
          context: {
            body: {
              error: {
                details: [{ reason: "USER_PROJECT_DENIED" }],
              },
            },
          },
        }),
      );

      const err = await getIssue(appId, "issue-1").then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(ensureStub).to.have.been.calledOnceWithExactly(
        "env-quota-proj",
        crashlyticsApiOrigin(),
        "crashlytics",
        true,
      );
      expect(err).to.be.instanceOf(FirebaseError);
      const fbErr = err as FirebaseError;
      expect(fbErr.status).to.equal(403);
      expect(fbErr.message).to.include("project 'env-quota-proj'");
      expect(fbErr.message).to.include("roles/serviceusage.serviceUsageConsumer");
      expect(fbErr.message).to.not.include("GOOGLE_CLOUD_QUOTA_PROJECT");
    });

    it("temporarily falls back without x-goog-user-project when ensure() hits enable permission error and skips ensure on subsequent calls", async () => {
      setDefaultQuotaProject("other-project");
      ensureStub.rejects(
        new FirebaseError(
          "Permissions denied enabling firebasecrashlytics.googleapis.com.\n" +
            "Please ask a project owner to visit the following URL to enable this service:\n" +
            `https://console.cloud.google.com/apis/library/firebasecrashlytics.googleapis.com?project=${projectNumber}`,
          { status: 403 },
        ),
      );

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.be.undefined;
          return [200, { id: "issue-1" }];
        })
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-2`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.be.undefined;
          return [200, { id: "issue-2" }];
        });

      const first = await getIssue(appId, "issue-1");
      expect(first).to.deep.equal({ id: "issue-1" });
      expect(ensureStub).to.have.been.calledOnce;

      const second = await getIssue(appId, "issue-2");
      expect(second).to.deep.equal({ id: "issue-2" });
      expect(ensureStub).to.have.been.calledOnce;
      expect(nock.isDone()).to.be.true;
    });

    it("rethrows ensure() enable permission error unchanged when GOOGLE_CLOUD_QUOTA_PROJECT is set", async () => {
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT = "env-quota-proj";
      const enableErr = new FirebaseError(
        "Permissions denied enabling firebasecrashlytics.googleapis.com.\n" +
          "Please ask a project owner to visit the following URL to enable this service:\n" +
          "https://console.cloud.google.com/apis/library/firebasecrashlytics.googleapis.com?project=env-quota-proj",
        { status: 403 },
      );
      ensureStub.rejects(enableErr);

      const err = await getIssue(appId, "issue-1").then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(err).to.equal(enableErr);
      expect(nock.isDone()).to.be.true;
    });

    it("proceeds with x-goog-user-project when ensure() fails on serviceusage.services.get", async () => {
      ensureStub.rejects(
        new FirebaseError("Permission 'serviceusage.services.get' denied on resource.", {
          status: 403,
        }),
      );

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
          return [200, { id: "issue-1" }];
        });

      const res = await getIssue(appId, "issue-1");
      expect(res).to.deep.equal({ id: "issue-1" });
      expect(nock.isDone()).to.be.true;
    });

    it("rethrows non-403 errors from ensure() without calling Crashlytics API", async () => {
      const billingErr = new FirebaseError("Project must be on the Blaze plan.", { status: 400 });
      ensureStub.rejects(billingErr);

      const err = await getIssue(appId, "issue-1").then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(err).to.equal(billingErr);
      expect(nock.isDone()).to.be.true;
    });

    it("skips x-goog-user-project immediately when ensure() hits USER_PROJECT_DENIED and skips ensure on subsequent calls", async () => {
      setDefaultQuotaProject("other-project");
      ensureStub.rejects(
        new FirebaseError(
          `Caller does not have required permission to use project ${projectNumber}.`,
          {
            status: 403,
            context: {
              body: {
                error: {
                  details: [{ reason: "USER_PROJECT_DENIED" }],
                },
              },
            },
          },
        ),
      );

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.be.undefined;
          return [200, { id: "issue-1" }];
        })
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-2`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.be.undefined;
          return [200, { id: "issue-2" }];
        });

      const first = await getIssue(appId, "issue-1");
      expect(first).to.deep.equal({ id: "issue-1" });
      expect(ensureStub).to.have.been.calledOnce;

      const second = await getIssue(appId, "issue-2");
      expect(second).to.deep.equal({ id: "issue-2" });
      expect(ensureStub).to.have.been.calledOnce;
      expect(nock.isDone()).to.be.true;
    });

    it("retries without x-goog-user-project when API request hits USER_PROJECT_DENIED and skips ensure on subsequent calls", async () => {
      setDefaultQuotaProject("other-project");
      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
          return [
            403,
            {
              error: {
                code: 403,
                message: `Caller does not have required permission to use project ${projectNumber}.`,
                status: "PERMISSION_DENIED",
                details: [{ reason: "USER_PROJECT_DENIED" }],
              },
            },
          ];
        })
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.be.undefined;
          return [200, { id: "issue-1" }];
        })
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-2`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.be.undefined;
          return [200, { id: "issue-2" }];
        });

      const first = await getIssue(appId, "issue-1");
      expect(first).to.deep.equal({ id: "issue-1" });
      expect(ensureStub).to.have.been.calledOnce;

      const second = await getIssue(appId, "issue-2");
      expect(second).to.deep.equal({ id: "issue-2" });
      expect(ensureStub).to.have.been.calledOnce;
      expect(nock.isDone()).to.be.true;
    });

    it("surfaces actionable same-project guidance when fallback fails with requires a quota project", async () => {
      ensureStub.rejects(
        new FirebaseError("Missing serviceusage.services.use.", {
          status: 403,
          context: {
            body: {
              error: {
                details: [{ reason: "USER_PROJECT_DENIED" }],
              },
            },
          },
        }),
      );

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.be.undefined;
          return [
            403,
            {
              error: {
                code: 403,
                message:
                  "Your application has authenticated using end user credentials from Google Cloud " +
                  "SDK without a quota project, which requires a quota project.",
                status: "PERMISSION_DENIED",
              },
            },
          ];
        });

      const err = await getIssue(appId, "issue-1").then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(err).to.be.instanceOf(FirebaseError);
      const fbErr = err as FirebaseError;
      expect(fbErr.status).to.equal(403);
      expect(fbErr.message).to.include("firebasecrashlytics.googleapis.com");
      expect(fbErr.message).to.include(
        `https://console.cloud.google.com/apis/library/firebasecrashlytics.googleapis.com?project=${projectNumber}`,
      );
      expect(fbErr.message).to.include(`project '${projectNumber}'`);
      expect(fbErr.message).to.include("roles/serviceusage.serviceUsageConsumer");
      expect(fbErr.message).to.not.include("GOOGLE_CLOUD_QUOTA_PROJECT");
      expect(fbErr.message).to.not.match(/another project/i);
      expect(nock.isDone()).to.be.true;
    });

    it("uncaches API enablement, temporarily retries without x-goog-user-project on 403 SERVICE_NOT_ACTIVATED, and skips ensure on subsequent calls", async () => {
      setDefaultQuotaProject("other-project");
      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
          return [
            403,
            {
              error: {
                code: 403,
                message:
                  `Firebase Crashlytics API has not been used in project ${projectNumber} ` +
                  "before or it is disabled.",
                status: "PERMISSION_DENIED",
                details: [{ reason: "SERVICE_NOT_ACTIVATED" }],
              },
            },
          ];
        })
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.be.undefined;
          return [200, { id: "issue-1" }];
        })
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-2`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.be.undefined;
          return [200, { id: "issue-2" }];
        });

      const first = await getIssue(appId, "issue-1");
      expect(first).to.deep.equal({ id: "issue-1" });
      expect(uncacheStub).to.have.been.calledOnceWithExactly(
        projectNumber,
        "firebasecrashlytics.googleapis.com",
      );
      expect(ensureStub).to.have.been.calledOnce;

      const second = await getIssue(appId, "issue-2");
      expect(second).to.deep.equal({ id: "issue-2" });
      expect(ensureStub).to.have.been.calledOnce;
      expect(nock.isDone()).to.be.true;
    });

    it("surfaces actionable same-project guidance when 403 SERVICE_NOT_ACTIVATED fallback fails with requires a quota project", async () => {
      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(403, {
          error: {
            code: 403,
            message:
              `Firebase Crashlytics API has not been used in project ${projectNumber} ` +
              "before or it is disabled.",
            status: "PERMISSION_DENIED",
            details: [{ reason: "SERVICE_NOT_ACTIVATED" }],
          },
        })
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(403, {
          error: {
            code: 403,
            message:
              "Your application has authenticated using end user credentials from Google Cloud " +
              "SDK without a quota project, which requires a quota project.",
            status: "PERMISSION_DENIED",
          },
        });

      const err = await getIssue(appId, "issue-1").then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(uncacheStub).to.have.been.calledOnceWithExactly(
        projectNumber,
        "firebasecrashlytics.googleapis.com",
      );
      expect(err).to.be.instanceOf(FirebaseError);
      const fbErr = err as FirebaseError;
      expect(fbErr.status).to.equal(403);
      expect(fbErr.message).to.include("firebasecrashlytics.googleapis.com");
      expect(fbErr.message).to.include(
        `https://console.cloud.google.com/apis/library/firebasecrashlytics.googleapis.com?project=${projectNumber}`,
      );
      expect(fbErr.message).to.include(`project '${projectNumber}'`);
      expect(fbErr.message).to.include("roles/serviceusage.serviceUsageConsumer");
      expect(fbErr.message).to.not.include("GOOGLE_CLOUD_QUOTA_PROJECT");
      expect(fbErr.message).to.not.match(/another project/i);
      expect(nock.isDone()).to.be.true;
    });

    it("uncaches API enablement and enriches 403 SERVICE_NOT_ACTIVATED without falling back when GOOGLE_CLOUD_QUOTA_PROJECT is set", async () => {
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT = "env-quota-proj";
      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(403, {
          error: {
            code: 403,
            message:
              "Firebase Crashlytics API has not been used in project env-quota-proj " +
              "before or it is disabled.",
            status: "PERMISSION_DENIED",
            details: [{ reason: "SERVICE_NOT_ACTIVATED" }],
          },
        });

      const err = await getIssue(appId, "issue-1").then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(uncacheStub).to.have.been.calledOnceWithExactly(
        "env-quota-proj",
        "firebasecrashlytics.googleapis.com",
      );
      expect(err).to.be.instanceOf(FirebaseError);
      const fbErr = err as FirebaseError;
      expect(fbErr.status).to.equal(403);
      expect(fbErr.message).to.include("project 'env-quota-proj'");
      expect(fbErr.message).to.include("roles/serviceusage.serviceUsageConsumer");
      expect(fbErr.message).to.not.include("GOOGLE_CLOUD_QUOTA_PROJECT");
      expect(nock.isDone()).to.be.true;
    });

    it("deduplicates concurrent ensure calls per project", async () => {
      let resolveEnsure!: () => void;
      ensureStub.returns(
        new Promise<void>((resolve) => {
          resolveEnsure = resolve;
        }),
      );

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(200, { id: "issue-1" })
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-2`)
        .reply(200, { id: "issue-2" });

      const p1 = crashlyticsRequest(projectNumber, {
        method: "GET",
        path: `/projects/${projectNumber}/apps/${appId}/issues/issue-1`,
      });
      const p2 = crashlyticsRequest(projectNumber, {
        method: "GET",
        path: `/projects/${projectNumber}/apps/${appId}/issues/issue-2`,
      });

      expect(ensureStub).to.have.been.calledOnce;
      resolveEnsure();
      await Promise.all([p1, p2]);
      expect(nock.isDone()).to.be.true;
    });
  });
});
