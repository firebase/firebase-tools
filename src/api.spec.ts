import { expect } from "chai";

import * as utils from "./utils";

describe("api", () => {
  beforeEach(() => {
    // The api module resolves env var statically so we need to
    // do lazy imports and clear the import each time.
    delete require.cache[require.resolve("./api")];
  });

  afterEach(() => {
    delete process.env.FIRESTORE_EMULATOR_HOST;
    delete process.env.FIRESTORE_URL;
    delete process.env.FIREBASE_TELEMETRY_ADMIN_URL;

    // This is dirty, but utils keeps stateful overrides and we need to clear it
    utils.envOverrides.length = 0;
  });

  after(() => {
    delete require.cache[require.resolve("./api")];
  });

  it("should override with FIRESTORE_URL", () => {
    process.env.FIRESTORE_URL = "http://foobar.com";

    const api = require("./api");
    expect(api.firestoreOrigin()).to.eq("http://foobar.com");
  });

  it("should prefer FIRESTORE_EMULATOR_HOST to FIRESTORE_URL", () => {
    process.env.FIRESTORE_EMULATOR_HOST = "localhost:8080";
    process.env.FIRESTORE_URL = "http://foobar.com";

    const api = require("./api");
    expect(api.firestoreOriginOrEmulator()).to.eq("http://localhost:8080");
  });

  describe("firebaseTelemetryAdminOrigin", () => {
    it("should return the global origin when location is omitted, empty, or global", () => {
      const api = require("./api");
      expect(api.firebaseTelemetryAdminOrigin()).to.eq(
        "https://firebasetelemetryadmin.googleapis.com",
      );
      expect(api.firebaseTelemetryAdminOrigin("")).to.eq(
        "https://firebasetelemetryadmin.googleapis.com",
      );
      expect(api.firebaseTelemetryAdminOrigin("global")).to.eq(
        "https://firebasetelemetryadmin.googleapis.com",
      );
    });

    it("should return the regional origin when a non-global location is provided", () => {
      const api = require("./api");
      expect(api.firebaseTelemetryAdminOrigin("us-central1")).to.eq(
        "https://us-central1-firebasetelemetryadmin.googleapis.com",
      );
    });

    it("should override with FIREBASE_TELEMETRY_ADMIN_URL", () => {
      process.env.FIREBASE_TELEMETRY_ADMIN_URL = "http://localhost:9000";

      const api = require("./api");
      expect(api.firebaseTelemetryAdminOrigin("us-central1")).to.eq("http://localhost:9000");
    });
  });
});
