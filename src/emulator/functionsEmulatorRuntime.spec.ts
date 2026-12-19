import { expect } from "chai";
import type * as googleAuthLib from "google-auth-library";

import { initializeGcpMetadataStubs } from "./functionsEmulatorRuntime";

function clearMetadataModuleCache(): void {
  for (const key of Object.keys(require.cache)) {
    if (/(?:^|[\\/])(gcp-metadata|google-auth-library)(?:[\\/]|$)/.test(key)) {
      delete require.cache[key];
    }
  }
}

function loadGoogleAuthLibrary(): typeof googleAuthLib {
  return require("google-auth-library") as typeof googleAuthLib;
}

function restoreEnvVar(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

describe("functionsEmulatorRuntime", () => {
  describe("initializeGcpMetadataStubs", () => {
    const originalMetadataDetection = process.env.METADATA_SERVER_DETECTION;
    const originalKService = process.env.K_SERVICE;
    let restoreStubs: (() => void) | undefined;

    beforeEach(() => {
      clearMetadataModuleCache();
    });

    afterEach(() => {
      if (restoreStubs) {
        restoreStubs();
        restoreStubs = undefined;
      }
      restoreEnvVar("METADATA_SERVER_DETECTION", originalMetadataDetection);
      restoreEnvVar("K_SERVICE", originalKService);
      clearMetadataModuleCache();
    });

    it("forces getGCPResidency and _checkIsGCE to false when METADATA_SERVER_DETECTION=none and K_SERVICE is set", async () => {
      process.env.METADATA_SERVER_DETECTION = "none";
      process.env.K_SERVICE = "myEmulatedFunction";

      restoreStubs = initializeGcpMetadataStubs();
      const { GoogleAuth, gcpMetadata } = loadGoogleAuthLibrary();

      expect(gcpMetadata.getGCPResidency()).to.be.false;
      const auth = new GoogleAuth();
      expect(await auth._checkIsGCE()).to.be.false;
    });

    it("handles whitespace and uppercase in METADATA_SERVER_DETECTION=NONE", async () => {
      process.env.METADATA_SERVER_DETECTION = " NONE ";
      process.env.K_SERVICE = "myEmulatedFunction";

      restoreStubs = initializeGcpMetadataStubs();
      const { GoogleAuth, gcpMetadata } = loadGoogleAuthLibrary();

      expect(gcpMetadata.getGCPResidency()).to.be.false;
      const auth = new GoogleAuth();
      expect(await auth._checkIsGCE()).to.be.false;
    });

    it("overrides gcp-metadata even if already cached in require.cache before initialization", async () => {
      process.env.METADATA_SERVER_DETECTION = "none";
      process.env.K_SERVICE = "myEmulatedFunction";

      const { GoogleAuth, gcpMetadata } = loadGoogleAuthLibrary();
      expect(gcpMetadata.getGCPResidency()).to.be.true;

      restoreStubs = initializeGcpMetadataStubs();

      expect(gcpMetadata.getGCPResidency()).to.be.false;
      const auth = new GoogleAuth();
      expect(await auth._checkIsGCE()).to.be.false;
    });

    it("intercepts gcp-metadata when loaded by resolved path (ESM CJS interop)", () => {
      process.env.METADATA_SERVER_DETECTION = "none";
      process.env.K_SERVICE = "myEmulatedFunction";

      restoreStubs = initializeGcpMetadataStubs();
      const resolvedPath = require.resolve("gcp-metadata");
      const gcpMetadata = require(resolvedPath) as typeof googleAuthLib.gcpMetadata;

      expect(gcpMetadata.getGCPResidency()).to.be.false;
    });

    it("does not override getGCPResidency when METADATA_SERVER_DETECTION is set to another mode", () => {
      process.env.METADATA_SERVER_DETECTION = "bios-only";
      process.env.K_SERVICE = "myEmulatedFunction";

      restoreStubs = initializeGcpMetadataStubs();
      const { gcpMetadata } = loadGoogleAuthLibrary();

      expect(gcpMetadata.getGCPResidency()).to.be.true;
    });

    it("does not override getGCPResidency when METADATA_SERVER_DETECTION is unset", () => {
      delete process.env.METADATA_SERVER_DETECTION;
      process.env.K_SERVICE = "myEmulatedFunction";

      restoreStubs = initializeGcpMetadataStubs();
      const { gcpMetadata } = loadGoogleAuthLibrary();

      expect(gcpMetadata.getGCPResidency()).to.be.true;
    });
  });
});
