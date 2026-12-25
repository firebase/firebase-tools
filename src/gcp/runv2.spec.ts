import { expect } from "chai";
import * as sinon from "sinon";

import * as runv2 from "./runv2";
import * as backend from "../deploy/functions/backend";
import { latest } from "../deploy/functions/runtimes/supported";
import { CODEBASE_LABEL } from "../functions/constants";
import { Client } from "../apiv2";
import { FirebaseError } from "../error";
import * as poller from "../operation-poller";
import { logger } from "../logger";

describe("runv2", () => {
  const PROJECT_ID = "project-id";
  const LOCATION = "us-central1";
  const SERVICE_ID = "functionid"; // TODO: use other normalization method if/when implemented.
  const FUNCTION_ID = "functionId"; // Logical function ID
  const IMAGE_URI = "gcr.io/project/image:latest";

  const BASE_ENDPOINT_RUN: Omit<backend.Endpoint, "httpsTrigger"> = {
    platform: "run",
    id: FUNCTION_ID,
    project: PROJECT_ID,
    region: LOCATION,
    entryPoint: FUNCTION_ID,
    runtime: latest("nodejs"),
    availableMemoryMb: 256,
    cpu: 1,
  };

  const BASE_RUN_SERVICE: Omit<runv2.Service, runv2.ServiceOutputFields> = {
    name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${SERVICE_ID}`,
    labels: {
      [runv2.RUNTIME_LABEL]: latest("nodejs"),
      [runv2.CLIENT_NAME_LABEL]: "firebase-functions",
    },
    annotations: {
      [runv2.FIREBASE_FUNCTION_METADTA_ANNOTATION]: `{"functionId":"${FUNCTION_ID}"}`,
    },
    template: {
      annotations: {
        "run.googleapis.com/client-name": "cli-firebase",
      },
      containers: [
        {
          name: "worker",
          image: IMAGE_URI,
          env: [
            {
              name: runv2.FUNCTION_TARGET_ENV,
              value: FUNCTION_ID,
            },
            {
              name: runv2.FUNCTION_SIGNATURE_TYPE_ENV,
              value: "http",
            },
          ],
          resources: {
            limits: {
              cpu: "1",
              memory: "256Mi",
            },
            startupCpuBoost: true,
            cpuIdle: true,
          },
        },
      ],
      maxInstanceRequestConcurrency: backend.DEFAULT_CONCURRENCY,
    },
    client: "cli-firebase",
  };

  describe("serviceFromEndpoint", () => {
    it("should copy a minimal endpoint", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        httpsTrigger: {},
      };

      expect(runv2.serviceFromEndpoint(endpoint, IMAGE_URI)).to.deep.equal(BASE_RUN_SERVICE);
    });

    it("should use the authoritative Run service ID", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        runServiceId: "existing-service-id",
        httpsTrigger: {},
      };

      expect(runv2.serviceFromEndpoint(endpoint, IMAGE_URI).name).to.equal(
        `projects/${PROJECT_ID}/locations/${LOCATION}/services/existing-service-id`,
      );
    });

    it("should preserve blocking trigger metadata for backend reconstruction", () => {
      const blockingTrigger: backend.BlockingTrigger = {
        eventType: "providers/cloud.auth/eventTypes/user.beforeCreate",
        options: { idToken: true },
      };
      const endpoint: backend.Endpoint = { ...BASE_ENDPOINT_RUN, blockingTrigger };

      const service = runv2.serviceFromEndpoint(endpoint, IMAGE_URI);
      const metadata = JSON.parse(service.annotations![runv2.FIREBASE_FUNCTION_METADTA_ANNOTATION]);

      expect(metadata).to.deep.equal({ functionId: FUNCTION_ID, blockingTrigger });
      const reconstructed = runv2.endpointFromService({
        ...service,
        uri: "https://service-abc-ey.a.run.app",
      });
      expect(backend.isBlockingTriggered(reconstructed)).to.be.true;
      expect(backend.isHttpsTriggered(reconstructed)).to.be.false;
      if (!backend.isBlockingTriggered(reconstructed)) {
        throw new Error("Expected a blocking-triggered endpoint");
      }
      expect(reconstructed.blockingTrigger).to.deep.equal(blockingTrigger);
      expect(reconstructed.uri).to.equal("https://service-abc-ey.a.run.app");
    });

    it("should preserve event trigger metadata for backend reconstruction", () => {
      const eventTrigger: backend.EventTrigger = {
        eventType: "google.cloud.firestore.document.v1.written",
        eventFilters: {
          database: "(default)",
          namespace: "(default)",
        },
        eventFilterPathPatterns: {
          document: "users/{userId}",
        },
        retry: false,
        region: "nam5",
      };
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        eventTrigger,
        labels: {
          "deployment-tool": "cli-firebase",
        },
      };

      const service = runv2.serviceFromEndpoint(endpoint, IMAGE_URI);
      const metadata = JSON.parse(service.annotations![runv2.FIREBASE_FUNCTION_METADTA_ANNOTATION]);

      expect(metadata).to.deep.equal({
        functionId: FUNCTION_ID,
        eventTrigger,
      });
      expect(service.labels?.["deployment-tool"]).to.equal("cli-firebase");
      const reconstructed = runv2.endpointFromService(service);
      expect(backend.isEventTriggered(reconstructed)).to.be.true;
      if (!backend.isEventTriggered(reconstructed)) {
        throw new Error("Expected an event-triggered endpoint");
      }
      expect(reconstructed.eventTrigger).to.deep.equal(eventTrigger);
      expect(reconstructed.runServiceId).to.equal(SERVICE_ID);
    });

    it("should handle different codebase", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        codebase: "my-codebase",
        httpsTrigger: {},
      };
      const expectedServiceInput: Omit<runv2.Service, runv2.ServiceOutputFields> = {
        ...BASE_RUN_SERVICE,
        name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${FUNCTION_ID.toLowerCase()}`,
        labels: {
          ...BASE_RUN_SERVICE.labels,
          [CODEBASE_LABEL]: "my-codebase",
        },
      };
      expect(runv2.serviceFromEndpoint(endpoint, IMAGE_URI)).to.deep.equal(expectedServiceInput);
    });

    it("should copy environment variables", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        httpsTrigger: {},
        environmentVariables: { FOO: "bar" },
      };
      const expectedServiceInput = JSON.parse(
        JSON.stringify({
          ...BASE_RUN_SERVICE,
          name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${FUNCTION_ID.toLowerCase()}`,
        }),
      );
      expectedServiceInput.template.containers[0].env.unshift({ name: "FOO", value: "bar" });

      expect(runv2.serviceFromEndpoint(endpoint, IMAGE_URI)).to.deep.equal(expectedServiceInput);
    });

    it("should copy secret environment variables", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        httpsTrigger: {},
        secretEnvironmentVariables: [
          { key: "MY_SECRET", secret: "secret-name", projectId: PROJECT_ID, version: "1" },
        ],
      };
      const expectedServiceInput = JSON.parse(
        JSON.stringify({
          ...BASE_RUN_SERVICE,
          name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${FUNCTION_ID.toLowerCase()}`,
        }),
      );
      expectedServiceInput.template.containers[0].env.unshift({
        name: "MY_SECRET",
        valueSource: { secretKeyRef: { secret: "secret-name", version: "1" } },
      });
      expect(runv2.serviceFromEndpoint(endpoint, IMAGE_URI)).to.deep.equal(expectedServiceInput);
    });

    it("should set min/max instances annotations", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        httpsTrigger: {},
        minInstances: 1,
        maxInstances: 10,
      };
      const expectedServiceInput = JSON.parse(
        JSON.stringify({
          ...BASE_RUN_SERVICE,
          name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${FUNCTION_ID.toLowerCase()}`,
        }),
      );
      expectedServiceInput.scaling = {
        minInstanceCount: 1,
        maxInstanceCount: 10,
      };

      expect(runv2.serviceFromEndpoint(endpoint, IMAGE_URI)).to.deep.equal(expectedServiceInput);
    });

    it("should set concurrency", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        httpsTrigger: {},
        concurrency: 50,
      };
      const expectedServiceInput = JSON.parse(
        JSON.stringify({
          ...BASE_RUN_SERVICE,
          name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${FUNCTION_ID.toLowerCase()}`,
        }),
      );
      expectedServiceInput.template.maxInstanceRequestConcurrency = 50;

      expect(runv2.serviceFromEndpoint(endpoint, IMAGE_URI)).to.deep.equal(expectedServiceInput);
    });

    it("should set memory and CPU", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        httpsTrigger: {},
        availableMemoryMb: 512,
        cpu: 2,
      };
      const expectedServiceInput = JSON.parse(
        JSON.stringify({
          ...BASE_RUN_SERVICE,
          name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${FUNCTION_ID.toLowerCase()}`,
        }),
      );
      expectedServiceInput.template.containers[0].resources.limits.memory = "512Mi";
      expectedServiceInput.template.containers[0].resources.limits.cpu = "2";

      expect(runv2.serviceFromEndpoint(endpoint, IMAGE_URI)).to.deep.equal(expectedServiceInput);
    });

    it("should preserve deployment-tool label for lifecycle reconciliation", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        httpsTrigger: {},
        labels: { "deployment-tool": "cli-firebase--Agent.V1" },
      };
      const result = runv2.serviceFromEndpoint(endpoint, IMAGE_URI);
      expect(result.labels?.["deployment-tool"]).to.equal("cli-firebase--agent-v1");
      expect(result.labels?.[runv2.CLIENT_NAME_LABEL]).to.equal("firebase-functions");
    });

    it("should set service.ingress instead of run.googleapis.com/ingress annotation", () => {
      const cases: Array<{
        ingressSettings: backend.IngressSettings | null | undefined;
        expectedIngress: runv2.IngressTraffic | undefined;
      }> = [
        { ingressSettings: "ALLOW_ALL", expectedIngress: "INGRESS_TRAFFIC_ALL" },
        {
          ingressSettings: "ALLOW_INTERNAL_ONLY",
          expectedIngress: "INGRESS_TRAFFIC_INTERNAL_ONLY",
        },
        {
          ingressSettings: "ALLOW_INTERNAL_AND_GCLB",
          expectedIngress: "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER",
        },
        { ingressSettings: null, expectedIngress: "INGRESS_TRAFFIC_ALL" },
        { ingressSettings: undefined, expectedIngress: undefined },
      ];

      for (const { ingressSettings, expectedIngress } of cases) {
        const endpoint: backend.Endpoint = {
          ...BASE_ENDPOINT_RUN,
          httpsTrigger: {},
          ingressSettings,
        };
        const result = runv2.serviceFromEndpoint(endpoint, IMAGE_URI);
        expect(result.ingress).to.equal(expectedIngress);
        expect(result.annotations?.["run.googleapis.com/ingress"]).to.be.undefined;
      }
    });

    it("should not leave a trailing separator when truncating the deployment-tool label", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        httpsTrigger: {},
        labels: { "deployment-tool": `${"a".repeat(62)}-b` },
      };
      const result = runv2.serviceFromEndpoint(endpoint, IMAGE_URI);
      expect(result.labels?.["deployment-tool"]).to.equal("a".repeat(62));
    });

    it("should expand shorthand service accounts", () => {
      const endpoint: backend.Endpoint = {
        ...BASE_ENDPOINT_RUN,
        httpsTrigger: {},
        serviceAccount: "runner@",
      };

      expect(runv2.serviceFromEndpoint(endpoint, IMAGE_URI).template.serviceAccount).to.equal(
        `runner@${PROJECT_ID}.iam.gserviceaccount.com`,
      );
    });
  });

  describe("endpointFromService", () => {
    it("should recover legacy direct Run CloudEvent services", () => {
      const service = structuredClone(BASE_RUN_SERVICE);
      service.template.containers![0].env = service.template.containers![0].env?.map((variable) =>
        variable.name === runv2.FUNCTION_SIGNATURE_TYPE_ENV
          ? { ...variable, value: "cloudevent" }
          : variable,
      );

      const endpoint = runv2.endpointFromService(service);

      expect(backend.isEventTriggered(endpoint)).to.be.true;
      if (backend.isEventTriggered(endpoint)) {
        expect(endpoint.eventTrigger.eventType).to.equal("unknown");
      }
    });

    it("should copy a minimal service", () => {
      const service: Omit<runv2.Service, runv2.ServiceOutputFields> = {
        ...BASE_RUN_SERVICE,
        name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${SERVICE_ID}`,
        annotations: {
          ...BASE_RUN_SERVICE.annotations,
          [runv2.FUNCTION_ID_ANNOTATION]: FUNCTION_ID, // Using FUNCTION_ID_ANNOTATION as primary source for id
          [runv2.FUNCTION_TARGET_ANNOTATION]: "customEntryPoint",
          [runv2.TRIGGER_TYPE_ANNOTATION]: "HTTP_TRIGGER",
        },
        template: {
          containers: [
            {
              name: "worker",
              image: IMAGE_URI,
              resources: {
                limits: {
                  cpu: "1",
                  memory: "256Mi",
                },
                cpuIdle: true,
                startupCpuBoost: true,
              },
            },
          ],
        },
      };

      const expectedEndpoint: backend.Endpoint = {
        platform: "run",
        id: FUNCTION_ID,
        project: PROJECT_ID,
        region: LOCATION,
        runtime: latest("nodejs"),
        entryPoint: "customEntryPoint",
        availableMemoryMb: 256,
        cpu: 1,
        httpsTrigger: {},
        labels: {
          "deployment-tool": "cli-firebase",
          [runv2.RUNTIME_LABEL]: latest("nodejs"),
          [runv2.CLIENT_NAME_LABEL]: "firebase-functions",
        },
        environmentVariables: {},
        secretEnvironmentVariables: [],
        ingressSettings: "ALLOW_ALL",
        serviceAccount: null,
        timeoutSeconds: 60,
        runServiceId: SERVICE_ID,
      };

      expect(runv2.endpointFromService(service)).to.deep.equal(expectedEndpoint);
    });

    for (const clientName of ["cloudfunctions", "cloud-functions"]) {
      it(`should detect a service that's GCF managed with ${clientName}`, () => {
        const service: Omit<runv2.Service, runv2.ServiceOutputFields> = {
          ...BASE_RUN_SERVICE,
          name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${SERVICE_ID}`,
          labels: {
            [runv2.RUNTIME_LABEL]: latest("nodejs"),
            [runv2.CLIENT_NAME_LABEL]: clientName,
          },
          annotations: {
            ...BASE_RUN_SERVICE.annotations,
            [runv2.FUNCTION_ID_ANNOTATION]: FUNCTION_ID, // Using FUNCTION_ID_ANNOTATION as primary source for id
            [runv2.FUNCTION_TARGET_ANNOTATION]: "customEntryPoint",
            [runv2.TRIGGER_TYPE_ANNOTATION]: "HTTP_TRIGGER",
          },
          template: {
            containers: [
              {
                name: "worker",
                image: IMAGE_URI,
                resources: {
                  limits: {
                    cpu: "1",
                    memory: "256Mi",
                  },
                },
              },
            ],
          },
        };

        const expectedEndpoint: backend.Endpoint = {
          platform: "gcfv2",
          id: FUNCTION_ID,
          project: PROJECT_ID,
          region: LOCATION,
          runtime: latest("nodejs"),
          entryPoint: "customEntryPoint",
          runServiceId: SERVICE_ID,
          availableMemoryMb: 256,
          cpu: 1,
          httpsTrigger: {},
          labels: {
            "deployment-tool": "cli-firebase",
            [runv2.RUNTIME_LABEL]: latest("nodejs"),
            [runv2.CLIENT_NAME_LABEL]: clientName,
          },
          environmentVariables: {},
          secretEnvironmentVariables: [],
          ingressSettings: "ALLOW_ALL",
          serviceAccount: null,
          timeoutSeconds: 60,
        };

        expect(runv2.endpointFromService(service)).to.deep.equal(expectedEndpoint);
      });
    }

    it("should derive id from FIREBASE_FUNCTIONS_METADATA if present", () => {
      const service: Omit<runv2.Service, runv2.ServiceOutputFields> = {
        ...BASE_RUN_SERVICE,
        name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${SERVICE_ID}`,
        labels: {
          [runv2.RUNTIME_LABEL]: latest("nodejs"),
        },
        annotations: {
          [runv2.FIREBASE_FUNCTION_METADTA_ANNOTATION]: `{"functionId":"firebaseMetadataId"}`,
          [runv2.FUNCTION_TARGET_ANNOTATION]: "targetId",
          [runv2.FUNCTION_ID_ANNOTATION]: "annotationId",
        },
        template: {
          containers: [
            {
              name: "worker",
              image: IMAGE_URI,
              resources: { limits: { cpu: "1", memory: "256Mi" } },
            },
          ],
        },
      };
      const result = runv2.endpointFromService(service);
      expect(result.id).to.equal("firebaseMetadataId");
      expect(result.entryPoint).to.equal("targetId");
    });

    it("should derive id from FUNCTION_TARGET_ANNOTATION if FUNCTION_ID_ANNOTATION is missing", () => {
      const service: Omit<runv2.Service, runv2.ServiceOutputFields> = {
        ...BASE_RUN_SERVICE,
        name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${SERVICE_ID}`,
        labels: {
          [runv2.RUNTIME_LABEL]: latest("nodejs"),
        },
        annotations: {
          ...BASE_RUN_SERVICE.annotations,
          [runv2.FUNCTION_TARGET_ANNOTATION]: FUNCTION_ID, // This will be used for id and entryPoint
        },
        template: {
          containers: [
            {
              name: "worker",
              image: IMAGE_URI,
              resources: { limits: { cpu: "1", memory: "256Mi" } },
            },
          ],
        },
      };
      const result = runv2.endpointFromService(service);
      expect(result.id).to.equal(FUNCTION_ID);
      expect(result.entryPoint).to.equal(FUNCTION_ID);
    });

    it("should derive id from service name part if FUNCTION_ID_ANNOTATION and FUNCTION_TARGET_ANNOTATION are missing", () => {
      const service: Omit<runv2.Service, runv2.ServiceOutputFields> = {
        ...BASE_RUN_SERVICE,
        name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${SERVICE_ID}`,
        labels: {
          [runv2.RUNTIME_LABEL]: latest("nodejs"),
        },
        annotations: {
          // No FUNCTION_ID_ANNOTATION or FUNCTION_TARGET_ANNOTATION
        },
        template: {
          containers: [
            {
              name: "worker",
              image: IMAGE_URI,
              resources: { limits: { cpu: "1", memory: "256Mi" } },
            },
          ],
        },
      };
      const result = runv2.endpointFromService(service);
      expect(result.id).to.equal(SERVICE_ID);
      expect(result.entryPoint).to.equal(SERVICE_ID);
    });

    it("should preserve schedule trigger metadata for backend reconstruction", () => {
      const scheduleTrigger: backend.ScheduleTrigger = {
        schedule: "0 3 * * *",
        timeZone: "Europe/Paris",
        retryConfig: { retryCount: 2 },
      };
      const endpoint: backend.Endpoint = { ...BASE_ENDPOINT_RUN, scheduleTrigger };

      const service = runv2.serviceFromEndpoint(endpoint, IMAGE_URI);
      const metadata = JSON.parse(service.annotations![runv2.FIREBASE_FUNCTION_METADTA_ANNOTATION]);

      expect(metadata).to.deep.equal({ functionId: FUNCTION_ID, scheduleTrigger });
      const reconstructed = runv2.endpointFromService(service);
      expect(backend.isScheduleTriggered(reconstructed)).to.be.true;
      expect(backend.isHttpsTriggered(reconstructed)).to.be.false;
      if (!backend.isScheduleTriggered(reconstructed)) {
        throw new Error("Expected a schedule-triggered endpoint");
      }
      expect(reconstructed.scheduleTrigger).to.deep.equal(scheduleTrigger);
    });

    it("should copy env vars and secrets", () => {
      const service: runv2.Service = JSON.parse(JSON.stringify(BASE_RUN_SERVICE));
      service.template.containers![0].env = [
        { name: "FOO", value: "bar" },
        {
          name: "MY_SECRET",
          valueSource: {
            secretKeyRef: {
              secret: `projects/${PROJECT_ID}/secrets/secret-name`,
              version: "1",
            },
          },
        },
      ];

      const result = runv2.endpointFromService(service);
      expect(result.environmentVariables).to.deep.equal({ FOO: "bar" });
      expect(result.secretEnvironmentVariables).to.deep.equal([
        { key: "MY_SECRET", secret: "secret-name", projectId: PROJECT_ID, version: "1" },
      ]);
    });

    it("should copy concurrency, min/max instances", () => {
      const service: runv2.Service = JSON.parse(JSON.stringify(BASE_RUN_SERVICE));
      service.template.maxInstanceRequestConcurrency = 10;
      service.scaling = {
        minInstanceCount: 2,
        maxInstanceCount: 5,
      };

      const result = runv2.endpointFromService(service);
      expect(result.concurrency).to.equal(10);
      expect(result.minInstances).to.equal(2);
      expect(result.maxInstances).to.equal(5);
    });

    it("should handle missing optional fields gracefully", () => {
      const service: runv2.Service = {
        name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${SERVICE_ID}`,
        generation: 1,
        template: {
          containers: [
            {
              name: "worker",
              image: IMAGE_URI,
              resources: { limits: { memory: "128Mi", cpu: "0.5" } }, // Minimal resources
            },
          ],
          // No containerConcurrency, no serviceAccount
        },
        // No labels, no annotations
        createTime: new Date().toISOString(),
        updateTime: new Date().toISOString(),
        creator: "test@example.com",
        lastModifier: "test@example.com",
        etag: "test-etag",
      };

      const expectedEndpoint: backend.Endpoint = {
        platform: "run",
        id: SERVICE_ID, // Derived from service name
        project: PROJECT_ID,
        region: LOCATION,
        runtime: latest("nodejs"), // Default runtime
        entryPoint: SERVICE_ID, // No FUNCTION_TARGET_ANNOTATION
        availableMemoryMb: 128,
        cpu: 0.5,
        httpsTrigger: {},
        labels: {
          "deployment-tool": "cli-firebase",
        },
        environmentVariables: {},
        secretEnvironmentVariables: [],
        ingressSettings: "ALLOW_ALL",
        serviceAccount: null,
        timeoutSeconds: 60,
        runServiceId: SERVICE_ID,
        // concurrency, minInstances, maxInstances will be undefined
      };

      expect(runv2.endpointFromService(service)).to.deep.equal(expectedEndpoint);
    });

    it("should map service.ingress to ingressSettings", () => {
      const cases: Array<{
        ingress: runv2.IngressTraffic | undefined;
        expected: backend.IngressSettings;
      }> = [
        { ingress: "INGRESS_TRAFFIC_ALL", expected: "ALLOW_ALL" },
        { ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY", expected: "ALLOW_INTERNAL_ONLY" },
        {
          ingress: "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER",
          expected: "ALLOW_INTERNAL_AND_GCLB",
        },
        { ingress: undefined, expected: "ALLOW_ALL" },
      ];

      for (const { ingress, expected } of cases) {
        const service: Omit<runv2.Service, runv2.ServiceOutputFields> = {
          ...BASE_RUN_SERVICE,
          name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${SERVICE_ID}`,
          ingress,
        };
        expect(runv2.endpointFromService(service).ingressSettings).to.equal(expected);
      }
    });

    it("should map INGRESS_TRAFFIC_NONE to ALLOW_ALL and log a debug message", () => {
      const debugStub = sinon.stub(logger, "debug");
      try {
        const service: Omit<runv2.Service, runv2.ServiceOutputFields> = {
          ...BASE_RUN_SERVICE,
          name: `projects/${PROJECT_ID}/locations/${LOCATION}/services/${SERVICE_ID}`,
          ingress: "INGRESS_TRAFFIC_NONE",
        };
        expect(runv2.endpointFromService(service).ingressSettings).to.equal("ALLOW_ALL");
        expect(debugStub).to.have.been.calledWith(
          "Converting a service with INGRESS_TRAFFIC_NONE to ALLOW_ALL",
        );
      } finally {
        debugStub.restore();
      }
    });
  });

  describe("listServices", () => {
    let sandbox: sinon.SinonSandbox;
    let getStub: sinon.SinonStub;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      getStub = sandbox.stub(Client.prototype, "get");
    });

    afterEach(() => {
      sandbox.restore();
    });

    it("should return a list of services", async () => {
      const mockServices = [
        {
          name: "service1",
          labels: { "goog-managed-by": "cloudfunctions" },
        },
        {
          name: "service2",
          labels: { "goog-managed-by": "firebase-functions" },
        },
      ];
      getStub.resolves({ status: 200, body: { services: mockServices } });

      const services = await runv2.listServices(PROJECT_ID);

      expect(services).to.deep.equal(mockServices);
      expect(getStub).to.have.been.calledOnceWithExactly(
        `/projects/${PROJECT_ID}/locations/-/services`,
        { queryParams: {} },
      );
    });

    it("should handle pagination", async () => {
      const mockServices1 = [
        {
          name: "service1",
          labels: { "goog-managed-by": "cloudfunctions" },
        },
      ];
      const mockServices2 = [
        {
          name: "service2",
          labels: { "goog-managed-by": "firebase-functions" },
        },
      ];
      getStub
        .onFirstCall()
        .resolves({ status: 200, body: { services: mockServices1, nextPageToken: "nextPage" } });
      getStub.onSecondCall().resolves({ status: 200, body: { services: mockServices2 } });

      const services = await runv2.listServices(PROJECT_ID);

      expect(services).to.deep.equal([...mockServices1, ...mockServices2]);
      expect(getStub).to.have.been.calledTwice;
      expect(getStub.firstCall).to.have.been.calledWithExactly(
        `/projects/${PROJECT_ID}/locations/-/services`,
        { queryParams: {} },
      );
      expect(getStub.secondCall).to.have.been.calledWithExactly(
        `/projects/${PROJECT_ID}/locations/-/services`,
        { queryParams: { pageToken: "nextPage" } },
      );
    });

    it("should throw an error if the API call fails", async () => {
      getStub.resolves({ status: 500, body: "Internal Server Error" });

      try {
        await runv2.listServices(PROJECT_ID);
        expect.fail("Should have thrown an error");
      } catch (err: any) {
        expect(err).to.be.instanceOf(FirebaseError);
        expect(err.message).to.contain("Failed to list services. HTTP Error: 500");
      }
    });

    it("should filter for gcfv2 and firebase-managed services", async () => {
      const mockServices = [
        {
          name: "service1",
          labels: { "goog-managed-by": "cloud-functions" },
        },
        {
          name: "service2",
          labels: { "goog-managed-by": "firebase-functions" },
        },
        {
          name: "service3",
          labels: { "goog-managed-by": "other" },
        },
        {
          name: "service4",
          labels: {},
        },
      ];
      getStub.resolves({ status: 200, body: { services: mockServices } });

      const services = await runv2.listServices(PROJECT_ID);

      expect(services).to.deep.equal([mockServices[0], mockServices[1]]);
      expect(getStub).to.have.been.calledOnceWithExactly(
        `/projects/${PROJECT_ID}/locations/-/services`,
        { queryParams: {} },
      );
    });

    it("should return all services when functionsOnly is false", async () => {
      const mockServices = [
        { name: "service1", labels: { "goog-managed-by": "cloud-functions" } },
        { name: "service2", labels: {} },
      ];
      getStub.resolves({ status: 200, body: { services: mockServices } });

      const services = await runv2.listServices(PROJECT_ID, false);

      expect(services).to.deep.equal(mockServices);
    });
  });

  describe("updateService and createService", () => {
    let sandbox: sinon.SinonSandbox;
    let postStub: sinon.SinonStub;
    let patchStub: sinon.SinonStub;
    let pollStub: sinon.SinonStub;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      postStub = sandbox.stub(Client.prototype, "post");
      patchStub = sandbox.stub(Client.prototype, "patch");
      pollStub = sandbox.stub(poller, "pollOperation");
    });

    afterEach(() => {
      sandbox.restore();
    });

    it("updateService uses explicit updateMask and pollTimeoutMs when provided", async () => {
      patchStub.resolves({ body: { name: "operations/op1" } });
      pollStub.resolves(BASE_RUN_SERVICE);

      await runv2.updateService(BASE_RUN_SERVICE, {
        updateMask: ["template", "traffic"],
        pollTimeoutMs: 60000,
      });

      expect(patchStub).to.have.been.calledOnceWithExactly(
        BASE_RUN_SERVICE.name,
        BASE_RUN_SERVICE,
        { queryParams: { updateMask: "template,traffic" } },
      );
      expect(pollStub).to.have.been.calledWithMatch({
        operationResourceName: "operations/op1",
        masterTimeout: 60000,
      });
    });

    it("createService strips name from body and passes serviceId query param", async () => {
      postStub.resolves({ body: { name: "operations/op2" } });
      pollStub.resolves(BASE_RUN_SERVICE);

      await runv2.createService(PROJECT_ID, LOCATION, SERVICE_ID, BASE_RUN_SERVICE, {
        pollTimeoutMs: 60000,
      });

      const expectedBody: Partial<runv2.Service> = { ...BASE_RUN_SERVICE };
      delete expectedBody.name;
      expect(postStub).to.have.been.calledOnceWithExactly(
        `/projects/${PROJECT_ID}/locations/${LOCATION}/services`,
        expectedBody,
        { queryParams: { serviceId: SERVICE_ID } },
      );
      expect(pollStub).to.have.been.calledWithMatch({
        operationResourceName: "operations/op2",
        masterTimeout: 60000,
      });
    });
  });
});
