import { expect } from "chai";
import * as http from "http";
import { AddressInfo } from "net";
import { Gaxios, GaxiosOptions } from "gaxios";
import { GoogleAuth, GoogleAuthOptions } from "google-auth-library";
import * as nock from "nock";
import * as sinon from "sinon";

import { noKeepAliveAgent } from "./apiv2";
import { FirebaseError } from "./error";
import { authClientOptions, requireAuth } from "./requireAuth";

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

  describe("autoAuth error handling", () => {
    const sandbox = sinon.createSandbox();
    let savedFirebaseToken: string | undefined;

    beforeEach(() => {
      savedFirebaseToken = process.env.FIREBASE_TOKEN;
      delete process.env.FIREBASE_TOKEN;
    });

    afterEach(() => {
      if (savedFirebaseToken === undefined) {
        delete process.env.FIREBASE_TOKEN;
      } else {
        process.env.FIREBASE_TOKEN = savedFirebaseToken;
      }
      sandbox.restore();
    });

    it("surfaces SSL/TLS certificate errors with NODE_EXTRA_CA_CERTS guidance", async () => {
      const tlsErr = Object.assign(new Error("self-signed certificate in certificate chain"), {
        code: "SELF_SIGNED_CERT_IN_CHAIN",
      });
      sandbox.stub(GoogleAuth.prototype, "getAccessToken").rejects(tlsErr);

      const err = await requireAuth({}).then(
        () => expect.fail("requireAuth should have failed"),
        (e: FirebaseError) => e,
      );

      expect(err).to.be.instanceOf(FirebaseError);
      expect(err.message).to.include("Failed to authenticate: SSL/TLS certificate error");
      expect(err.message).to.include("NODE_EXTRA_CA_CERTS");
      expect(err.message).to.not.include("have you run");
      expect(err.original).to.equal(tlsErr);
    });

    it("falls back to login prompt message for non-TLS autoAuth failures", async () => {
      const credErr = new Error("Could not load the default credentials");
      sandbox.stub(GoogleAuth.prototype, "getAccessToken").rejects(credErr);

      const err = await requireAuth({}).then(
        () => expect.fail("requireAuth should have failed"),
        (e: FirebaseError) => e,
      );

      expect(err).to.be.instanceOf(FirebaseError);
      expect(err.message).to.include("Failed to authenticate, have you run");
      expect(err.original).to.equal(credErr);
    });
  });
});
