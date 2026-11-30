import * as hash from "./hash";
import { applyBackendHashToBackends } from "./applyHash";
import * as backend from "../backend";
import { expect } from "chai";
import * as sinon from "sinon";

const EMPTY_ENDPOINT: backend.Endpoint = {
  id: "id",
  region: "region",
  project: "project",
  platform: "gcfv2",
  runtime: "nodejs16",
  entryPoint: "ep",
  httpsTrigger: {},
  secretEnvironmentVariables: [],
};

describe("applyHash", () => {
  afterEach(() => {
    sinon.verifyAndRestore();
  });

  describe("applyBackendHashToBackends", () => {
    it("should applyHash to each endpoint of a given backend", () => {
      // Prepare
      const context = {
        projectId: "projectId",
        sources: {
          backend1: {
            functionsSourceV1Hash: "backend1_sourceV1",
            functionsSourceV2Hash: "backend1_sourceV2",
          },
          backend2: {
            functionsSourceV1Hash: "backend2_sourceV1",
            functionsSourceV2Hash: "backend2_sourceV2",
          },
        },
      };
      const endpoint1: backend.Endpoint = {
        ...EMPTY_ENDPOINT,
        id: "endpoint1",
        platform: "gcfv1",
        codebase: "backend1",
        secretEnvironmentVariables: [
          {
            key: "key",
            secret: "secret1",
            projectId: "projectId",
            version: "1",
          },
        ],
      };
      const endpoint2: backend.Endpoint = {
        ...EMPTY_ENDPOINT,
        id: "endpoint2",
        platform: "gcfv2",
        codebase: "backend2",
        secretEnvironmentVariables: [
          {
            key: "key",
            secret: "secret2",
            projectId: "projectId",
            version: "2",
          },
        ],
      };

      const backend1 = backend.of(endpoint1);
      const backend2 = backend.of(endpoint2);

      backend1.environmentVariables.test = "backend1_env_hash";
      backend2.environmentVariables.test = "backend2_env_hash";

      const backends = { backend1, backend2 };

      const getEnvironmentVariablesHash = sinon.stub(hash, "getEnvironmentVariablesHash");
      getEnvironmentVariablesHash.callsFake(
        (backend: backend.Backend) => "env=" + backend.environmentVariables.test,
      );
      const getSecretsHash = sinon.stub(hash, "getSecretsHash");
      getSecretsHash.callsFake(
        (endpoint: backend.Endpoint) =>
          `secret=${String(endpoint.secretEnvironmentVariables?.[0].secret)}`,
      );

      const getEndpointHash = sinon.stub(hash, "getEndpointHash");
      getEndpointHash.callsFake((source?: string, env?: string, secrets?: string) =>
        [source, env, secrets].join("&"),
      );

      // Execute
      applyBackendHashToBackends(backends, context);

      // Expect
      expect(getEndpointHash).to.have.been.calledWith(
        "backend1_sourceV1",
        "env=backend1_env_hash",
        "secret=secret1",
      );
      expect(endpoint1.hash).to.equal("backend1_sourceV1&env=backend1_env_hash&secret=secret1");
      expect(getEndpointHash).to.have.been.calledWith(
        "backend2_sourceV2",
        "env=backend2_env_hash",
        "secret=secret2",
      );
      expect(endpoint2.hash).to.equal("backend2_sourceV2&env=backend2_env_hash&secret=secret2");
      expect(getEnvironmentVariablesHash).to.have.been.calledWith(backend1);
      expect(getEnvironmentVariablesHash).to.have.been.calledWith(backend2);
    });

    it("should hash Cloud Run endpoints with the packaged source hash", () => {
      const context = {
        projectId: "projectId",
        sources: {
          dart: { functionsSourceV2Hash: "dart_source" },
        },
      };
      const endpoint: backend.Endpoint = {
        ...EMPTY_ENDPOINT,
        platform: "run",
        codebase: "dart",
      };
      const getEndpointHash = sinon.stub(hash, "getEndpointHash");
      getEndpointHash.callsFake((source?: string) => `source=${String(source)}`);

      applyBackendHashToBackends({ dart: backend.of(endpoint) }, context);

      expect(endpoint.hash).to.equal("source=dart_source");
    });

    it("should add the endpoint spec hash for Cloud Run endpoints only", () => {
      const run: backend.Endpoint = {
        ...EMPTY_ENDPOINT,
        id: "run",
        platform: "run",
        codebase: "c",
      };
      const v2: backend.Endpoint = {
        ...EMPTY_ENDPOINT,
        id: "v2",
        platform: "gcfv2",
        codebase: "c",
      };
      const getEndpointSpecHash = sinon.stub(hash, "getEndpointSpecHash").returns("spec");
      const getEndpointHash = sinon.stub(hash, "getEndpointHash");
      getEndpointHash.callsFake((...parts: Array<string | undefined>) => parts.join("&"));

      applyBackendHashToBackends(
        { c: backend.of(run, v2) },
        { projectId: "p", sources: { c: { functionsSourceV2Hash: "src" } } },
      );

      expect(getEndpointSpecHash).to.have.been.calledOnceWith(run);
      expect(run.hash?.endsWith("&spec")).to.be.true;
      expect(v2.hash?.endsWith("&")).to.be.true;
    });
  });
});
