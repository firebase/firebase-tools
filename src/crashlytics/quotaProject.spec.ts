import { expect } from "chai";
import * as sinon from "sinon";
import nock from "../test/helpers/nock";

import { crashlyticsApiOrigin } from "../api";
import { GOOG_USER_PROJECT_HEADER, isQuotaProjectDenied, setDefaultQuotaProject } from "../apiv2";
import * as auth from "../auth";
import * as ensureApiEnabled from "../ensureApiEnabled";
import { FirebaseError } from "../error";
import { Tokens } from "../types/auth";
import { generateAlertPolicy } from "./alerts";
import { batchGetEvents, listEvents } from "./events";
import { getIssue, updateIssue } from "./issues";
import { createNote, deleteNote, listNotes } from "./notes";
import { getProfilingManagerConfig, updateProfilingManagerConfig } from "./profilingManager";
import { getReport, listReports, reportsCache } from "./reports";
import { AlertType, State } from "./types";
import { crashlyticsRequest, resetCrashlyticsApiFallbackCacheForTests } from "./utils";

function userProjectDeniedError(
  message = "Caller does not have serviceusage.services.use.",
): FirebaseError {
  return new FirebaseError(message, {
    status: 403,
    context: {
      body: {
        error: {
          code: 403,
          message,
          status: "PERMISSION_DENIED",
          details: [{ reason: "USER_PROJECT_DENIED" }],
        },
      },
    },
  });
}

describe("Crashlytics API enablement and quota project handling", () => {
  const appId = "1:1234567890:android:abcdef1234567890";
  const projectNumber = "1234567890";
  const projectId = "test-project";
  let originalQuotaProjectEnv: string | undefined;
  let ensureStub: sinon.SinonStub;
  let uncacheStub: sinon.SinonStub;

  beforeEach(() => {
    originalQuotaProjectEnv = process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
    delete process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
    setDefaultQuotaProject("");
    resetCrashlyticsApiFallbackCacheForTests();
    ensureStub = sinon.stub(ensureApiEnabled, "ensure").resolves();
    uncacheStub = sinon.stub(ensureApiEnabled, "uncacheEnabledAPI");
    if (!("restore" in auth.getAccessToken)) {
      sinon.stub(auth, "getAccessToken").resolves({ access_token: "test-token" } as Tokens);
    }
  });

  afterEach(() => {
    if (originalQuotaProjectEnv === undefined) {
      delete process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
    } else {
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT = originalQuotaProjectEnv;
    }
    setDefaultQuotaProject("");
    resetCrashlyticsApiFallbackCacheForTests();
    sinon.restore();
    nock.cleanAll();
    reportsCache.clear();
  });

  describe("all callers ensure Crashlytics API and send x-goog-user-project", () => {
    const calls: [string, string, () => unknown, () => Promise<unknown>][] = [
      [
        "getIssue",
        projectNumber,
        () =>
          nock(crashlyticsApiOrigin())
            .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue`)
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, { id: "issue" }];
            }),
        () => getIssue(appId, "issue"),
      ],
      [
        "updateIssue",
        projectNumber,
        () =>
          nock(crashlyticsApiOrigin())
            .patch(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue`)
            .query({ updateMask: "state" })
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, { id: "issue" }];
            }),
        () => updateIssue(appId, "issue", State.CLOSED),
      ],
      [
        "listEvents",
        projectNumber,
        () =>
          nock(crashlyticsApiOrigin())
            .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/events`)
            .query(true)
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, { events: [] }];
            }),
        () => listEvents(appId, {}),
      ],
      [
        "batchGetEvents",
        projectNumber,
        () =>
          nock(crashlyticsApiOrigin())
            .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/events:batchGet`)
            .query(true)
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, { events: [] }];
            }),
        () => batchGetEvents(appId, ["event"]),
      ],
      [
        "createNote",
        projectNumber,
        () =>
          nock(crashlyticsApiOrigin())
            .post(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue/notes`)
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, { name: "note-1", body: "note" }];
            }),
        () => createNote(appId, "issue", "note"),
      ],
      [
        "deleteNote",
        projectNumber,
        () =>
          nock(crashlyticsApiOrigin())
            .delete(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue/notes/note`)
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, {}];
            }),
        () => deleteNote(appId, "issue", "note"),
      ],
      [
        "listNotes",
        projectNumber,
        () =>
          nock(crashlyticsApiOrigin())
            .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue/notes`)
            .query(true)
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, { notes: [] }];
            }),
        () => listNotes(appId, "issue"),
      ],
      [
        "listReports",
        projectNumber,
        () =>
          nock(crashlyticsApiOrigin())
            .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/reports`)
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, { reports: [] }];
            }),
        () => listReports(appId),
      ],
      [
        "getReport",
        projectNumber,
        () => {
          reportsCache.set(appId, {
            reports: [{ name: `projects/${projectNumber}/apps/${appId}/reports/topIssues` }],
          });
          return nock(crashlyticsApiOrigin())
            .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/reports/topIssues`)
            .query(true)
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, { groups: [] }];
            });
        },
        () => getReport("topIssues", appId, {}),
      ],
      [
        "getProfilingManagerConfig",
        projectNumber,
        () =>
          nock(crashlyticsApiOrigin())
            .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/profilingManagerConfig`)
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, {}];
            }),
        () => getProfilingManagerConfig(appId),
      ],
      [
        "updateProfilingManagerConfig",
        projectNumber,
        () =>
          nock(crashlyticsApiOrigin())
            .patch(`/v1alpha/projects/${projectNumber}/apps/${appId}/profilingManagerConfig`)
            .query({ updateMask: "enabled" })
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
              return [200, {}];
            }),
        () => updateProfilingManagerConfig(appId, { heapDumpCollectionEnabled: true }, "enabled"),
      ],
      [
        "generateAlertPolicy",
        projectId,
        () =>
          nock(crashlyticsApiOrigin())
            .post(`/v1alpha/projects/${projectId}/apps/${appId}:generateAlertPolicy`)
            .reply(function (this: nock.ReplyFnContext) {
              expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectId);
              return [200, { alertPolicy: "alert-policy-1" }];
            }),
        () => generateAlertPolicy(projectId, appId, AlertType.ALERT_TYPE_NEW_ISSUE),
      ],
    ];

    for (const [name, expectedProject, mockScope, call] of calls) {
      it(`${name} ensures API on ${expectedProject} and sends x-goog-user-project`, async () => {
        mockScope();
        await call();

        expect(ensureStub).to.have.been.calledOnceWithExactly(
          expectedProject,
          crashlyticsApiOrigin(),
          "crashlytics",
          true,
        );
        expect(nock.isDone()).to.be.true;
      });
    }
  });

  describe("apiv2 integration and error handling", () => {
    it("sends target project as x-goog-user-project even when global defaultQuotaProject is different", async () => {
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
      ensureStub.rejects(userProjectDeniedError());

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
      expect(isQuotaProjectDenied("env-quota-proj")).to.be.false;
    });

    it("sends GOOGLE_CLOUD_QUOTA_PROJECT and does not retry when ensure passes and Crashlytics returns USER_PROJECT_DENIED", async () => {
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT = "env-quota-proj";

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal("env-quota-proj");
          return [
            403,
            {
              error: {
                code: 403,
                message: "Caller does not have serviceusage.services.use.",
                status: "PERMISSION_DENIED",
                details: [{ reason: "USER_PROJECT_DENIED" }],
              },
            },
          ];
        });

      const err = await getIssue(appId, "issue-1").then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(err).to.be.instanceOf(FirebaseError);
      expect((err as FirebaseError).status).to.equal(403);
      expect((err as FirebaseError).message).to.include("project 'env-quota-proj'");
      expect(nock.isDone()).to.be.true;
    });

    it("short-circuits to fallback without x-goog-user-project when ensure() cannot enable the API, without poisoning apiv2", async () => {
      const enableErr = new FirebaseError(
        "Permissions denied enabling firebasecrashlytics.googleapis.com.\n" +
          "Please ask a project owner to visit the following URL to enable this service:\n" +
          `https://console.cloud.google.com/apis/library/firebasecrashlytics.googleapis.com?project=${projectNumber}`,
        { status: 403 },
      );
      ensureStub.rejects(enableErr);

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

      expect(await getIssue(appId, "issue-1")).to.deep.equal({ id: "issue-1" });
      expect(isQuotaProjectDenied(projectNumber)).to.be.false;
      expect(await getIssue(appId, "issue-2")).to.deep.equal({ id: "issue-2" });
      expect(ensureStub).to.have.been.calledOnce;
      expect(nock.isDone()).to.be.true;
    });

    it("proceeds with x-goog-user-project when ensure() fails with a non-enable 403 and does not mislabel serviceusage when env var is set", async () => {
      const checkErr = new FirebaseError(
        `Service Usage API has not been used in project ${projectNumber} before or it is disabled.`,
        {
          status: 403,
          context: {
            body: {
              error: {
                code: 403,
                status: "PERMISSION_DENIED",
                details: [
                  {
                    reason: "SERVICE_NOT_ACTIVATED",
                    metadata: { service: "serviceusage.googleapis.com" },
                  },
                ],
              },
            },
          },
        },
      );
      ensureStub.rejects(checkErr);

      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers[GOOG_USER_PROJECT_HEADER]).to.equal(projectNumber);
          return [200, { id: "issue-1" }];
        });

      expect(await getIssue(appId, "issue-1")).to.deep.equal({ id: "issue-1" });
      expect(nock.isDone()).to.be.true;

      process.env.GOOGLE_CLOUD_QUOTA_PROJECT = "env-quota-proj";
      const err = await getIssue(appId, "issue-1").then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).to.equal(checkErr);
    });

    it("skips x-goog-user-project immediately when ensure() fails with USER_PROJECT_DENIED and skips ensure on subsequent calls", async () => {
      setDefaultQuotaProject("other-project");
      ensureStub.rejects(userProjectDeniedError());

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
      expect(isQuotaProjectDenied(projectNumber)).to.be.true;
      expect(ensureStub).to.have.been.calledOnce;

      const second = await getIssue(appId, "issue-2");
      expect(second).to.deep.equal({ id: "issue-2" });
      expect(ensureStub).to.have.been.calledOnce;
      expect(nock.isDone()).to.be.true;
    });

    it("retries via apiv2 when ensure() passes and Crashlytics returns USER_PROJECT_DENIED", async () => {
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

      expect(await getIssue(appId, "issue-1")).to.deep.equal({ id: "issue-1" });
      expect(isQuotaProjectDenied(projectNumber)).to.be.true;

      expect(await getIssue(appId, "issue-2")).to.deep.equal({ id: "issue-2" });
      expect(ensureStub).to.have.been.calledOnce;
      expect(nock.isDone()).to.be.true;
    });

    it("surfaces actionable same-project guidance when fallback fails with requires a quota project", async () => {
      ensureStub.rejects(userProjectDeniedError("Missing serviceusage.services.use."));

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
      expect(nock.isDone()).to.be.true;
    });

    it("uncaches API enablement and temporarily retries without x-goog-user-project on 403 SERVICE_NOT_ACTIVATED", async () => {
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
                details: [
                  {
                    reason: "SERVICE_NOT_ACTIVATED",
                    metadata: { service: "firebasecrashlytics.googleapis.com" },
                  },
                ],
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

      expect(await getIssue(appId, "issue-1")).to.deep.equal({ id: "issue-1" });
      expect(uncacheStub).to.have.been.calledOnceWithExactly(
        projectNumber,
        "firebasecrashlytics.googleapis.com",
      );
      expect(isQuotaProjectDenied(projectNumber)).to.be.false;

      expect(await getIssue(appId, "issue-2")).to.deep.equal({ id: "issue-2" });
      expect(ensureStub).to.have.been.calledOnce;
      expect(nock.isDone()).to.be.true;
    });

    it("uncaches and enriches 403 SERVICE_NOT_ACTIVATED without retrying when GOOGLE_CLOUD_QUOTA_PROJECT is set", async () => {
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
            details: [
              {
                reason: "SERVICE_NOT_ACTIVATED",
                metadata: { service: "firebasecrashlytics.googleapis.com" },
              },
            ],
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
      expect(nock.isDone()).to.be.true;
    });

    it("does not uncache or enrich unrelated 403 errors mentioning 'is disabled'", async () => {
      nock(crashlyticsApiOrigin())
        .get(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1`)
        .reply(403, {
          error: {
            code: 403,
            message: "This feature is disabled by an organization policy.",
            status: "PERMISSION_DENIED",
          },
        });

      const err = await getIssue(appId, "issue-1").then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(uncacheStub).to.not.have.been.called;
      expect(err).to.be.instanceOf(FirebaseError);
      expect((err as FirebaseError).message).to.not.include(
        "roles/serviceusage.serviceUsageConsumer",
      );
      expect(nock.isDone()).to.be.true;
    });

    it("preserves enriched 403 message and status in createNote", async () => {
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT = "env-quota-proj";
      nock(crashlyticsApiOrigin())
        .post(`/v1alpha/projects/${projectNumber}/apps/${appId}/issues/issue-1/notes`)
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

      const err = await createNote(appId, "issue-1", "hello").then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(err).to.be.instanceOf(FirebaseError);
      const fbErr = err as FirebaseError;
      expect(fbErr.status).to.equal(403);
      expect(fbErr.message).to.include("Failed to create note for issue issue-1");
      expect(fbErr.message).to.include("roles/serviceusage.serviceUsageConsumer");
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
