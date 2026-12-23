import { expect } from "chai";
import * as http from "http";
import { AddressInfo } from "net";
import { Gaxios, GaxiosOptions } from "gaxios";
import { GoogleAuth, GoogleAuthOptions } from "google-auth-library";
import * as nock from "nock";
import * as sinon from "sinon";

import * as apiv2 from "./apiv2";
import { noKeepAliveAgent } from "./apiv2";
import * as auth from "./auth";
import * as env from "./env";
import { FirebaseError } from "./error";
import type { Options } from "./options";
import { authClientOptions, refreshAuth, requireAuth } from "./requireAuth";

function getTransporterOptions(options: GoogleAuthOptions): GaxiosOptions | undefined {
  return options.clientOptions && "transporterOptions" in options.clientOptions
    ? options.clientOptions.transporterOptions
    : undefined;
}

describe("requireAuth", () => {
  describe("authClientOptions", () => {
    // NO_PROXY too: gaxios skips the proxy for hosts it lists.
    const proxyVars = [
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
      "NO_PROXY",
      "no_proxy",
    ];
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

    it("should use the no-keep-alive agent when no proxy is set", () => {
      const options = authClientOptions({ scopes: ["scope"] });

      expect(getTransporterOptions(options)?.agent).to.equal(noKeepAliveAgent);
    });

    it("should leave the agent out when a proxy is set", () => {
      process.env.HTTPS_PROXY = "http://127.0.0.1:52672";

      const options = authClientOptions({ scopes: ["scope"] });

      expect(getTransporterOptions(options)).to.not.have.property("agent");
    });

    it("should keep the caller's options", () => {
      const options = authClientOptions({
        scopes: ["scope"],
        projectId: "project",
        clientOptions: { transporterOptions: { timeout: 1234 } },
      });

      expect(options.scopes).to.deep.equal(["scope"]);
      expect(options.projectId).to.equal("project");
      expect(getTransporterOptions(options)?.timeout).to.equal(1234);
    });

    describe("with a proxy server", () => {
      let proxy: http.Server;
      let tunnels: string[];

      beforeEach(async () => {
        tunnels = [];
        // Records the CONNECT tunnel each HTTPS request asks for, then refuses it.
        proxy = http.createServer();
        proxy.on("connect", (req, socket) => {
          tunnels.push(req.url ?? "");
          socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        });
        await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
        process.env.HTTPS_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
        // The request goes to the proxy, but nock checks the target host.
        nock.enableNetConnect("oauth2.example.test");
      });

      afterEach(async () => {
        await new Promise((resolve) => proxy.close(resolve));
      });

      it("should send token requests through the proxy", async () => {
        // The auth client's transporter applies `transporterOptions` as gaxios defaults.
        const transporter = new Gaxios(getTransporterOptions(authClientOptions({})) ?? {});

        await expect(
          transporter.request({
            url: "https://oauth2.example.test/token",
            method: "POST",
            retry: false,
          }),
        ).to.be.rejected;

        expect(tunnels).to.deep.equal(["oauth2.example.test:443"]);
      });
    });
  });

  describe("refreshAuth", () => {
    let sandbox: sinon.SinonSandbox;
    let savedFirebaseToken: string | undefined;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      savedFirebaseToken = process.env.FIREBASE_TOKEN;
      delete process.env.FIREBASE_TOKEN;
      sandbox.stub(env, "isFirebaseStudio").returns(false);
      sandbox.stub(auth, "loggedIn").returns(false);
      sandbox.stub(auth, "haveValidTokens").returns(false);
      apiv2.setAccessToken();
      apiv2.setRefreshToken();
    });

    afterEach(() => {
      sandbox.restore();
      apiv2.setAccessToken();
      apiv2.setRefreshToken();
      if (savedFirebaseToken === undefined) {
        delete process.env.FIREBASE_TOKEN;
      } else {
        process.env.FIREBASE_TOKEN = savedFirebaseToken;
      }
    });

    it("returns a fresh token when authenticated via ADC", async () => {
      const firstExpiry = Date.now() + 60 * 60 * 1000;
      const secondExpiry = firstExpiry + 60 * 60 * 1000;
      const getAccessTokenStub = sandbox.stub(GoogleAuth.prototype, "getAccessToken");
      getAccessTokenStub.onFirstCall().callsFake(async function (this: GoogleAuth) {
        this.cachedCredential = {
          credentials: { expiry_date: firstExpiry },
        } as unknown as GoogleAuth["cachedCredential"];
        return "adc-token-1";
      });
      getAccessTokenStub.onSecondCall().callsFake(async function (this: GoogleAuth) {
        this.cachedCredential = {
          credentials: { expiry_date: secondExpiry },
        } as unknown as GoogleAuth["cachedCredential"];
        return "adc-token-2";
      });
      sandbox
        .stub(GoogleAuth.prototype, "getCredentials")
        .resolves({ client_email: "svc@example.iam.gserviceaccount.com" });

      const options = { project: "test-project" } as unknown as Options;
      const email = await requireAuth(options);
      expect(email).to.equal("svc@example.iam.gserviceaccount.com");

      const refreshed = await refreshAuth();
      expect(refreshed.access_token).to.equal("adc-token-2");
    });

    it("proactively refreshes an expiring ADC token before a 401 occurs", async () => {
      const prevGetAccessToken = auth.getAccessToken;
      const wrapped = (
        prevGetAccessToken as unknown as { wrappedMethod?: typeof auth.getAccessToken }
      ).wrappedMethod;
      if (wrapped) {
        (auth as { getAccessToken: typeof auth.getAccessToken }).getAccessToken = wrapped;
      }
      try {
        const clock = sandbox.useFakeTimers({ now: 1_000_000_000_000 });
        const firstExpiry = clock.now + 60 * 60 * 1000;
        const secondExpiry = firstExpiry + 60 * 60 * 1000;
        const getAccessTokenStub = sandbox.stub(GoogleAuth.prototype, "getAccessToken");
        getAccessTokenStub.onFirstCall().callsFake(async function (this: GoogleAuth) {
          this.cachedCredential = {
            credentials: { expiry_date: firstExpiry },
          } as unknown as GoogleAuth["cachedCredential"];
          return "adc-token-1";
        });
        getAccessTokenStub.onSecondCall().callsFake(async function (this: GoogleAuth) {
          this.cachedCredential = {
            credentials: { expiry_date: secondExpiry },
          } as unknown as GoogleAuth["cachedCredential"];
          return "adc-token-2";
        });
        sandbox
          .stub(GoogleAuth.prototype, "getCredentials")
          .resolves({ client_email: "svc@example.iam.gserviceaccount.com" });

        const options = { project: "test-project" } as unknown as Options;
        await requireAuth(options);

        // Before the refresh buffer, the cached ADC token is reused without re-authenticating.
        expect(await apiv2.getAccessToken()).to.equal("adc-token-1");
        expect(getAccessTokenStub.callCount).to.equal(1);

        // Advance to within 3 minutes of expiry; apiv2 should proactively refresh via auth.
        clock.tick(57 * 60 * 1000);
        expect(await apiv2.getAccessToken()).to.equal("adc-token-2");
        expect(getAccessTokenStub.callCount).to.equal(2);
        // Subsequent calls reuse the new cached token.
        expect(await apiv2.getAccessToken()).to.equal("adc-token-2");
        expect(getAccessTokenStub.callCount).to.equal(2);
      } finally {
        (auth as { getAccessToken: typeof auth.getAccessToken }).getAccessToken =
          prevGetAccessToken;
      }
    });

    it("resets the cached GoogleAuth client when refreshAuth is called before expiry", async () => {
      const clock = sandbox.useFakeTimers({ now: 1_000_000_000_000 });
      const firstExpiry = clock.now + 60 * 60 * 1000;
      const secondExpiry = clock.now + 120 * 60 * 1000;
      const seenInstances = new Set<GoogleAuth>();
      const getAccessTokenStub = sandbox.stub(GoogleAuth.prototype, "getAccessToken");
      getAccessTokenStub.onFirstCall().callsFake(async function (this: GoogleAuth) {
        seenInstances.add(this);
        this.cachedCredential = {
          credentials: { expiry_date: firstExpiry },
        } as unknown as GoogleAuth["cachedCredential"];
        return "adc-token-1";
      });
      getAccessTokenStub.onSecondCall().callsFake(async function (this: GoogleAuth) {
        seenInstances.add(this);
        this.cachedCredential = {
          credentials: { expiry_date: secondExpiry },
        } as unknown as GoogleAuth["cachedCredential"];
        return "adc-token-2";
      });
      sandbox
        .stub(GoogleAuth.prototype, "getCredentials")
        .resolves({ client_email: "svc@example.iam.gserviceaccount.com" });

      const options = { project: "test-project" } as unknown as Options;
      await requireAuth(options);

      // Simulate an early 401 refresh at 30 minutes (outside google-auth-library's 5m window).
      clock.tick(30 * 60 * 1000);
      const refreshed = await refreshAuth();
      expect(refreshed.access_token).to.equal("adc-token-2");
      expect(seenInstances.size).to.equal(2);
    });

    it("throws FirebaseError when ADC returns no access token on refresh", async () => {
      const getAccessTokenStub = sandbox.stub(GoogleAuth.prototype, "getAccessToken");
      getAccessTokenStub.onFirstCall().resolves("adc-token-1");
      getAccessTokenStub.onSecondCall().resolves(null);
      sandbox
        .stub(GoogleAuth.prototype, "getCredentials")
        .resolves({ client_email: "svc@example.iam.gserviceaccount.com" });

      const options = { project: "test-project" } as unknown as Options;
      await requireAuth(options);

      await expect(refreshAuth()).to.be.rejectedWith(
        FirebaseError,
        /Unable to refresh auth: no access token returned/,
      );
    });
  });
});
