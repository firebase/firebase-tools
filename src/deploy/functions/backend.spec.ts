import { expect } from "chai";
import * as sinon from "sinon";

import { FirebaseError } from "../../error";
import * as args from "./args";
import * as backend from "./backend";
import * as gcf from "../../gcp/cloudfunctions";
import * as gcfV2 from "../../gcp/cloudfunctionsv2";
import * as run from "../../gcp/runv2";
import * as experiments from "../../experiments";
import * as utils from "../../utils";
import * as projectConfig from "../../functions/projectConfig";

describe("Backend", () => {
  const FUNCTION_NAME: backend.TargetIds = {
    id: "id",
    region: "region",
    project: "project",
  };

  const ENDPOINT: Omit<backend.Endpoint, "httpsTrigger"> = {
    platform: "gcfv1",
    ...FUNCTION_NAME,
    entryPoint: "function",
    runtime: "nodejs16",
    codebase: projectConfig.DEFAULT_CODEBASE,
    state: "ACTIVE",
  };

  const CLOUD_FUNCTION: Omit<gcf.CloudFunction, gcf.OutputOnlyFields> = {
    name: "projects/project/locations/region/functions/id",
    entryPoint: "function",
    runtime: "nodejs16",
  };

  const CLOUD_FUNCTION_V2_SOURCE: gcfV2.StorageSource = {
    bucket: "sample",
    object: "source.zip",
    generation: "42",
  };

  const CLOUD_FUNCTION_V2: gcfV2.InputCloudFunction = {
    name: "projects/project/locations/region/functions/id",
    buildConfig: {
      entryPoint: "function",
      runtime: "nodejs16",
      source: {
        storageSource: CLOUD_FUNCTION_V2_SOURCE,
      },
      environmentVariables: {},
    },
    serviceConfig: {
      service: "projects/project/locations/region/services/service",
      availableCpu: "1",
      maxInstanceRequestConcurrency: 80,
    },
  };
  const GCF_URL = "https://region-project.cloudfunctions.net/id";
  const HAVE_CLOUD_FUNCTION_V2: gcfV2.OutputCloudFunction = {
    ...CLOUD_FUNCTION_V2,
    serviceConfig: {
      service: "service",
      uri: GCF_URL,
      availableCpu: "1",
      maxInstanceRequestConcurrency: 80,
    },
    url: GCF_URL,
    state: "ACTIVE",
    updateTime: new Date(),
  };

  const RUN_SERVICE: run.Service = {
    name: "projects/project/locations/region/services/id",
    labels: {
      "goog-managed-by": "cloudfunctions",
      "goog-cloudfunctions-runtime": "nodejs16",
      "firebase-functions-codebase": "default",
    },
    annotations: {
      "cloudfunctions.googleapis.com/function-id": "id",
      "cloudfunctions.googleapis.com/trigger-type": "HTTP_TRIGGER",
    },
    template: {
      containers: [
        {
          name: "worker",
          image: "image",
          env: [{ name: "FUNCTION_TARGET", value: "function" }],
          resources: {
            limits: {
              cpu: "1",
              memory: "256Mi",
            },
          },
        },
      ],
      maxInstanceRequestConcurrency: 80,
    },
    generation: 1,
    createTime: "2023-01-01T00:00:00Z",
    updateTime: "2023-01-01T00:00:00Z",
    creator: "user",
    lastModifier: "user",
    etag: "etag",
  };

  const HAVE_CLOUD_FUNCTION: gcf.CloudFunction = {
    ...CLOUD_FUNCTION,
    buildId: "buildId",
    versionId: 1,
    updateTime: new Date(),
    status: "ACTIVE",
  };

  describe("Helper functions", () => {
    it("names", () => {
      expect(backend.functionName(ENDPOINT)).to.equal(
        "projects/project/locations/region/functions/id",
      );
      expect(backend.eventarcTriggerIdForFunction(ENDPOINT)).to.equal("firebase-id-region");
      expect(
        backend.eventarcTriggerIdForFunction({ ...ENDPOINT, region: "us-central1" }),
      ).not.to.equal(backend.eventarcTriggerIdForFunction({ ...ENDPOINT, region: "europe-west1" }));
      expect(
        backend.eventarcTriggerIdForFunction({
          ...ENDPOINT,
          id: "a".repeat(60),
          region: "us-central1",
        }),
      ).to.have.length(63);
      expect(
        backend.eventarcTriggerIdForFunction({
          ...ENDPOINT,
          id: `${"a".repeat(44)}-${"b".repeat(20)}`,
          region: "us-central1",
        }),
      ).to.match(/^firebase-a{44}-[0-9a-f]{8}$/);
    });

    it("merge", () => {
      const BASE_ENDPOINT = { ...ENDPOINT, httpsTrigger: {} };
      const e1 = { ...BASE_ENDPOINT, id: "1" };
      const e21 = { ...BASE_ENDPOINT, id: "2.1" };
      const e22 = { ...BASE_ENDPOINT, id: "2.2" };
      const e3 = { ...BASE_ENDPOINT, id: "3" };

      const b1 = backend.of(e1);
      b1.environmentVariables = { foo: "bar" };
      b1.requiredAPIs = [
        { reason: "a", api: "a.com" },
        { reason: "b", api: "b.com" },
      ];

      const b2 = backend.of(e21, e22);
      b2.environmentVariables = { bar: "foo" };

      const b3 = backend.of(e3);
      b3.requiredAPIs = [{ reason: "a", api: "a.com" }];

      const got = backend.merge(b3, b2, b1);
      expect(backend.allEndpoints(got)).to.have.deep.members([e1, e21, e22, e3]);
      expect(got.environmentVariables).to.deep.equal({ foo: "bar", bar: "foo" });
      expect(got.requiredAPIs).to.have.deep.members([
        { reason: "a", api: "a.com" },
        { reason: "b", api: "b.com" },
      ]);
    });

    describe("isUnchanged", () => {
      const want: backend.Endpoint = {
        ...ENDPOINT,
        httpsTrigger: {},
        hash: "hash",
        runtime: "python314",
      };
      const have: backend.Endpoint = { ...want, state: "ACTIVE", runtime: "python313" };

      it("is true for an ACTIVE endpoint with a matching hash", () => {
        expect(backend.isUnchanged(want, have, /* compareRuntime= */ false)).to.be.true;
      });

      it("is false if the hashes differ or are missing", () => {
        expect(backend.isUnchanged(want, { ...have, hash: "other" }, false)).to.be.false;
        expect(
          backend.isUnchanged({ ...want, hash: undefined }, { ...have, hash: undefined }, false),
        ).to.be.false;
      });

      it("is false if the deployed endpoint is not ACTIVE", () => {
        expect(backend.isUnchanged(want, { ...have, state: "FAILED" }, false)).to.be.false;
      });

      it("compares runtimes only when compareRuntime is set", () => {
        expect(backend.isUnchanged(want, have, /* compareRuntime= */ true)).to.be.false;
        expect(backend.isUnchanged(want, { ...have, runtime: "python314" }, true)).to.be.true;
      });
    });
  });

  describe("existing backend", () => {
    let listAllFunctions: sinon.SinonStub;
    let listAllFunctionsV2: sinon.SinonStub;
    let listServices: sinon.SinonStub;
    let logLabeledWarning: sinon.SinonSpy;
    let isEnabled: sinon.SinonStub;

    beforeEach(() => {
      listAllFunctions = sinon.stub(gcf, "listAllFunctions").rejects("Unexpected call");
      listAllFunctionsV2 = sinon.stub(gcfV2, "listAllFunctions").rejects("Unexpected v2 call");
      listServices = sinon.stub(run, "listServices").rejects("Unexpected run call");
      logLabeledWarning = sinon.spy(utils, "logLabeledWarning");
      isEnabled = sinon.stub(experiments, "isEnabled").returns(false);
    });

    afterEach(() => {
      listAllFunctions.restore();
      listAllFunctionsV2.restore();
      listServices.restore();
      logLabeledWarning.restore();
      isEnabled.restore();
    });

    function newContext(): args.Context {
      return {} as args.Context;
    }

    describe("existingBackend", () => {
      it("should throw error when functions list fails", async () => {
        const context = newContext();
        listAllFunctions.rejects(new FirebaseError("Failed to list functions"));

        await expect(backend.existingBackend(context)).to.be.rejected;
      });

      it("should cache", async () => {
        const context = newContext();
        listAllFunctions.onFirstCall().resolves({
          functions: [
            {
              ...HAVE_CLOUD_FUNCTION,
              httpsTrigger: {},
            },
          ],
          unreachable: ["region"],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        const firstBackend = await backend.existingBackend(context);

        const secondBackend = await backend.existingBackend(context);
        await backend.checkAvailability(context, backend.empty());

        expect(firstBackend).to.deep.equal(secondBackend);
        expect(listAllFunctions).to.be.calledOnce;
        expect(listAllFunctionsV2).to.be.calledOnce;
      });

      it("should translate functions", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [
            {
              ...HAVE_CLOUD_FUNCTION,
              httpsTrigger: {},
            },
          ],
          unreachable: [],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        const have = await backend.existingBackend(newContext());

        expect(have).to.deep.equal(backend.of({ ...ENDPOINT, httpsTrigger: {} }));
      });

      it("should throw an error if v2 list api throws an error", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listAllFunctionsV2.throws(
          new FirebaseError("HTTP Error: 500, Internal Error", { status: 500 }),
        );

        await expect(backend.existingBackend(newContext())).to.be.rejectedWith(
          "HTTP Error: 500, Internal Error",
        );
      });

      it("should read v2 functions when enabled", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [HAVE_CLOUD_FUNCTION_V2],
          unreachable: [],
        });
        const have = await backend.existingBackend(newContext());

        expect(have).to.deep.equal(
          backend.of({
            ...ENDPOINT,
            platform: "gcfv2",
            concurrency: 80,
            cpu: 1,
            httpsTrigger: {},
            runServiceId: HAVE_CLOUD_FUNCTION_V2.serviceConfig?.service,
            source: HAVE_CLOUD_FUNCTION_V2.buildConfig?.source,
            uri: HAVE_CLOUD_FUNCTION_V2.serviceConfig?.uri,
          }),
        );
      });

      it("should deduce features of scheduled functions", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [
            {
              ...HAVE_CLOUD_FUNCTION,
              eventTrigger: {
                eventType: "google.pubsub.topic.publish",
                resource: "projects/project/topics/topic",
              },
              labels: {
                "deployment-scheduled": "true",
              },
            },
          ],
          unreachable: [],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        const have = await backend.existingBackend(newContext());
        const want = backend.of({
          ...ENDPOINT,
          scheduleTrigger: {},
          labels: {
            "deployment-scheduled": "true",
          },
        });

        expect(have).to.deep.equal(want);
      });

      it("should read v2 functions from Cloud Run when experiment is enabled", async () => {
        isEnabled.withArgs("functionsrunapionly").returns(true);
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listServices.onFirstCall().resolves([RUN_SERVICE]);

        const have = await backend.existingBackend(newContext());

        const wantEndpoint = {
          ...ENDPOINT,
          platform: "gcfv2" as const,
          concurrency: 80,
          cpu: 1,
          httpsTrigger: {},
          availableMemoryMb: 256 as const,
          environmentVariables: {
            FUNCTION_TARGET: "function",
          },
          labels: {
            "deployment-tool": "cli-firebase",
            "goog-managed-by": "cloudfunctions",
            "goog-cloudfunctions-runtime": "nodejs16",
            "firebase-functions-codebase": "default",
          },
          secretEnvironmentVariables: [],
          ingressSettings: "ALLOW_ALL" as const,
          timeoutSeconds: 60,
          serviceAccount: null,
          runServiceId: "id",
        };
        delete wantEndpoint.state;

        expect(have).to.deep.equal(backend.of(wantEndpoint));
        expect(listAllFunctionsV2).to.not.have.been.called;
      });

      it("should read existing functions from Cloud Run when Dart functions are enabled", async () => {
        isEnabled.withArgs("dartfunctions").returns(true);
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [HAVE_CLOUD_FUNCTION_V2],
          unreachable: [],
        });
        const directRunService: run.Service = {
          ...RUN_SERVICE,
          name: "projects/project/locations/region/services/dart-function",
          labels: {
            ...RUN_SERVICE.labels,
            "goog-managed-by": "firebase-functions",
            "goog-cloudfunctions-runtime": "dart3",
          },
          annotations: {
            "firebase-functions-metadata": JSON.stringify({
              functionId: "dart-function",
            }),
          },
        };
        listServices.onFirstCall().resolves([RUN_SERVICE, directRunService]);

        const context = newContext();
        context.projectId = "project";
        const have = await backend.existingBackend(context);

        expect(listServices).to.have.been.calledOnceWith("project");
        expect(listAllFunctionsV2).to.have.been.calledOnceWith("project");
        expect(backend.allEndpoints(have).map((endpoint) => endpoint.platform)).to.have.members([
          "gcfv2",
          "run",
        ]);
      });

      it("should handle Cloud Run list errors gracefully when experiment is enabled", async () => {
        isEnabled.withArgs("functionsrunapionly").returns(true);
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listServices.rejects(new Error("Random error"));

        const context = newContext();
        await backend.existingBackend(context);

        expect(context.unreachableRegions?.run).to.deep.equal(["unknown"]);
      });

      it("should read missing Cloud Run services when dartfunctions experiment is enabled", async () => {
        isEnabled.withArgs("dartfunctions").returns(true);
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listServices.onFirstCall().resolves([RUN_SERVICE]);

        const have = await backend.existingBackend(newContext());

        const wantEndpoint = {
          ...ENDPOINT,
          platform: "gcfv2" as const,
          concurrency: 80,
          cpu: 1,
          httpsTrigger: {},
          availableMemoryMb: 256 as const,
          environmentVariables: {
            FUNCTION_TARGET: "function",
          },
          labels: {
            "deployment-tool": "cli-firebase",
            "goog-managed-by": "cloudfunctions",
            "goog-cloudfunctions-runtime": "nodejs16",
            "firebase-functions-codebase": "default",
          },
          secretEnvironmentVariables: [],
          ingressSettings: "ALLOW_ALL" as const,
          timeoutSeconds: 60,
          serviceAccount: null,
          runServiceId: "id",
        };
        delete wantEndpoint.state;

        expect(have).to.deep.equal(backend.of(wantEndpoint));
        expect(listAllFunctionsV2).to.have.been.calledOnce;
        expect(listServices).to.have.been.calledOnce;
      });
    });

    describe("checkAvailability", () => {
      it("should throw error when functions list fails", async () => {
        const context = newContext();
        listAllFunctions.rejects(new FirebaseError("Failed to list functions"));

        await expect(backend.checkAvailability(context, backend.empty())).to.be.rejected;
      });

      it("should do nothing when regions are all avalable", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });

        await backend.checkAvailability(newContext(), backend.empty());

        expect(listAllFunctions).to.have.been.called;
        expect(listAllFunctionsV2).to.have.been.called;
        expect(logLabeledWarning).to.not.have.been.called;
      });

      it("should warn if an unused GCFv1 backend is unavailable", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: ["region"],
        });
        listAllFunctionsV2.resolves({
          functions: [],
          unreachable: [],
        });

        await backend.checkAvailability(newContext(), backend.empty());

        expect(listAllFunctions).to.have.been.called;
        expect(listAllFunctionsV2).to.have.been.called;
        expect(logLabeledWarning).to.have.been.called;
      });

      it("should warn if an unused GCFv2 backend is unavailable", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [],
          unreachable: ["region"],
        });

        await backend.checkAvailability(newContext(), backend.empty());

        expect(listAllFunctions).to.have.been.called;
        expect(listAllFunctionsV2).to.have.been.called;
        expect(logLabeledWarning).to.have.been.called;
      });

      it("should throw if a needed GCFv1 region is unavailable", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: ["region"],
        });
        listAllFunctionsV2.resolves({
          functions: [],
          unreachable: [],
        });
        const want = backend.of({ ...ENDPOINT, httpsTrigger: {} });
        await expect(backend.checkAvailability(newContext(), want)).to.eventually.be.rejectedWith(
          FirebaseError,
          /The following Cloud Functions regions are currently unreachable:/,
        );
      });

      it("should throw if a GCFv2 needed region is unavailable", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [],
          unreachable: ["region"],
        });
        const want: backend.Backend = backend.of({
          ...ENDPOINT,
          platform: "gcfv2",
          httpsTrigger: {},
        });

        await expect(backend.checkAvailability(newContext(), want)).to.eventually.be.rejectedWith(
          FirebaseError,
          /The following Cloud Functions V2 regions are currently unreachable:/,
        );
      });

      it("should throw when Cloud Run discovery fails for a Dart deployment", async () => {
        isEnabled.withArgs("dartfunctions").returns(true);
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listServices.rejects(new Error("Cloud Run API unavailable"));
        const want = backend.of({
          ...ENDPOINT,
          platform: "run",
          httpsTrigger: {},
        });

        await expect(backend.checkAvailability(newContext(), want)).to.eventually.be.rejectedWith(
          FirebaseError,
          /Existing Dart functions cannot be reconciled safely/,
        );
      });

      it("Should only warn when deploying GCFv1 and GCFv2 is unavailable.", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [],
          unreachable: ["us-central1"],
        });

        const want = backend.of({ ...ENDPOINT, httpsTrigger: {} });
        await backend.checkAvailability(newContext(), want);

        expect(listAllFunctions).to.have.been.called;
        expect(listAllFunctionsV2).to.have.been.called;
        expect(logLabeledWarning).to.have.been.called;
      });

      it("Should only warn when deploying GCFv2 and GCFv1 is unavailable.", async () => {
        listAllFunctions.onFirstCall().resolves({
          functions: [],
          unreachable: ["us-central1"],
        });
        listAllFunctionsV2.onFirstCall().resolves({
          functions: [],
          unreachable: [],
        });

        const want: backend.Backend = backend.of({ ...ENDPOINT, httpsTrigger: {} });
        await backend.checkAvailability(newContext(), want);

        expect(listAllFunctions).to.have.been.called;
        expect(listAllFunctionsV2).to.have.been.called;
        expect(logLabeledWarning).to.have.been.called;
      });
    });

    describe("assertAllRegionsReachable", () => {
      it("does nothing when every region was reachable", async () => {
        listAllFunctions.resolves({ functions: [], unreachable: [] });
        listAllFunctionsV2.resolves({ functions: [], unreachable: [] });
        const context = newContext();
        await backend.existingBackend(context);

        expect(() => backend.assertAllRegionsReachable(context)).to.not.throw();
      });

      it("throws naming the unreachable regions", async () => {
        listAllFunctions.resolves({ functions: [], unreachable: ["us-central1"] });
        listAllFunctionsV2.resolves({ functions: [], unreachable: ["europe-west1"] });
        const context = newContext();
        await backend.existingBackend(context);

        expect(() => backend.assertAllRegionsReachable(context))
          .to.throw(FirebaseError)
          .with.property("message")
          .that.includes("us-central1")
          .and.includes("europe-west1");
      });
    });
  });

  describe("compareFunctions", () => {
    const fnMembers = {
      project: "project",
      runtime: "nodejs14" as const,
      httpsTrigger: {},
    };

    it("should compare different platforms", () => {
      const left: backend.Endpoint = {
        id: "v1",
        region: "us-central1",
        platform: "gcfv1",
        entryPoint: "v1",
        ...fnMembers,
      };
      const right: backend.Endpoint = {
        id: "v2",
        region: "us-west1",
        platform: "gcfv2",
        entryPoint: "v2",
        ...fnMembers,
      };

      expect(backend.compareFunctions(left, right)).to.eq(1);
      expect(backend.compareFunctions(right, left)).to.eq(-1);
    });

    it("should compare different regions, same platform", () => {
      const left: backend.Endpoint = {
        id: "v1",
        region: "us-west1",
        platform: "gcfv1",
        entryPoint: "v1",
        ...fnMembers,
      };
      const right: backend.Endpoint = {
        id: "newV1",
        region: "us-central1",
        platform: "gcfv1",
        entryPoint: "newV1",
        ...fnMembers,
      };

      expect(backend.compareFunctions(left, right)).to.eq(1);
      expect(backend.compareFunctions(right, left)).to.eq(-1);
    });

    it("should compare different ids, same platform & region", () => {
      const left: backend.Endpoint = {
        id: "v1",
        region: "us-central1",
        platform: "gcfv1",
        entryPoint: "v1",
        ...fnMembers,
      };
      const right: backend.Endpoint = {
        id: "newV1",
        region: "us-central1",
        platform: "gcfv1",
        entryPoint: "newV1",
        ...fnMembers,
      };

      expect(backend.compareFunctions(left, right)).to.eq(1);
      expect(backend.compareFunctions(right, left)).to.eq(-1);
    });

    it("should compare same ids", () => {
      const left: backend.Endpoint = {
        id: "v1",
        region: "us-central1",
        platform: "gcfv1",
        entryPoint: "v1",
        ...fnMembers,
      };
      const right: backend.Endpoint = {
        id: "v1",
        region: "us-central1",
        platform: "gcfv1",
        entryPoint: "v1",
        ...fnMembers,
      };

      expect(backend.compareFunctions(left, right)).to.eq(0);
    });
  });

  describe("comprehension helpers", () => {
    const endpointUS: backend.Endpoint = {
      id: "endpointUS",
      project: "project",
      region: "us-west1",
      platform: "gcfv2",
      runtime: "nodejs16",
      entryPoint: "ep",
      httpsTrigger: {},
    };

    const endpointEU: backend.Endpoint = {
      ...endpointUS,
      id: "endpointEU",
      region: "europe-west1",
    };

    const bkend: backend.Backend = {
      ...backend.empty(),
    };
    bkend.endpoints[endpointUS.region] = { [endpointUS.id]: endpointUS };
    bkend.endpoints[endpointEU.region] = { [endpointEU.id]: endpointEU };
    bkend.requiredAPIs = [{ api: "api.google.com", reason: "required" }];

    it("allEndpoints", () => {
      const have = backend.allEndpoints(bkend).sort(backend.compareFunctions);
      const want = [endpointUS, endpointEU].sort(backend.compareFunctions);
      expect(have).to.deep.equal(want);
    });

    it("matchingBackend", () => {
      const have = backend.matchingBackend(bkend, (fn) => fn.id === "endpointUS");
      const want: backend.Backend = {
        ...backend.empty(),
        endpoints: {
          [endpointUS.region]: {
            [endpointUS.id]: endpointUS,
          },
        },
        requiredAPIs: [{ api: "api.google.com", reason: "required" }],
      };
      expect(have).to.deep.equal(want);
    });

    it("someEndpoint", () => {
      expect(backend.someEndpoint(bkend, (fn) => fn.id === "endpointUS")).to.be.true;
      expect(backend.someEndpoint(bkend, (fn) => fn.id === "missing")).to.be.false;
    });

    it("findEndpoint", () => {
      expect(backend.findEndpoint(bkend, (fn) => fn.id === "endpointUS")).to.be.deep.equal(
        endpointUS,
      );
      expect(backend.findEndpoint(bkend, (fn) => fn.id === "missing")).to.be.undefined;
    });

    it("hasEndpoint", () => {
      const smallBackend = backend.matchingBackend(bkend, (fn) => fn.id === "endpointUS");
      expect(backend.hasEndpoint(smallBackend)(endpointUS)).to.be.true;
      expect(backend.hasEndpoint(smallBackend)(endpointEU)).to.be.false;
    });

    it("missingEndpoint", () => {
      const smallBackend = backend.matchingBackend(bkend, (fn) => fn.id === "endpointUS");
      expect(backend.missingEndpoint(smallBackend)(endpointUS)).to.be.false;
      expect(backend.missingEndpoint(smallBackend)(endpointEU)).to.be.true;
    });
  });
});
