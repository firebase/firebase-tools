import { expect } from "chai";
import nock from "../test/helpers/nock";

import * as cloudfunctionsv2 from "./cloudfunctionsv2";
import * as backend from "../deploy/functions/backend";
import * as events from "../functions/events";
import * as projectConfig from "../functions/projectConfig";
import { BLOCKING_LABEL, CODEBASE_LABEL, HASH_LABEL } from "../functions/constants";
import { functionsV2Origin } from "../api";

describe("cloudfunctionsv2", () => {
  const FUNCTION_NAME: backend.TargetIds = {
    id: "id",
    region: "region",
    project: "project",
  };

  const CLOUD_FUNCTION_V2_SOURCE: cloudfunctionsv2.StorageSource = {
    bucket: "sample",
    object: "source.zip",
    generation: "42",
  };

  // Omit a random trigger to get this fragment to compile.
  const ENDPOINT: Omit<backend.Endpoint, "httpsTrigger"> = {
    platform: "gcfv2",
    ...FUNCTION_NAME,
    entryPoint: "function",
    runtime: "nodejs16",
    region: "region",
    codebase: projectConfig.DEFAULT_CODEBASE,
    runServiceId: "service",
    source: { storageSource: CLOUD_FUNCTION_V2_SOURCE },
    state: "ACTIVE",
  };

  const CLOUD_FUNCTION_V2: cloudfunctionsv2.InputCloudFunction = {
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
      availableMemory: `${backend.DEFAULT_MEMORY}Mi`,
      environmentVariables: {
        FUNCTION_REGION: ENDPOINT.region,
      },
    },
  };

  const RUN_URI = "https://id-nonce-region-project.run.app";
  const GCF_URL = "https://region-project.cloudfunctions.net/id";
  const HAVE_CLOUD_FUNCTION_V2: cloudfunctionsv2.OutputCloudFunction = {
    ...CLOUD_FUNCTION_V2,
    serviceConfig: {
      service: "service",
      uri: RUN_URI,
    },
    url: GCF_URL,
    state: "ACTIVE",
    updateTime: new Date(),
  };

  describe("functionFromEndpoint", () => {
    it("should guard against version mixing", () => {
      expect(() => {
        cloudfunctionsv2.functionFromEndpoint({ ...ENDPOINT, httpsTrigger: {}, platform: "gcfv1" });
      }).to.throw();
    });

    it("should copy a minimal function", () => {
      expect(
        cloudfunctionsv2.functionFromEndpoint({
          ...ENDPOINT,
          platform: "gcfv2",
          httpsTrigger: {},
        }),
      ).to.deep.equal(CLOUD_FUNCTION_V2);

      const eventEndpoint: backend.Endpoint = {
        ...ENDPOINT,
        platform: "gcfv2",
        eventTrigger: {
          eventType: "google.cloud.audit.log.v1.written",
          eventFilters: {
            resource: "projects/p/regions/r/instances/i",
            serviceName: "compute.googleapis.com",
          },
          retry: true,
          channel: "projects/myproject/locations/us-wildwest11/channels/mychannel",
        },
      };
      const eventGcfFunction: cloudfunctionsv2.InputCloudFunction = {
        ...CLOUD_FUNCTION_V2,
        eventTrigger: {
          eventType: "google.cloud.audit.log.v1.written",
          eventFilters: [
            {
              attribute: "resource",
              value: "projects/p/regions/r/instances/i",
            },
            {
              attribute: "serviceName",
              value: "compute.googleapis.com",
            },
          ],
          retryPolicy: "RETRY_POLICY_RETRY",
          channel: "projects/myproject/locations/us-wildwest11/channels/mychannel",
        },
        serviceConfig: {
          ...CLOUD_FUNCTION_V2.serviceConfig,
          environmentVariables: {
            FUNCTION_REGION: ENDPOINT.region,
            FUNCTION_SIGNATURE_TYPE: "cloudevent",
          },
        },
      };
      expect(cloudfunctionsv2.functionFromEndpoint(eventEndpoint)).to.deep.equal(eventGcfFunction);

      expect(
        cloudfunctionsv2.functionFromEndpoint({
          ...ENDPOINT,
          platform: "gcfv2",
          eventTrigger: {
            eventType: "google.firebase.database.ref.v1.written",
            eventFilters: {
              instance: "my-db-1",
            },
            eventFilterPathPatterns: {
              path: "foo/{bar}",
            },
            retry: false,
          },
        }),
      ).to.deep.equal({
        ...CLOUD_FUNCTION_V2,
        eventTrigger: {
          eventType: "google.firebase.database.ref.v1.written",
          eventFilters: [
            {
              attribute: "instance",
              value: "my-db-1",
            },
            {
              attribute: "path",
              value: "foo/{bar}",
              operator: "match-path-pattern",
            },
          ],
          retryPolicy: "RETRY_POLICY_DO_NOT_RETRY",
        },
        serviceConfig: {
          ...CLOUD_FUNCTION_V2.serviceConfig,
          environmentVariables: {
            FUNCTION_REGION: ENDPOINT.region,
            FUNCTION_SIGNATURE_TYPE: "cloudevent",
          },
        },
      });

      expect(
        cloudfunctionsv2.functionFromEndpoint({
          ...ENDPOINT,
          platform: "gcfv2",
          taskQueueTrigger: {},
        }),
      ).to.deep.equal({
        ...CLOUD_FUNCTION_V2,
        labels: {
          ...CLOUD_FUNCTION_V2.labels,
          "deployment-taskqueue": "true",
        },
      });

      expect(
        cloudfunctionsv2.functionFromEndpoint({
          ...ENDPOINT,
          platform: "gcfv2",
          blockingTrigger: {
            eventType: events.v1.BEFORE_CREATE_EVENT,
          },
        }),
      ).to.deep.equal({
        ...CLOUD_FUNCTION_V2,
        labels: {
          ...CLOUD_FUNCTION_V2.labels,
          [BLOCKING_LABEL]: "before-create",
        },
      });

      expect(
        cloudfunctionsv2.functionFromEndpoint({
          ...ENDPOINT,
          platform: "gcfv2",
          blockingTrigger: {
            eventType: events.v1.BEFORE_SIGN_IN_EVENT,
          },
        }),
      ).to.deep.equal({
        ...CLOUD_FUNCTION_V2,
        labels: {
          ...CLOUD_FUNCTION_V2.labels,
          [BLOCKING_LABEL]: "before-sign-in",
        },
      });

      expect(
        cloudfunctionsv2.functionFromEndpoint({
          ...ENDPOINT,
          platform: "gcfv2",
          callableTrigger: {
            genkitAction: "flows/flow",
          },
        }),
      ).to.deep.equal({
        ...CLOUD_FUNCTION_V2,
        labels: {
          ...CLOUD_FUNCTION_V2.labels,
          "deployment-callable": "true",
          "genkit-action": "true",
        },
      });
    });

    it("should copy trival fields", () => {
      const fullEndpoint: backend.Endpoint = {
        ...ENDPOINT,
        httpsTrigger: {},
        platform: "gcfv2",
        vpc: {
          connector: "connector",
          egressSettings: "ALL_TRAFFIC",
        },
        ingressSettings: "ALLOW_ALL",
        serviceAccount: "inlined@google.com",
        labels: {
          foo: "bar",
        },
        environmentVariables: {
          FOO: "bar",
        },
        secretEnvironmentVariables: [
          {
            secret: "MY_SECRET",
            key: "MY_SECRET",
            projectId: "project",
          },
        ],
      };

      const fullGcfFunction: cloudfunctionsv2.InputCloudFunction = {
        ...CLOUD_FUNCTION_V2,
        labels: {
          ...CLOUD_FUNCTION_V2.labels,
          foo: "bar",
        },
        serviceConfig: {
          ...CLOUD_FUNCTION_V2.serviceConfig,
          environmentVariables: {
            FOO: "bar",
            FUNCTION_REGION: ENDPOINT.region,
          },
          secretEnvironmentVariables: [
            {
              secret: "MY_SECRET",
              key: "MY_SECRET",
              projectId: "project",
            },
          ],
          vpcConnector: "connector",
          vpcConnectorEgressSettings: "ALL_TRAFFIC",
          ingressSettings: "ALLOW_ALL",
          serviceAccountEmail: "inlined@google.com",
        },
      };

      expect(cloudfunctionsv2.functionFromEndpoint(fullEndpoint)).to.deep.equal(fullGcfFunction);
    });

    it("should translate networkInterfaces", () => {
      const endpointWithNi: backend.Endpoint = {
        ...ENDPOINT,
        httpsTrigger: {},
        platform: "gcfv2",
        vpc: {
          networkInterfaces: [{ network: "my-net" }],
          egressSettings: "ALL_TRAFFIC",
        },
      };

      const gcfFunctionWithNi: cloudfunctionsv2.InputCloudFunction = {
        ...CLOUD_FUNCTION_V2,
        serviceConfig: {
          ...CLOUD_FUNCTION_V2.serviceConfig,
          directVpcNetworkInterface: [{ network: "my-net" }],
          directVpcEgress: "VPC_EGRESS_ALL_TRAFFIC",
        },
      };

      expect(cloudfunctionsv2.functionFromEndpoint(endpointWithNi)).to.deep.equal(
        gcfFunctionWithNi,
      );

      const reverted = cloudfunctionsv2.endpointFromFunction({
        ...HAVE_CLOUD_FUNCTION_V2,
        serviceConfig: {
          ...HAVE_CLOUD_FUNCTION_V2.serviceConfig,
          directVpcNetworkInterface: [{ network: "my-net" }],
          directVpcEgress: "VPC_EGRESS_ALL_TRAFFIC",
          uri: RUN_URI,
          service: "service",
        },
      });
      expect(reverted.vpc).to.deep.equal(endpointWithNi.vpc);
    });

    it("should throw on unexpected VPC egress setting", () => {
      expect(() => {
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          serviceConfig: {
            ...HAVE_CLOUD_FUNCTION_V2.serviceConfig,
            directVpcNetworkInterface: [{ network: "my-net" }],
            directVpcEgress: "ALL_TRAFFIC" as any,
            uri: RUN_URI,
            service: "service",
          },
        } as cloudfunctionsv2.OutputCloudFunction);
      }).to.throw("Unexpected VPC egress setting: ALL_TRAFFIC");
    });

    it("should ignore VPC_EGRESS_UNSPECIFIED", () => {
      const gcf = {
        ...HAVE_CLOUD_FUNCTION_V2,
        serviceConfig: {
          ...HAVE_CLOUD_FUNCTION_V2.serviceConfig,
          directVpcNetworkInterface: [{ network: "my-net" }],
          directVpcEgress: "VPC_EGRESS_UNSPECIFIED" as any,
          uri: RUN_URI,
          service: "service",
        },
      } as cloudfunctionsv2.OutputCloudFunction;
      const endpoint = cloudfunctionsv2.endpointFromFunction(gcf);
      expect(endpoint.vpc).to.deep.equal({
        networkInterfaces: [{ network: "my-net" }],
      });
      expect(endpoint.vpc?.egressSettings).to.be.undefined;
    });

    it("should calculate non-trivial fields", () => {
      const complexEndpoint: backend.Endpoint = {
        ...ENDPOINT,
        platform: "gcfv2",
        eventTrigger: {
          eventType: events.v2.PUBSUB_PUBLISH_EVENT,
          eventFilters: {
            topic: "projects/p/topics/t",
            serviceName: "pubsub.googleapis.com",
          },
          retry: false,
        },
        maxInstances: 42,
        minInstances: 1,
        timeoutSeconds: 15,
        availableMemoryMb: 128,
      };

      const complexGcfFunction: cloudfunctionsv2.InputCloudFunction = {
        ...CLOUD_FUNCTION_V2,
        eventTrigger: {
          eventType: events.v2.PUBSUB_PUBLISH_EVENT,
          pubsubTopic: "projects/p/topics/t",
          eventFilters: [
            {
              attribute: "serviceName",
              value: "pubsub.googleapis.com",
            },
          ],
          retryPolicy: "RETRY_POLICY_DO_NOT_RETRY",
        },
        serviceConfig: {
          ...CLOUD_FUNCTION_V2.serviceConfig,
          maxInstanceCount: 42,
          minInstanceCount: 1,
          timeoutSeconds: 15,
          availableMemory: "128Mi",
          environmentVariables: {
            FUNCTION_REGION: ENDPOINT.region,
            FUNCTION_SIGNATURE_TYPE: "cloudevent",
          },
        },
      };

      expect(cloudfunctionsv2.functionFromEndpoint(complexEndpoint)).to.deep.equal(
        complexGcfFunction,
      );
    });

    it("should propagate serviceAccount to eventarc", () => {
      const saEndpoint: backend.Endpoint = {
        ...ENDPOINT,
        platform: "gcfv2",
        eventTrigger: {
          eventType: events.v2.DATABASE_EVENTS[0],
          eventFilters: {
            ref: "ref",
          },
          retry: false,
        },
        serviceAccount: "sa@google.com",
      };

      const saGcfFunction: cloudfunctionsv2.InputCloudFunction = {
        ...CLOUD_FUNCTION_V2,
        eventTrigger: {
          eventType: events.v2.DATABASE_EVENTS[0],
          eventFilters: [
            {
              attribute: "ref",
              value: "ref",
            },
          ],
          retryPolicy: "RETRY_POLICY_DO_NOT_RETRY",
          serviceAccountEmail: "sa@google.com",
        },
        serviceConfig: {
          ...CLOUD_FUNCTION_V2.serviceConfig,
          environmentVariables: {
            FUNCTION_REGION: ENDPOINT.region,
            FUNCTION_SIGNATURE_TYPE: "cloudevent",
          },
          serviceAccountEmail: "sa@google.com",
        },
      };

      expect(cloudfunctionsv2.functionFromEndpoint(saEndpoint)).to.deep.equal(saGcfFunction);
    });

    it("should correctly convert CPU and concurrency values", () => {
      const endpoint: backend.Endpoint = {
        ...ENDPOINT,
        platform: "gcfv2",
        httpsTrigger: {},
        concurrency: 40,
        cpu: 2,
      };
      const gcfFunction: cloudfunctionsv2.InputCloudFunction = {
        ...CLOUD_FUNCTION_V2,
        serviceConfig: {
          ...CLOUD_FUNCTION_V2.serviceConfig,
          maxInstanceRequestConcurrency: 40,
          availableCpu: "2",
        },
      };
      expect(cloudfunctionsv2.functionFromEndpoint(endpoint)).to.deep.equal(gcfFunction);
    });

    it("should export codebase as label", () => {
      expect(
        cloudfunctionsv2.functionFromEndpoint({
          ...ENDPOINT,
          codebase: "my-codebase",
          httpsTrigger: {},
        }),
      ).to.deep.equal({
        ...CLOUD_FUNCTION_V2,
        labels: { ...CLOUD_FUNCTION_V2.labels, [CODEBASE_LABEL]: "my-codebase" },
      });
    });

    it("should export hash as label", () => {
      expect(
        cloudfunctionsv2.functionFromEndpoint({ ...ENDPOINT, hash: "my-hash", httpsTrigger: {} }),
      ).to.deep.equal({
        ...CLOUD_FUNCTION_V2,
        labels: { ...CLOUD_FUNCTION_V2.labels, [HASH_LABEL]: "my-hash" },
      });
    });

    it("should expand shorthand service account to full email", () => {
      expect(
        cloudfunctionsv2.functionFromEndpoint({
          ...ENDPOINT,
          serviceAccount: "sa@",
          httpsTrigger: {},
        }),
      ).to.deep.equal({
        ...CLOUD_FUNCTION_V2,
        serviceConfig: {
          ...CLOUD_FUNCTION_V2.serviceConfig,
          serviceAccountEmail: `sa@${ENDPOINT.project}.iam.gserviceaccount.com`,
        },
      });
    });

    it("should handle null service account", () => {
      expect(
        cloudfunctionsv2.functionFromEndpoint({
          ...ENDPOINT,
          serviceAccount: null,
          httpsTrigger: {},
        }),
      ).to.deep.equal({
        ...CLOUD_FUNCTION_V2,
        serviceConfig: {
          ...CLOUD_FUNCTION_V2.serviceConfig,
          serviceAccountEmail: null,
        },
      });
    });

    it("should preserve repoSource when storageSource is not set", () => {
      const repoSource: cloudfunctionsv2.RepoSource = {
        projectId: "project",
        repoName: "repo",
        branchName: "main",
        tagName: "",
        commitSha: "",
        dir: "",
        invertRegex: false,
      };
      const fn = cloudfunctionsv2.functionFromEndpoint({
        ...ENDPOINT,
        source: { repoSource },
        httpsTrigger: {},
      });
      expect(fn.buildConfig.source).to.deep.equal({ repoSource });
    });

    it("should omit buildConfig.source when endpoint.source is absent or undefined", () => {
      const endpointWithoutSource: backend.Endpoint = { ...ENDPOINT, httpsTrigger: {} };
      delete endpointWithoutSource.source;
      const fnWithoutKey = cloudfunctionsv2.functionFromEndpoint(endpointWithoutSource);
      expect(fnWithoutKey.buildConfig).to.not.have.property("source");

      const fnWithUndefined = cloudfunctionsv2.functionFromEndpoint({
        ...ENDPOINT,
        source: undefined,
        httpsTrigger: {},
      });
      expect(fnWithUndefined.buildConfig).to.not.have.property("source");
    });
  });

  describe("endpointFromFunction", () => {
    it("should copy a minimal version", () => {
      expect(cloudfunctionsv2.endpointFromFunction(HAVE_CLOUD_FUNCTION_V2)).to.deep.equal({
        ...ENDPOINT,
        httpsTrigger: {},
        platform: "gcfv2",
        uri: GCF_URL,
      });
    });

    it("should copy run service IDs", () => {
      const fn: cloudfunctionsv2.OutputCloudFunction = {
        ...HAVE_CLOUD_FUNCTION_V2,
        serviceConfig: {
          ...HAVE_CLOUD_FUNCTION_V2.serviceConfig,
          service: "projects/p/locations/l/services/service-id",
          uri: RUN_URI,
        },
      };
      expect(cloudfunctionsv2.endpointFromFunction(fn)).to.deep.equal({
        ...ENDPOINT,
        httpsTrigger: {},
        platform: "gcfv2",
        uri: GCF_URL,
        runServiceId: "service-id",
      });
    });

    it("should translate event triggers", () => {
      let want: backend.Endpoint = {
        ...ENDPOINT,
        platform: "gcfv2",
        uri: GCF_URL,
        eventTrigger: {
          eventType: events.v2.PUBSUB_PUBLISH_EVENT,
          eventFilters: { topic: "projects/p/topics/t" },
          retry: false,
        },
      };
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          eventTrigger: {
            eventType: events.v2.PUBSUB_PUBLISH_EVENT,
            pubsubTopic: "projects/p/topics/t",
          },
        }),
      ).to.deep.equal(want);

      // And again w/ a normal event trigger
      want = {
        ...want,
        eventTrigger: {
          eventType: "google.cloud.audit.log.v1.written",
          eventFilters: {
            resource: "projects/p/regions/r/instances/i",
            serviceName: "compute.googleapis.com",
          },
          retry: false,
        },
      };
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          eventTrigger: {
            eventType: "google.cloud.audit.log.v1.written",
            eventFilters: [
              {
                attribute: "resource",
                value: "projects/p/regions/r/instances/i",
              },
              {
                attribute: "serviceName",
                value: "compute.googleapis.com",
              },
            ],
          },
        }),
      ).to.deep.equal(want);

      // And again with a pattern match event trigger
      want = {
        ...want,
        eventTrigger: {
          eventType: "google.firebase.database.ref.v1.written",
          eventFilters: {
            instance: "my-db-1",
          },
          eventFilterPathPatterns: {
            path: "foo/{bar}",
          },
          retry: false,
        },
      };
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          eventTrigger: {
            eventType: "google.firebase.database.ref.v1.written",
            eventFilters: [
              {
                attribute: "instance",
                value: "my-db-1",
              },
              {
                attribute: "path",
                value: "foo/{bar}",
                operator: "match-path-pattern",
              },
            ],
          },
        }),
      ).to.deep.equal(want);

      // And again with a pattern match event trigger
      want = {
        ...want,
        eventTrigger: {
          eventType: "google.cloud.firestore.document.v1.written",
          eventFilters: {
            database: "(default)",
            namespace: "(default)",
          },
          eventFilterPathPatterns: {
            document: "users/{userId}",
          },
          retry: false,
        },
      };
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          eventTrigger: {
            eventType: "google.cloud.firestore.document.v1.written",
            eventFilters: [
              {
                attribute: "database",
                value: "(default)",
              },
              {
                attribute: "namespace",
                value: "(default)",
              },
              {
                attribute: "document",
                value: "users/{userId}",
                operator: "match-path-pattern",
              },
            ],
            pubsubTopic: "eventarc-us-central1-abc", // firestore triggers use pubsub as transport
          },
        }),
      ).to.deep.equal(want);
    });

    it("should translate custom event triggers", () => {
      const want: backend.Endpoint = {
        ...ENDPOINT,
        platform: "gcfv2",
        uri: GCF_URL,
        eventTrigger: {
          eventType: "com.custom.event",
          eventFilters: { customattr: "customvalue" },
          channel: "projects/myproject/locations/us-wildwest11/channels/mychannel",
          retry: false,
        },
      };
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          eventTrigger: {
            eventType: "com.custom.event",
            eventFilters: [
              {
                attribute: "customattr",
                value: "customvalue",
              },
            ],
            channel: "projects/myproject/locations/us-wildwest11/channels/mychannel",
          },
        }),
      ).to.deep.equal(want);
    });

    it("should translate task queue functions", () => {
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          labels: { "deployment-taskqueue": "true" },
        }),
      ).to.deep.equal({
        ...ENDPOINT,
        taskQueueTrigger: {},
        platform: "gcfv2",
        uri: GCF_URL,
        labels: { "deployment-taskqueue": "true" },
      });
    });

    it("should translate beforeCreate blocking functions", () => {
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          labels: { "deployment-blocking": "before-create" },
        }),
      ).to.deep.equal({
        ...ENDPOINT,
        blockingTrigger: {
          eventType: events.v1.BEFORE_CREATE_EVENT,
        },
        platform: "gcfv2",
        uri: GCF_URL,
        runServiceUri: RUN_URI,
        labels: { "deployment-blocking": "before-create" },
      });
    });

    it("should translate beforeSignIn blocking functions", () => {
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          labels: { "deployment-blocking": "before-sign-in" },
        }),
      ).to.deep.equal({
        ...ENDPOINT,
        blockingTrigger: {
          eventType: events.v1.BEFORE_SIGN_IN_EVENT,
        },
        platform: "gcfv2",
        uri: GCF_URL,
        runServiceUri: RUN_URI,
        labels: { "deployment-blocking": "before-sign-in" },
      });
    });

    it("should keep the run.app URL of a blocking function", () => {
      const ep = cloudfunctionsv2.endpointFromFunction({
        ...HAVE_CLOUD_FUNCTION_V2,
        labels: { "deployment-blocking": "before-send-sms" },
      });

      expect(ep.uri).to.equal(GCF_URL);
      expect(ep.runServiceUri).to.equal(RUN_URI);
    });

    it("should copy optional fields", () => {
      const extraFields: backend.ServiceConfiguration = {
        ingressSettings: "ALLOW_ALL",
        timeoutSeconds: 15,
        environmentVariables: {
          FOO: "bar",
        },
      };
      const vpc = {
        connector: "connector",
        egressSettings: "ALL_TRAFFIC" as const,
      };
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          serviceConfig: {
            ...HAVE_CLOUD_FUNCTION_V2.serviceConfig,
            ...extraFields,
            serviceAccountEmail: "inlined@google.com",
            vpcConnector: vpc.connector,
            vpcConnectorEgressSettings: vpc.egressSettings,
            availableMemory: "128Mi",
            uri: RUN_URI,
            service: "service",
          },
          labels: {
            foo: "bar",
          },
        }),
      ).to.deep.equal({
        ...ENDPOINT,
        platform: "gcfv2",
        httpsTrigger: {},
        uri: GCF_URL,
        ...extraFields,
        serviceAccount: "inlined@google.com",
        vpc,
        availableMemoryMb: 128,
        labels: {
          foo: "bar",
        },
      });
    });

    it("should transform fields", () => {
      const extraFields: backend.ServiceConfiguration = {
        minInstances: 1,
        maxInstances: 42,
      };

      const extraGcfFields: Partial<cloudfunctionsv2.ServiceConfig> = {
        minInstanceCount: 1,
        maxInstanceCount: 42,
      };

      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          serviceConfig: {
            ...HAVE_CLOUD_FUNCTION_V2.serviceConfig,
            ...extraGcfFields,
            uri: RUN_URI,
            service: "service",
          },
        }),
      ).to.deep.equal({
        ...ENDPOINT,
        platform: "gcfv2",
        uri: GCF_URL,
        httpsTrigger: {},
        ...extraFields,
      });
    });

    it("should derive codebase from labels", () => {
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          labels: {
            ...CLOUD_FUNCTION_V2.labels,
            [CODEBASE_LABEL]: "my-codebase",
          },
        }),
      ).to.deep.equal({
        ...ENDPOINT,
        platform: "gcfv2",
        uri: GCF_URL,
        httpsTrigger: {},
        labels: {
          ...ENDPOINT.labels,
          [CODEBASE_LABEL]: "my-codebase",
        },
        codebase: "my-codebase",
      });
    });

    it("should derive hash from labels", () => {
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          labels: {
            ...CLOUD_FUNCTION_V2.labels,
            [CODEBASE_LABEL]: "my-codebase",
            [HASH_LABEL]: "my-hash",
          },
        }),
      ).to.deep.equal({
        ...ENDPOINT,
        platform: "gcfv2",
        uri: GCF_URL,
        httpsTrigger: {},
        labels: {
          ...ENDPOINT.labels,
          [CODEBASE_LABEL]: "my-codebase",
          [HASH_LABEL]: "my-hash",
        },
        codebase: "my-codebase",
        hash: "my-hash",
      });
    });

    it("should convert function without serviceConfig", () => {
      const expectedEndpoint = {
        ...ENDPOINT,
        platform: "gcfv2",
        httpsTrigger: {},
        uri: GCF_URL,
      };
      delete expectedEndpoint.runServiceId;
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          serviceConfig: undefined,
        }),
      ).to.deep.equal(expectedEndpoint);
    });

    it("should convert function without buildConfig", () => {
      const expectedEndpoint = {
        ...ENDPOINT,
        platform: "gcfv2",
        httpsTrigger: {},
        uri: GCF_URL,
        entryPoint: "",
        runtime: undefined,
        source: undefined,
      };
      expect(
        cloudfunctionsv2.endpointFromFunction({
          ...HAVE_CLOUD_FUNCTION_V2,
          buildConfig: undefined,
        }),
      ).to.deep.equal(expectedEndpoint);
    });

    it("should resolve missing storageSource generation from sourceProvenance", () => {
      const endpoint = cloudfunctionsv2.endpointFromFunction({
        ...HAVE_CLOUD_FUNCTION_V2,
        buildConfig: {
          ...CLOUD_FUNCTION_V2.buildConfig,
          source: {
            storageSource: {
              bucket: "sample",
              object: "source.zip",
            },
          },
          sourceProvenance: {
            resolvedStorageSource: {
              bucket: "sample",
              object: "source.zip",
              generation: "1730285369954566",
            },
          },
        },
      });
      expect(endpoint.source).to.deep.equal({
        storageSource: {
          bucket: "sample",
          object: "source.zip",
          generation: "1730285369954566",
        },
      });
    });

    it("should resolve generation '0' from sourceProvenance", () => {
      const endpoint = cloudfunctionsv2.endpointFromFunction({
        ...HAVE_CLOUD_FUNCTION_V2,
        buildConfig: {
          ...CLOUD_FUNCTION_V2.buildConfig,
          source: {
            storageSource: {
              bucket: "sample",
              object: "source.zip",
              generation: "0",
            },
          },
          sourceProvenance: {
            resolvedStorageSource: {
              bucket: "sample",
              object: "source.zip",
              generation: "999",
            },
          },
        },
      });
      expect(endpoint.source?.storageSource?.generation).to.equal("999");
    });

    it("should keep explicit storageSource generation over sourceProvenance", () => {
      const endpoint = cloudfunctionsv2.endpointFromFunction({
        ...HAVE_CLOUD_FUNCTION_V2,
        buildConfig: {
          ...CLOUD_FUNCTION_V2.buildConfig,
          source: {
            storageSource: {
              bucket: "sample",
              object: "source.zip",
              generation: "100",
            },
          },
          sourceProvenance: {
            resolvedStorageSource: {
              bucket: "sample",
              object: "source.zip",
              generation: "200",
            },
          },
        },
      });
      expect(endpoint.source?.storageSource?.generation).to.equal("100");
    });

    it("should not use sourceProvenance generation when bucket differs", () => {
      const endpoint = cloudfunctionsv2.endpointFromFunction({
        ...HAVE_CLOUD_FUNCTION_V2,
        buildConfig: {
          ...CLOUD_FUNCTION_V2.buildConfig,
          source: {
            storageSource: {
              bucket: "sample",
              object: "source.zip",
            },
          },
          sourceProvenance: {
            resolvedStorageSource: {
              bucket: "other-bucket",
              object: "source.zip",
              generation: "999",
            },
          },
        },
      });
      expect(endpoint.source?.storageSource).to.deep.equal({
        bucket: "sample",
        object: "source.zip",
      });
    });

    it("should not use sourceProvenance generation when object differs", () => {
      const endpoint = cloudfunctionsv2.endpointFromFunction({
        ...HAVE_CLOUD_FUNCTION_V2,
        buildConfig: {
          ...CLOUD_FUNCTION_V2.buildConfig,
          source: {
            storageSource: {
              bucket: "sample",
              object: "source.zip",
            },
          },
          sourceProvenance: {
            resolvedStorageSource: {
              bucket: "sample",
              object: "other-source.zip",
              generation: "999",
            },
          },
        },
      });
      expect(endpoint.source?.storageSource).to.deep.equal({
        bucket: "sample",
        object: "source.zip",
      });
    });

    it("should not use sourceProvenance generation when resolved generation is '0'", () => {
      const endpoint = cloudfunctionsv2.endpointFromFunction({
        ...HAVE_CLOUD_FUNCTION_V2,
        buildConfig: {
          ...CLOUD_FUNCTION_V2.buildConfig,
          source: {
            storageSource: {
              bucket: "sample",
              object: "source.zip",
            },
          },
          sourceProvenance: {
            resolvedStorageSource: {
              bucket: "sample",
              object: "source.zip",
              generation: "0",
            },
          },
        },
      });
      expect(endpoint.source?.storageSource).to.deep.equal({
        bucket: "sample",
        object: "source.zip",
      });
    });
  });

  describe("createFunction", () => {
    afterEach(() => {
      nock.cleanAll();
    });

    it("should set default environment variables and send storageSource generation", async () => {
      const testFunction = {
        ...CLOUD_FUNCTION_V2,
        name: "projects/project/locations/region/functions/id",
        serviceConfig: {
          ...CLOUD_FUNCTION_V2.serviceConfig,
          environmentVariables: {},
        },
        buildConfig: {
          ...CLOUD_FUNCTION_V2.buildConfig,
          environmentVariables: {},
        },
      };

      const scope = nock(functionsV2Origin())
        .post(
          "/v2/projects/project/locations/region/functions",
          (body: cloudfunctionsv2.InputCloudFunction) => {
            expect(body.serviceConfig.environmentVariables).to.have.property(
              "LOG_EXECUTION_ID",
              "true",
            );
            expect(body.serviceConfig.environmentVariables).to.have.property(
              "FUNCTION_TARGET",
              "function",
            );
            expect(body.buildConfig.environmentVariables).to.have.property(
              "GOOGLE_NODE_RUN_SCRIPTS",
              "",
            );
            expect(body.buildConfig.source?.storageSource).to.deep.equal({
              bucket: "sample",
              object: "source.zip",
              generation: "42",
            });
            return true;
          },
        )
        .query({ functionId: "id" })
        .reply(200, { name: "operations/123", done: true });

      await cloudfunctionsv2.createFunction(testFunction);
      expect(scope.isDone()).to.be.true;
    });
  });

  describe("updateFunction", () => {
    afterEach(() => {
      nock.cleanAll();
    });

    it("should set default environment variables and include buildConfig.source in updateMask", async () => {
      const scope = nock(functionsV2Origin())
        .patch(
          "/v2/projects/project/locations/region/functions/id",
          (body: cloudfunctionsv2.InputCloudFunction) => {
            expect(body.serviceConfig.environmentVariables).to.have.property(
              "LOG_EXECUTION_ID",
              "true",
            );
            expect(body.serviceConfig.environmentVariables).to.have.property(
              "FUNCTION_TARGET",
              "function",
            );
            expect(body.buildConfig.environmentVariables).to.have.property(
              "GOOGLE_NODE_RUN_SCRIPTS",
              "",
            );
            expect(body.buildConfig.source?.storageSource).to.deep.equal({
              bucket: "sample",
              object: "source.zip",
              generation: "42",
            });
            return true;
          },
        )
        .query((q: Record<string, string>) => {
          const masks = String(q.updateMask).split(",");
          expect(masks).to.include("buildConfig.source");
          expect(masks.some((m) => m.startsWith("buildConfig.source."))).to.be.false;
          return true;
        })
        .reply(200, { name: "operations/123", done: true });

      await cloudfunctionsv2.updateFunction(CLOUD_FUNCTION_V2);
      expect(scope.isDone()).to.be.true;
    });

    it("should replace buildConfig.source atomically even when generation is absent", async () => {
      const fnWithoutGeneration: cloudfunctionsv2.InputCloudFunction = {
        ...CLOUD_FUNCTION_V2,
        buildConfig: {
          ...CLOUD_FUNCTION_V2.buildConfig,
          source: {
            storageSource: {
              bucket: "sample",
              object: "source.zip",
            },
          },
        },
      };

      const scope = nock(functionsV2Origin())
        .patch(
          "/v2/projects/project/locations/region/functions/id",
          (body: cloudfunctionsv2.InputCloudFunction) => {
            expect(body.buildConfig.source?.storageSource).to.deep.equal({
              bucket: "sample",
              object: "source.zip",
            });
            return true;
          },
        )
        .query((q: Record<string, string>) => {
          const masks = String(q.updateMask).split(",");
          expect(masks).to.include("buildConfig.source");
          expect(masks.some((m) => m.startsWith("buildConfig.source."))).to.be.false;
          return true;
        })
        .reply(200, { name: "operations/123", done: true });

      await cloudfunctionsv2.updateFunction(fnWithoutGeneration);
      expect(scope.isDone()).to.be.true;
    });

    it("should omit buildConfig.source from updateMask when source is unset", async () => {
      const fnWithoutSource: cloudfunctionsv2.InputCloudFunction = {
        ...CLOUD_FUNCTION_V2,
        buildConfig: { ...CLOUD_FUNCTION_V2.buildConfig },
      };
      delete fnWithoutSource.buildConfig.source;

      const scope = nock(functionsV2Origin())
        .patch(
          "/v2/projects/project/locations/region/functions/id",
          (body: cloudfunctionsv2.InputCloudFunction) => {
            expect(body.buildConfig).to.not.have.property("source");
            return true;
          },
        )
        .query((q: Record<string, string>) => {
          const masks = String(q.updateMask).split(",");
          expect(masks).to.not.include("buildConfig.source");
          expect(masks.some((m) => m.startsWith("buildConfig.source."))).to.be.false;
          return true;
        })
        .reply(200, { name: "operations/123", done: true });

      await cloudfunctionsv2.updateFunction(fnWithoutSource);
      expect(scope.isDone()).to.be.true;
    });
  });
});
