import { expect } from "chai";
import * as Module from "module";
import type * as googleAuthLib from "google-auth-library";

import { initializeGcpMetadataStubs } from "./functionsEmulatorRuntime";

interface NodeModuleStatic {
  _load: (this: unknown, request: string, ...args: unknown[]) => unknown;
}

const METADATA_MODULE_CACHE_RE = /(?:^|[\\/])(gcp-metadata|google-auth-library)(?:[\\/]|$)/;

function clearMetadataModuleCache(): void {
  for (const key of Object.keys(require.cache)) {
    if (METADATA_MODULE_CACHE_RE.test(key)) {
      delete require.cache[key];
    }
  }
}

function saveAndClearMetadataModuleCache(): Map<string, NodeModule> {
  const saved = new Map<string, NodeModule>();
  for (const key of Object.keys(require.cache)) {
    if (METADATA_MODULE_CACHE_RE.test(key)) {
      const entry = require.cache[key];
      if (entry) {
        saved.set(key, entry);
      }
      delete require.cache[key];
    }
  }
  return saved;
}

function restoreMetadataModuleCache(saved: Map<string, NodeModule>): void {
  clearMetadataModuleCache();
  for (const [key, entry] of saved) {
    require.cache[key] = entry;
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
    let savedModuleCache: Map<string, NodeModule> | undefined;

    beforeEach(() => {
      savedModuleCache = saveAndClearMetadataModuleCache();
    });

    afterEach(() => {
      if (restoreStubs) {
        restoreStubs();
        restoreStubs = undefined;
      }
      restoreEnvVar("METADATA_SERVER_DETECTION", originalMetadataDetection);
      restoreEnvVar("K_SERVICE", originalKService);
      if (savedModuleCache) {
        restoreMetadataModuleCache(savedModuleCache);
        savedModuleCache = undefined;
      } else {
        clearMetadataModuleCache();
      }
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

    it("forwards receiver and trailing Module._load arguments unchanged", () => {
      process.env.METADATA_SERVER_DETECTION = "none";
      const nodeModule = Module as unknown as NodeModuleStatic;
      const realLoad = nodeModule._load;
      const expectedExports = { ok: true };
      const calls: Array<{ receiver: unknown; args: unknown[] }> = [];

      const fakeLoad = function (this: unknown, ...args: unknown[]): unknown {
        calls.push({ receiver: this, args });
        return expectedExports;
      };
      nodeModule._load = fakeLoad;

      try {
        restoreStubs = initializeGcpMetadataStubs();
        expect(restoreStubs).to.be.a("function");
        expect(nodeModule._load).to.not.equal(fakeLoad);

        const customReceiver = { tag: "receiver" };
        const options = { format: "commonjs", source: "module.exports = {};" };

        const result = nodeModule._load.call(
          customReceiver,
          "virtual:example",
          module,
          false,
          options,
          "extra",
        );

        expect(result).to.equal(expectedExports);
        expect(calls).to.have.lengthOf(1);
        expect(calls[0].receiver).to.equal(customReceiver);
        expect(calls[0].args).to.deep.equal(["virtual:example", module, false, options, "extra"]);
        expect(calls[0].args[3]).to.equal(options);
      } finally {
        restoreStubs?.();
        restoreStubs = undefined;
        nodeModule._load = realLoad;
      }
    });
  });
});
