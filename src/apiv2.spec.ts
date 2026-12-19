import { createServer, Server } from "http";
import { expect } from "chai";
import * as sinon from "sinon";
import * as FormData from "form-data";
import * as auth from "./auth";
import nock from "./test/helpers/nock";
import { fetch as undiciFetch } from "undici";
const proxySetup = require("proxy");

import {
  authTransporterAgent,
  bypassesProxy,
  Client,
  CLI_OAUTH_PROJECT_NUMBER,
  getAccessToken,
  getDefaultQuotaProject,
  isQuotaProjectDenied,
  markQuotaProjectDenied,
  noKeepAliveAgent,
  setAccessToken,
  setDefaultQuotaProject,
} from "./apiv2";
import { FirebaseError } from "./error";
import { logger } from "./logger";
import { streamToString, stringToStream } from "./utils";

describe("apiv2", () => {
  let authStub: sinon.SinonStub | undefined;
  before(() => {
    if (typeof (auth.getAccessToken as any).restore !== "function") {
      authStub = sinon.stub(auth, "getAccessToken").resolves({ access_token: "owner" } as any);
    }
  });
  after(() => {
    if (authStub) {
      authStub.restore();
    }
  });

  beforeEach(() => {
    nock.cleanAll();
  });

  describe("request", () => {
    it("should throw on a basic 404 GET request", async () => {
      nock("https://example.com").get("/path/to/foo").reply(404, { message: "not found" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = c.request({
        method: "GET",
        path: "/path/to/foo",
      });
      await expect(r).to.eventually.be.rejectedWith(FirebaseError, /Not Found/);
      expect(nock.isDone()).to.be.true;
    });

    it("should be able to resolve on a 404 GET request", async () => {
      nock("https://example.com").get("/path/to/foo").reply(404, { message: "not found" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
        resolveOnHTTPError: true,
      });
      expect(r.status).to.equal(404);
      expect(r.body).to.deep.equal({ message: "not found" });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a basic GET request", async () => {
      nock("https://example.com").get("/path/to/foo").reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
      });
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });

    it("should be able to handle specified retry codes", async () => {
      nock("https://example.com").get("/path/to/foo").once().reply(503, {});
      nock("https://example.com").get("/path/to/foo").once().reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
        retryCodes: [503],
        retries: 1,
        retryMinTimeout: 10,
        retryMaxTimeout: 15,
      });
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });

    it("should return an error if the retry never succeeds", async () => {
      nock("https://example.com").get("/path/to/foo").twice().reply(503, {});

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = c.request({
        method: "GET",
        path: "/path/to/foo",
        retryCodes: [503],
        retries: 1,
        retryMinTimeout: 10,
        retryMaxTimeout: 15,
      });
      await expect(r).to.eventually.be.rejectedWith(FirebaseError, /503.+Error/);
      expect(nock.isDone()).to.be.true;
    });

    it("should be able to resolve the error response if retry codes never succeed", async () => {
      nock("https://example.com").get("/path/to/foo").twice().reply(503, {});

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
        resolveOnHTTPError: true,
        retryCodes: [503],
        retries: 1,
        retryMinTimeout: 10,
        retryMaxTimeout: 15,
      });
      expect(r.status).to.equal(503);
      expect(nock.isDone()).to.be.true;
    });

    it("should retry without keep-alive after a premature close error", async () => {
      nock("https://example.com").get("/path/to/foo").once().replyWithError({
        message:
          "Invalid response body while trying to fetch https://example.com/path/to/foo: Premature close",
        code: "ERR_STREAM_PREMATURE_CLOSE",
      });
      nock("https://example.com").get("/path/to/foo").once().reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
        retries: 1,
        retryMinTimeout: 10,
        retryMaxTimeout: 15,
      });
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });

    it("should give up if the connection keeps closing prematurely", async () => {
      nock("https://example.com").get("/path/to/foo").twice().replyWithError({
        message:
          "Invalid response body while trying to fetch https://example.com/path/to/foo: Premature close",
        code: "ERR_STREAM_PREMATURE_CLOSE",
      });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = c.request({
        method: "GET",
        path: "/path/to/foo",
        retries: 1,
        retryMinTimeout: 10,
        retryMaxTimeout: 15,
      });
      await expect(r).to.eventually.be.rejectedWith(FirebaseError, /Failed to make request/);
      expect(nock.isDone()).to.be.true;
    });

    describe("with skipLog.queryParams", () => {
      let debugStub: sinon.SinonStub;

      beforeEach(() => {
        debugStub = sinon.stub(logger, "debug");
      });

      afterEach(() => {
        debugStub.restore();
      });

      async function failedRequest(): Promise<string> {
        const c = new Client({ urlPrefix: "https://example.com" });
        const err = await c
          .request({
            method: "GET",
            path: "/path/to/foo",
            queryParams: { key: "query-value" },
            skipLog: { queryParams: true },
            retries: 1,
            retryMinTimeout: 10,
            retryMaxTimeout: 15,
          })
          .then(
            () => expect.fail("request should have failed"),
            (e: FirebaseError) => e,
          );
        expect(nock.isDone()).to.be.true;
        return [...debugStub.args.map((args) => args.join(" ")), err.message].join("\n");
      }

      it("should leave the query out when the connection fails", async () => {
        nock("https://example.com")
          .get("/path/to/foo")
          .query({ key: "query-value" })
          .twice()
          .replyWithError({ message: "Premature close", code: "ERR_STREAM_PREMATURE_CLOSE" });

        const output = await failedRequest();

        expect(output).to.include("error from fetch(https://example.com/path/to/foo,");
        expect(output).to.include("without keep-alive");
        expect(output).to.include("Failed to make request to https://example.com/path/to/foo");
        expect(output).not.to.include("query-value");
      });

      it("should leave the query out of an HTTP error", async () => {
        nock("https://example.com")
          .get("/path/to/foo")
          .query({ key: "query-value" })
          .reply(400, { error: { message: "bad request" } });

        const output = await failedRequest();

        expect(output).to.include("Request to https://example.com/path/to/foo had HTTP Error: 400");
        expect(output).not.to.include("query-value");
      });
    });

    it("should resend a multipart body when retrying after a premature close", async () => {
      let body1: string | undefined;
      let body2: string | undefined;

      const bodyToStr = (b: unknown): string => {
        if (b instanceof Uint8Array || Buffer.isBuffer(b)) {
          return Buffer.from(b).toString("utf8");
        } else if (typeof b === "string") {
          return b;
        } else {
          return JSON.stringify(b);
        }
      };

      const capture1 = (b: unknown): boolean => {
        if (body1 === undefined) {
          body1 = bodyToStr(b);
        }
        return true;
      };

      const capture2 = (b: unknown): boolean => {
        if (body2 === undefined) {
          body2 = bodyToStr(b);
        }
        return true;
      };

      nock("https://example.com").post("/upload", capture1).once().replyWithError({
        message:
          "Invalid response body while trying to fetch https://example.com/upload: Premature close",
        code: "ERR_STREAM_PREMATURE_CLOSE",
      });
      nock("https://example.com").post("/upload", capture2).once().reply(200, { ok: true });

      const form = new FormData();
      form.append("code", "secret-code-123");

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "POST",
        path: "/upload",
        body: form,
        headers: form.getHeaders(),
        retries: 1,
        retryMinTimeout: 10,
        retryMaxTimeout: 15,
      });
      expect(r.status).to.equal(200);
      // Both the original attempt and the retry must carry the full body.
      expect(body1).to.not.be.undefined;
      expect(body2).to.not.be.undefined;
      expect(body1).to.contain("secret-code-123");
      expect(body2).to.contain("secret-code-123");
      expect(nock.isDone()).to.be.true;
    });

    it("should not allow resolving on http error when streaming", async () => {
      const c = new Client({ urlPrefix: "https://example.com" });
      const r = c.request<unknown, NodeJS.ReadableStream>({
        method: "GET",
        path: "/path/to/foo",
        responseType: "stream",
        resolveOnHTTPError: false,
      });
      await expect(r).to.eventually.be.rejectedWith(FirebaseError, /streaming.+resolveOnHTTPError/);
    });

    it("should be able to stream a GET request", async () => {
      nock("https://example.com").get("/path/to/foo").reply(200, "ablobofdata");

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request<unknown, NodeJS.ReadableStream>({
        method: "GET",
        path: "/path/to/foo",
        responseType: "stream",
        resolveOnHTTPError: true,
      });
      const data = await streamToString(r.body);
      expect(data).to.deep.equal("ablobofdata");
      expect(nock.isDone()).to.be.true;
    });

    it("should set a bearer token to 'owner' if making an insecure, local request", async () => {
      nock("http://localhost")
        .get("/path/to/foo")
        .matchHeader("Authorization", "Bearer owner")
        .reply(200, { request: "insecure" });

      const c = new Client({ urlPrefix: "http://localhost" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
      });
      expect(r.body).to.deep.equal({ request: "insecure" });
      expect(nock.isDone()).to.be.true;
    });

    it("should error with a FirebaseError if JSON is malformed", async () => {
      nock("https://example.com").get("/path/to/foo").reply(200, `{not:"json"}`);

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = c.request({
        method: "GET",
        path: "/path/to/foo",
      });
      await expect(r).to.eventually.be.rejectedWith(FirebaseError);
      expect(nock.isDone()).to.be.true;
    });

    it("should error with a FirebaseError if an error happens", async () => {
      nock("https://example.com").get("/path/to/foo").replyWithError("boom");

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = c.request({
        method: "GET",
        path: "/path/to/foo",
      });
      await expect(r).to.eventually.be.rejectedWith(FirebaseError, /Failed to make request.+/);
      expect(nock.isDone()).to.be.true;
    });

    it("should intercept CLI OAuth project quota errors and throw a generic error", async () => {
      nock("https://example.com")
        .get("/path/to/foo")
        .replyWithError("quota exceeded for project " + CLI_OAUTH_PROJECT_NUMBER);

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = c.request({
        method: "GET",
        path: "/path/to/foo",
      });
      await expect(r).to.eventually.be.rejectedWith(
        FirebaseError,
        /An Internal error has occurred/,
      );
      expect(nock.isDone()).to.be.true;
    });

    it("should error with a FirebaseError if an invalid responseType is provided", async () => {
      nock("https://example.com").get("/path/to/foo").reply(200, "");

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = c.request({
        method: "GET",
        path: "/path/to/foo",
        // Don't really do this. This is for testing only.
        responseType: "notjson" as "json",
      });
      await expect(r).to.eventually.be.rejectedWith(
        FirebaseError,
        /Unable to interpret response.+/,
      );
      expect(nock.isDone()).to.be.true;
    });

    it("should resolve a 400 GET request", async () => {
      nock("https://example.com").get("/path/to/foo").reply(400, "who dis?");

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request<unknown, NodeJS.ReadableStream>({
        method: "GET",
        path: "/path/to/foo",
        responseType: "stream",
        resolveOnHTTPError: true,
      });
      expect(r.status).to.equal(400);
      expect(await streamToString(r.body)).to.equal("who dis?");
      expect(nock.isDone()).to.be.true;
    });

    it("should resolve a 404 GET request", async () => {
      nock("https://example.com").get("/path/to/foo").reply(404, "not here");

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request<unknown, NodeJS.ReadableStream>({
        method: "GET",
        path: "/path/to/foo",
        responseType: "stream",
        resolveOnHTTPError: true,
      });
      expect(r.status).to.equal(404);
      expect(await streamToString(r.body)).to.equal("not here");
      expect(nock.isDone()).to.be.true;
    });

    it("should be able to resolve a stream on a 404 GET request", async () => {
      nock("https://example.com").get("/path/to/foo").reply(404, "does not exist");

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request<unknown, NodeJS.ReadableStream>({
        method: "GET",
        path: "/path/to/foo",
        responseType: "stream",
        resolveOnHTTPError: true,
      });
      const data = await streamToString(r.body);
      expect(data).to.deep.equal("does not exist");
      expect(nock.isDone()).to.be.true;
    });

    it("should make a basic GET request if path didn't include a leading slash", async () => {
      nock("https://example.com").get("/path/to/foo").reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "GET",
        path: "path/to/foo",
      });
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a basic GET request if urlPrefix did have a trailing slash", async () => {
      nock("https://example.com").get("/path/to/foo").reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com/" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
      });
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a basic GET request with an api version", async () => {
      nock("https://example.com").get("/v1/path/to/foo").reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com", apiVersion: "v1" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
      });
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a basic GET request with a query string", async () => {
      nock("https://example.com")
        .get("/path/to/foo")
        .query({ key: "value" })
        .reply(200, { success: true });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
        queryParams: { key: "value" },
      });
      expect(r.body).to.deep.equal({ success: true });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a basic GET request and not override the user-agent", async () => {
      nock("https://example.com")
        .get("/path/to/foo")
        .matchHeader("user-agent", "unit tests, silly")
        .reply(200, { success: true });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
        headers: { "user-agent": "unit tests, silly" },
      });
      expect(r.body).to.deep.equal({ success: true });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a basic GET request and set x-goog-user-project if GOOGLE_CLOUD_QUOTA_PROJECT is set", async () => {
      nock("https://example.com")
        .get("/path/to/foo")
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers["x-goog-user-project"]).to.equal("unit tests, silly");
          return [200, { success: true }];
        });
      const prev = process.env["GOOGLE_CLOUD_QUOTA_PROJECT"];
      process.env["GOOGLE_CLOUD_QUOTA_PROJECT"] = "unit tests, silly";
      try {
        const c = new Client({ urlPrefix: "https://example.com" });
        const r = await c.request({
          method: "GET",
          path: "/path/to/foo",
        });

        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      } finally {
        if (prev === undefined) {
          delete process.env["GOOGLE_CLOUD_QUOTA_PROJECT"];
        } else {
          process.env["GOOGLE_CLOUD_QUOTA_PROJECT"] = prev;
        }
      }
    });

    it("should allow explicitly ignoring GOOGLE_CLOUD_QUOTA_PROJECT", async () => {
      nock("https://example.com")
        .get("/path/to/foo")
        .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
          expect(this.req.headers["x-goog-user-project"]).is.undefined;
          return [200, { success: true }];
        });
      const prev = process.env["GOOGLE_CLOUD_QUOTA_PROJECT"];
      process.env["GOOGLE_CLOUD_QUOTA_PROJECT"] = "unit tests, silly";
      try {
        const c = new Client({ urlPrefix: "https://example.com" });
        const r = await c.request({
          method: "GET",
          path: "/path/to/foo",
          ignoreQuotaProject: true,
        });

        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      } finally {
        if (prev === undefined) {
          delete process.env["GOOGLE_CLOUD_QUOTA_PROJECT"];
        } else {
          process.env["GOOGLE_CLOUD_QUOTA_PROJECT"] = prev;
        }
      }
    });

    describe("default quota project", () => {
      let prevEnv: string | undefined;

      beforeEach(() => {
        prevEnv = process.env["GOOGLE_CLOUD_QUOTA_PROJECT"];
        delete process.env["GOOGLE_CLOUD_QUOTA_PROJECT"];
        setDefaultQuotaProject("");
      });

      afterEach(() => {
        setDefaultQuotaProject("");
        if (prevEnv === undefined) {
          delete process.env["GOOGLE_CLOUD_QUOTA_PROJECT"];
        } else {
          process.env["GOOGLE_CLOUD_QUOTA_PROJECT"] = prevEnv;
        }
      });

      it("should set x-goog-user-project to defaultQuotaProject on authenticated HTTPS requests", async () => {
        setDefaultQuotaProject("my-default-project");
        expect(getDefaultQuotaProject()).to.equal("my-default-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.equal("my-default-project");
            return [200, { success: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        const r = await c.get("/path/to/foo");
        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should not set x-goog-user-project when defaultQuotaProject is empty", async () => {
        nock("https://example.com")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { success: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        const r = await c.get("/path/to/foo");
        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should preserve an explicit x-goog-user-project header over defaultQuotaProject", async () => {
        setDefaultQuotaProject("my-default-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.equal("explicit-project");
            return [200, { success: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        const r = await c.get("/path/to/foo", {
          headers: { "x-goog-user-project": "explicit-project" },
        });
        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should prefer GOOGLE_CLOUD_QUOTA_PROJECT over defaultQuotaProject and explicit header", async () => {
        setDefaultQuotaProject("my-default-project");
        process.env["GOOGLE_CLOUD_QUOTA_PROJECT"] = "env-quota-project";

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.equal("env-quota-project");
            return [200, { success: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        const r = await c.get("/path/to/foo", {
          headers: { "x-goog-user-project": "explicit-project" },
        });
        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should omit defaultQuotaProject when ignoreQuotaProject is set on request options", async () => {
        setDefaultQuotaProject("my-default-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { success: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        const r = await c.get("/path/to/foo", { ignoreQuotaProject: true });
        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should omit defaultQuotaProject when ignoreQuotaProject is set on ClientOptions", async () => {
        setDefaultQuotaProject("my-default-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { success: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com", ignoreQuotaProject: true });
        const r = await c.get("/path/to/foo");
        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should allow per-request ignoreQuotaProject: false to override ClientOptions.ignoreQuotaProject", async () => {
        setDefaultQuotaProject("my-default-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.equal("my-default-project");
            return [200, { success: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com", ignoreQuotaProject: true });
        const r = await c.get("/path/to/foo", { ignoreQuotaProject: false });
        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should not set defaultQuotaProject on unauthenticated (auth: false) clients", async () => {
        setDefaultQuotaProject("my-default-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { success: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com", auth: false });
        const r = await c.get("/path/to/foo");
        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should not set defaultQuotaProject on local insecure (http://) requests", async () => {
        setDefaultQuotaProject("my-default-project");

        nock("http://localhost")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { success: true }];
          });

        const c = new Client({ urlPrefix: "http://localhost" });
        const r = await c.get("/path/to/foo");
        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should retry without x-goog-user-project on 403 USER_PROJECT_DENIED and omit it on subsequent requests", async () => {
        setDefaultQuotaProject("denied-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.equal("denied-project");
            return [
              403,
              {
                error: {
                  code: 403,
                  message:
                    "Caller does not have required permission to use project denied-project.",
                  status: "PERMISSION_DENIED",
                  details: [
                    {
                      "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                      reason: "USER_PROJECT_DENIED",
                      domain: "googleapis.com",
                    },
                  ],
                },
              },
            ];
          })
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { success: true }];
          })
          .get("/path/to/bar")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            // Subsequent request should omit x-goog-user-project immediately.
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { second: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        const r1 = await c.get("/path/to/foo");
        expect(r1.body).to.deep.equal({ success: true });

        const r2 = await c.get("/path/to/bar");
        expect(r2.body).to.deep.equal({ second: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should retry without x-goog-user-project on 403 mentioning serviceusage.services.use", async () => {
        setDefaultQuotaProject("denied-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(403, {
            error: {
              code: 403,
              message:
                "Grant the caller the roles/serviceusage.serviceUsageConsumer role, or a custom role with the serviceusage.services.use permission.",
              status: "PERMISSION_DENIED",
            },
          })
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { success: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        const r = await c.get("/path/to/foo", { resolveOnHTTPError: true });
        expect(r.status).to.equal(200);
        expect(r.body).to.deep.equal({ success: true });
        expect(nock.isDone()).to.be.true;
      });

      it("should not retry on unrelated 403 permission errors", async () => {
        setDefaultQuotaProject("my-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(403, {
            error: {
              code: 403,
              message: "Missing permission datastore.entities.list on project my-project.",
              status: "PERMISSION_DENIED",
            },
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        await expect(c.get("/path/to/foo")).to.eventually.be.rejectedWith(FirebaseError);
        expect(nock.isDone()).to.be.true;
      });

      it("should not fall back when GOOGLE_CLOUD_QUOTA_PROJECT or explicit header is set", async () => {
        process.env.GOOGLE_CLOUD_QUOTA_PROJECT = "explicit-env-project";
        setDefaultQuotaProject("default-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(403, {
            error: {
              code: 403,
              message: "Caller does not have serviceusage.services.use.",
              status: "PERMISSION_DENIED",
              details: [{ reason: "USER_PROJECT_DENIED" }],
            },
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        await expect(c.get("/path/to/foo")).to.eventually.be.rejectedWith(FirebaseError);
        expect(nock.isDone()).to.be.true;
      });

      it("should prefer per-request defaultQuotaProject over global default and share USER_PROJECT_DENIED fallback", async () => {
        setDefaultQuotaProject("global-project");

        nock("https://example.com")
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.equal("per-req-project");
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
          })
          .get("/path/to/foo")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { ok: true }];
          })
          .get("/path/to/bar")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { ok: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        await c.get("/path/to/foo", { defaultQuotaProject: "per-req-project" });
        expect(isQuotaProjectDenied("per-req-project")).to.be.true;
        expect(isQuotaProjectDenied("global-project")).to.be.false;

        // Also omitted when a later request uses the same project as the global default.
        setDefaultQuotaProject("per-req-project");
        await c.get("/path/to/bar");
        expect(nock.isDone()).to.be.true;

        setDefaultQuotaProject("");
        expect(isQuotaProjectDenied("per-req-project")).to.be.false;
      });

      it("should omit x-goog-user-project when markQuotaProjectDenied was called and still let GOOGLE_CLOUD_QUOTA_PROJECT or explicit header win", async () => {
        markQuotaProjectDenied("denied-project");
        expect(isQuotaProjectDenied("denied-project")).to.be.true;

        nock("https://example.com")
          .get("/path/to/omitted")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.be.undefined;
            return [200, { ok: true }];
          })
          .get("/path/to/explicit-header")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.equal("header-project");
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
          })
          .get("/path/to/env")
          .reply(function (this: nock.ReplyFnContext): nock.ReplyFnResult {
            expect(this.req.headers["x-goog-user-project"]).to.equal("denied-project");
            return [200, { ok: true }];
          });

        const c = new Client({ urlPrefix: "https://example.com" });
        await c.get("/path/to/omitted", { defaultQuotaProject: "denied-project" });

        await expect(
          c.get("/path/to/explicit-header", {
            defaultQuotaProject: "other-project",
            headers: { "x-goog-user-project": "header-project" },
          }),
        ).to.eventually.be.rejectedWith(FirebaseError);
        expect(isQuotaProjectDenied("other-project")).to.be.false;

        process.env.GOOGLE_CLOUD_QUOTA_PROJECT = "denied-project";
        await c.get("/path/to/env", { defaultQuotaProject: "denied-project" });
        expect(nock.isDone()).to.be.true;
      });
    });

    it("should handle a 204 response with no data", async () => {
      nock("https://example.com").get("/path/to/foo").reply(204);

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
      });
      expect(r.body).to.deep.equal(undefined);
      expect(nock.isDone()).to.be.true;
    });

    it("should be able to time out if the request takes too long", async () => {
      nock("https://example.com").get("/path/to/foo").delay(200).reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com/" });
      await expect(
        c.request({
          method: "GET",
          path: "/path/to/foo",
          timeout: 10,
        }),
      ).to.eventually.be.rejectedWith(FirebaseError, "Timeout reached making request");
      expect(nock.isDone()).to.be.true;
    });

    it("should be able to be killed by a signal", async () => {
      nock("https://example.com").get("/path/to/foo").delay(200).reply(200, { foo: "bar" });

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 10);
      const c = new Client({ urlPrefix: "https://example.com/" });
      await expect(
        c.request({
          method: "GET",
          path: "/path/to/foo",
          signal: controller.signal,
        }),
      ).to.eventually.be.rejectedWith(FirebaseError, "Timeout reached making request");
      expect(nock.isDone()).to.be.true;
    });

    it("should make a basic POST request", async () => {
      const POST_DATA = { post: "data" };
      nock("https://example.com")
        .matchHeader("Content-Type", "application/json")
        .post("/path/to/foo", POST_DATA)
        .reply(200, { success: true });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "POST",
        path: "/path/to/foo",
        body: POST_DATA,
      });
      expect(r.body).to.deep.equal({ success: true });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a basic POST request without overriding Content-Type", async () => {
      const POST_DATA = { post: "data" };
      nock("https://example.com")
        .matchHeader("Content-Type", "application/json+customcontent")
        .post("/path/to/foo", POST_DATA)
        .reply(200, { success: true });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "POST",
        path: "/path/to/foo",
        body: POST_DATA,
        headers: { "Content-Type": "application/json+customcontent" },
      });
      expect(r.body).to.deep.equal({ success: true });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a basic POST request with a stream", async () => {
      nock("https://example.com").post("/path/to/foo", "hello world").reply(200, { success: true });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "POST",
        path: "/path/to/foo",
        body: stringToStream("hello world"),
      });
      expect(r.body).to.deep.equal({ success: true });
      expect(nock.isDone()).to.be.true;
    });

    it("should preserve XML messages", async () => {
      const xml = "<?xml version='1.0' encoding='UTF-8'?><Message>Hello!</Message>";
      nock("https://example.com").get("/path/to/foo").reply(200, xml);

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.request({
        method: "GET",
        path: "/path/to/foo",
        responseType: "xml",
      });
      expect(r.body).to.deep.equal(xml);
      expect(nock.isDone()).to.be.true;
    });

    it("should preserve XML messages on error", async () => {
      const xml =
        "<?xml version='1.0' encoding='UTF-8'?><Error><Code>EntityTooLarge</Code></Error>";
      nock("https://example.com").get("/path/to/foo").reply(400, xml);

      const c = new Client({ urlPrefix: "https://example.com" });
      await expect(
        c.request({
          method: "GET",
          path: "/path/to/foo",
          responseType: "xml",
        }),
      ).to.eventually.be.rejectedWith(FirebaseError, /EntityTooLarge/);
      expect(nock.isDone()).to.be.true;
    });

    describe("with a proxy", () => {
      let proxyServer: Server;
      let targetServer: Server;
      // Save and clear every proxy variable: proxyURIFromEnv() prefers
      // HTTPS_PROXY/https_proxy, so an ambient value would override HTTP_PROXY.
      const envVars = [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "NO_PROXY",
        "no_proxy",
      ];
      let savedEnv: Record<string, string | undefined>;
      let proxiedRequests = 0;
      before(async () => {
        proxyServer = proxySetup(createServer());
        // undici tunnels through the proxy with CONNECT; count those and plain proxied requests.
        proxyServer.on("connect", () => proxiedRequests++);
        proxyServer.on("request", () => proxiedRequests++);
        targetServer = createServer((req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ proxied: true }));
        });
        await Promise.all([
          new Promise<void>((resolve) => {
            proxyServer.listen(52672, () => resolve());
          }),
          new Promise<void>((resolve) => {
            targetServer.listen(52673, () => resolve());
          }),
        ]);
        savedEnv = {};
        for (const name of envVars) {
          savedEnv[name] = process.env[name];
          delete process.env[name];
        }
        process.env.HTTP_PROXY = "http://127.0.0.1:52672";
      });

      // The Mocha bootstrap swaps global fetch for node-fetch, which ignores the
      // undici dispatcher apiv2 uses for proxying. Use undici's fetch here, like
      // Node.js does, so requests really go through (or around) the proxy.
      let originalFetch: typeof globalThis.fetch;
      beforeEach(() => {
        proxiedRequests = 0;
        delete process.env.NO_PROXY;
        delete process.env.no_proxy;
        originalFetch = globalThis.fetch;
        globalThis.fetch = undiciFetch as unknown as typeof globalThis.fetch;
        // Requests that skip the proxy use undici's global dispatcher, which the
        // nock helper blocks from making real connections.
        nock.enableNetConnect("127.0.0.1:52673");
      });

      afterEach(() => {
        globalThis.fetch = originalFetch;
      });

      after(async () => {
        await Promise.all([
          new Promise((resolve) => proxyServer.close(resolve)),
          new Promise((resolve) => targetServer.close(resolve)),
        ]);
        for (const [name, value] of Object.entries(savedEnv)) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      });

      it("should be able to make a basic GET request", async () => {
        const c = new Client({
          urlPrefix: "http://127.0.0.1:52673",
        });
        const r = await c.request({
          method: "GET",
          path: "/path/to/foo",
        });
        expect(r.body).to.deep.equal({ proxied: true });
        expect(proxiedRequests).to.equal(1);
        expect(nock.isDone()).to.be.true;
      });

      for (const name of ["NO_PROXY", "no_proxy"]) {
        it(`should connect directly to hosts listed in ${name}`, async () => {
          process.env[name] = "localhost,127.0.0.1";
          const c = new Client({ urlPrefix: "http://127.0.0.1:52673" });
          const r = await c.request({ method: "GET", path: "/path/to/foo" });
          expect(r.body).to.deep.equal({ proxied: true });
          expect(proxiedRequests).to.equal(0);
        });
      }

      it("should still proxy hosts NO_PROXY does not list", async () => {
        process.env.NO_PROXY = "example.com,127.0.0.1:1234";
        const c = new Client({ urlPrefix: "http://127.0.0.1:52673" });
        await c.request({ method: "GET", path: "/path/to/foo" });
        expect(proxiedRequests).to.equal(1);
      });
    });
  });

  describe("bypassesProxy", () => {
    const cases: Array<[string, string | undefined, boolean]> = [
      ["http://127.0.0.1:8080/", undefined, false],
      ["http://127.0.0.1:8080/", "", false],
      ["http://127.0.0.1:8080/", "localhost,127.0.0.1", true],
      ["http://127.0.0.1:8080/", "localhost 127.0.0.1", true],
      ["http://localhost:9099/", " LOCALHOST , 127.0.0.1", true],
      ["https://firebase.googleapis.com/", "localhost,127.0.0.1", false],
      ["https://firebase.googleapis.com/", "*", true],
      ["https://firebase.googleapis.com/", "localhost,*", true],
      ["https://firebase.googleapis.com/", ".googleapis.com", true],
      ["https://firebase.googleapis.com/", "*.googleapis.com", true],
      ["https://firebase.googleapis.com/", "googleapis.com", false],
      ["https://googleapis.com/", ".googleapis.com", false],
      ["https://googleapis.com/", "*.googleapis.com", false],
      ["https://notgoogleapis.com/", ".googleapis.com", false],
      ["http://127.0.0.1:8080/", "127.0.0.1:8080", true],
      ["http://127.0.0.1:9000/", "127.0.0.1:8080", false],
      ["https://example.com/", "example.com:443", true],
      ["http://example.com/", "example.com:443", false],
      ["http://[::1]:8080/", "::1", true],
      ["http://[::1]:8080/", "[::1]", true],
      ["http://[::1]:8080/", "[::1]:8080", true],
      ["http://[::1]:8080/", "[::1]:9000", false],
      ["http://127.0.0.1:8080/", "127.0.0.1:abc", false],
      ["http://127.0.0.1:8080/", "127.0.0.1:", false],
      ["http://127.0.0.1:8080/", "127.0.0.1:0", false],
      ["http://[::1]:8080/", "[::1]:abc", false],
      ["http://[::1]:8080/", "[::1]:0", false],
      ["http://127.0.0.1:8080/", "127.0.0.1:abc,127.0.0.1", true],
    ];
    for (const [url, noProxy, expected] of cases) {
      it(`should return ${String(expected)} for ${url} with NO_PROXY=${JSON.stringify(noProxy)}`, () => {
        expect(bypassesProxy(new URL(url), noProxy)).to.equal(expected);
      });
    }
  });

  describe("authTransporterAgent", () => {
    const proxyVars = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
    let saved: Record<string, string | undefined>;
    beforeEach(() => {
      saved = {};
      for (const name of proxyVars) {
        saved[name] = process.env[name];
        delete process.env[name];
      }
    });
    afterEach(() => {
      for (const name of proxyVars) {
        if (saved[name] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = saved[name];
        }
      }
    });

    it("should return the no-keep-alive agent when no proxy is set", () => {
      expect(authTransporterAgent()).to.equal(noKeepAliveAgent);
    });

    for (const name of proxyVars) {
      it(`should return undefined when ${name} is set`, () => {
        process.env[name] = "http://127.0.0.1:52672";
        expect(authTransporterAgent()).to.be.undefined;
      });
    }
  });

  describe("verbs", () => {
    it("should make a GET request", async () => {
      nock("https://example.com").get("/path/to/foo").reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.get("/path/to/foo");
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a POST request", async () => {
      const POST_DATA = { post: "data" };
      nock("https://example.com").post("/path/to/foo", POST_DATA).reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.post("/path/to/foo", POST_DATA);
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a PUT request", async () => {
      const DATA = { post: "data" };
      nock("https://example.com").put("/path/to/foo", DATA).reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.put("/path/to/foo", DATA);
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a PATCH request", async () => {
      const DATA = { post: "data" };
      nock("https://example.com").patch("/path/to/foo", DATA).reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.patch("/path/to/foo", DATA);
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });

    it("should make a DELETE request", async () => {
      nock("https://example.com").delete("/path/to/foo").reply(200, { foo: "bar" });

      const c = new Client({ urlPrefix: "https://example.com" });
      const r = await c.delete("/path/to/foo");
      expect(r.body).to.deep.equal({ foo: "bar" });
      expect(nock.isDone()).to.be.true;
    });
  });

  describe("401 auth refresh and retry", () => {
    let sandbox: sinon.SinonSandbox;
    let prevGetAccessToken: typeof auth.getAccessToken;
    let localAuthStub: sinon.SinonStub;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      setAccessToken();
      prevGetAccessToken = auth.getAccessToken;
      localAuthStub = sandbox.stub();
      (auth as { getAccessToken: typeof auth.getAccessToken }).getAccessToken =
        localAuthStub as unknown as typeof auth.getAccessToken;
    });

    afterEach(() => {
      (auth as { getAccessToken: typeof auth.getAccessToken }).getAccessToken = prevGetAccessToken;
      sandbox.restore();
      setAccessToken();
    });

    it("should refresh token and retry once when a request receives 401", async () => {
      localAuthStub.onFirstCall().resolves({ access_token: "stale-token" });
      localAuthStub.onSecondCall().resolves({ access_token: "fresh-token" });
      nock("https://example.com")
        .post("/path/to/foo", { page: 1 })
        .matchHeader("Authorization", "Bearer stale-token")
        .reply(401, { error: { message: "Request had invalid authentication credentials." } });
      nock("https://example.com")
        .post("/path/to/foo", { page: 1 })
        .matchHeader("Authorization", "Bearer fresh-token")
        .reply(200, { ok: true });

      const c = new Client({ urlPrefix: "https://example.com", auth: true });
      const r = await c.post<{ page: number }, { ok: boolean }>("/path/to/foo", { page: 1 });
      expect(r.body).to.deep.equal({ ok: true });
      expect(nock.isDone()).to.be.true;
    });

    it("should reject with 401 if the retry after refreshing also returns 401", async () => {
      localAuthStub.resolves({ access_token: "bad-token" });
      nock("https://example.com")
        .get("/path/to/foo")
        .twice()
        .reply(401, { error: { message: "Unauthorized" } });

      const c = new Client({ urlPrefix: "https://example.com", auth: true });
      await expect(c.get("/path/to/foo")).to.be.rejectedWith(FirebaseError, /401/);
      expect(nock.isDone()).to.be.true;
    });

    it("should respect ADC token expiry and refresh before expiry", async () => {
      const clock = sandbox.useFakeTimers({ now: 1_000_000_000_000 });
      sandbox.stub(auth, "loggedIn").returns(false);
      sandbox.stub(auth, "haveValidTokens").returns(false);
      localAuthStub.resolves({ access_token: "fresh-adc-token" });

      setAccessToken("cached-adc-token", clock.now + 60 * 60 * 1000);
      expect(await getAccessToken()).to.equal("cached-adc-token");

      clock.tick(57 * 60 * 1000);
      expect(await getAccessToken()).to.equal("fresh-adc-token");
    });
  });
});
