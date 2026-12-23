import { expect } from "chai";
import * as sinon from "sinon";
import * as build from "./build";
import * as prepare from "./prepare";
import * as params from "./params";
import * as experiments from "../../experiments";
import * as runtimes from "./runtimes";
import * as backend from "./backend";
import * as ensureApiEnabled from "../../ensureApiEnabled";
import * as firestore from "../../gcp/firestore";
import * as storage from "../../gcp/storage";
import * as database from "../../management/database";
import * as firestoreService from "./services/firestore";
import * as storageService from "./services/storage";
import * as databaseService from "./services/database";
import * as serviceusage from "../../gcp/serviceusage";
import * as prompt from "../../prompt";
import * as iam from "../../gcp/iam";
import * as resourcemanager from "../../gcp/resourceManager";
import * as scheduler from "../../gcp/cloudscheduler";
import { RuntimeDelegate } from "./runtimes";
import { FirebaseError } from "../../error";
import { Options } from "../../options";
import { ValidatedConfig } from "../../functions/projectConfig";
import { BEFORE_CREATE_EVENT, BEFORE_SIGN_IN_EVENT } from "../../functions/events/v1";
import { latest } from "./runtimes/supported";
import * as functionsEnv from "../../functions/env";
import * as ensure from "./ensure";
import * as functionsConfig from "../../functionsConfig";
import * as args from "./args";
import * as projectUtils from "../../projectUtils";
import * as prepareFunctionsUpload from "./prepareFunctionsUpload";
import * as prompts from "./prompts";
import * as checkIam from "./checkIam";
import { DeployOptions } from "..";

describe("partition env helper", () => {
  it("splits a Record into two based on which keys begin with FIREBASE_SECRET_REF", () => {
    const input = {
      foo: "bar",
      FIREBASE_SECRET_REF_baz: "quux",
    } as Record<string, string>;
    const { userEnvs: userEnvs, secretRefs: secretRefs } = prepare.partitionUserEnvs(input);
    expect(userEnvs).to.deep.equal({ foo: "bar" });
    expect(secretRefs).to.deep.equal({ baz: "quux" });
  });
});

describe("getExecutablePaths", () => {
  it("returns the dart bundle executable path for a dart runtime", () => {
    expect(prepare.getExecutablePaths(latest("dart"))).to.deep.equal([
      "build/cli/linux_x64/bundle/bin/server",
    ]);
  });

  it("returns no executable paths for a non-dart runtime", () => {
    expect(prepare.getExecutablePaths(latest("nodejs"))).to.deep.equal([]);
  });

  it("returns no executable paths when the runtime is undefined", () => {
    expect(prepare.getExecutablePaths(undefined)).to.deep.equal([]);
  });
});

describe("stripStaleDartBuildIgnore", () => {
  it("strips a stale 'build' entry from a dart codebase's ignore list", () => {
    const localCfg = { source: "functions", ignore: [".dart_tool", "build"] };
    expect(prepare.stripStaleDartBuildIgnore(latest("dart"), localCfg)).to.deep.equal({
      source: "functions",
      ignore: [".dart_tool"],
    });
  });

  it("strips a stale 'build/' entry from a dart codebase's ignore list", () => {
    const localCfg = { source: "functions", ignore: [".dart_tool", "build/"] };
    expect(prepare.stripStaleDartBuildIgnore(latest("dart"), localCfg)).to.deep.equal({
      source: "functions",
      ignore: [".dart_tool"],
    });
  });

  it("leaves a dart codebase's ignore list untouched when it has no stale 'build' entry", () => {
    const localCfg = { source: "functions", ignore: [".dart_tool"] };
    expect(prepare.stripStaleDartBuildIgnore(latest("dart"), localCfg)).to.deep.equal(localCfg);
  });

  it("leaves a non-dart codebase's ignore list untouched", () => {
    const localCfg = { source: "functions", ignore: ["node_modules", "build"] };
    expect(prepare.stripStaleDartBuildIgnore(latest("nodejs"), localCfg)).to.deep.equal(localCfg);
  });

  it("leaves a codebase with no ignore list untouched", () => {
    const localCfg: { source: string; ignore?: string[] } = { source: "functions" };
    expect(prepare.stripStaleDartBuildIgnore(latest("dart"), localCfg)).to.deep.equal(localCfg);
  });
});

describe("prepare", () => {
  const ENDPOINT_BASE: Omit<backend.Endpoint, "httpsTrigger"> = {
    platform: "gcfv2",
    id: "id",
    region: "region",
    project: "project",
    entryPoint: "entry",
    runtime: latest("nodejs"),
  };

  const ENDPOINT: backend.Endpoint = {
    ...ENDPOINT_BASE,
    httpsTrigger: {},
  };

  describe("loadCodebases", () => {
    let sandbox: sinon.SinonSandbox;
    let runtimeDelegateStub: RuntimeDelegate;
    let discoverBuildStub: sinon.SinonStub;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      discoverBuildStub = sandbox.stub();
      runtimeDelegateStub = {
        language: "nodejs",
        runtime: latest("nodejs"),
        bin: "node",
        validate: sandbox.stub().resolves(),
        build: sandbox.stub().resolves(),
        watch: sandbox.stub().resolves(() => Promise.resolve()),
        discoverBuild: discoverBuildStub,
      };
      discoverBuildStub.resolves(
        build.of({
          test: {
            platform: "gcfv2",
            entryPoint: "test",
            project: "project",
            runtime: latest("nodejs"),
            httpsTrigger: {},
          },
        }),
      );
      sandbox.stub(runtimes, "getRuntimeDelegate").resolves(runtimeDelegateStub);
    });

    afterEach(() => {
      sandbox.restore();
    });

    it("should automatically apply the kit instance ID as the prefix for kit function builds", async () => {
      experiments.setEnabled("kits", true);
      discoverBuildStub.callsFake(() =>
        Promise.resolve(
          build.of({
            test: {
              platform: "gcfv2",
              entryPoint: "test",
              project: "project",
              runtime: latest("nodejs"),
              httpsTrigger: {},
            },
          }),
        ),
      );
      try {
        const config: ValidatedConfig = [
          {
            kit: "my-kit",
            sourcePackage: { name: "@firebase-function-kits/my-kit" },
            source: "source",
            instances: {
              "inst-alpha": "config/inst-alpha",
              "inst-beta": "config/inst-beta",
            },
            runtime: "nodejs22",
          },
        ];
        const options = {
          config: {
            path: (p: string) => p,
          },
          projectId: "project",
        } as unknown as Options;
        const firebaseConfig = { projectId: "project" };
        const runtimeConfig = {};

        const builds = await prepare.loadCodebases(config, options, firebaseConfig, runtimeConfig);

        expect(Object.keys(builds["inst-alpha"].endpoints)).to.deep.equal(["kit-inst-alpha-test"]);
        expect(Object.keys(builds["inst-beta"].endpoints)).to.deep.equal(["kit-inst-beta-test"]);
      } finally {
        experiments.setEnabled("kits", null);
      }
    });

    it("should provide FIREBASE_KIT_INSTANCE_ID to discovery envs only for kit instances", async () => {
      experiments.setEnabled("kits", true);
      try {
        const config: ValidatedConfig = [
          {
            kit: "my-kit",
            sourcePackage: { name: "@firebase-function-kits/my-kit" },
            source: "source",
            instances: {
              "inst-alpha": "config/inst-alpha",
              "inst-beta": "config/inst-beta",
            },
            runtime: "nodejs22",
          },
          { source: "source-default", codebase: "default", runtime: "nodejs22" },
        ];
        const options = {
          config: {
            path: (p: string) => p,
          },
          projectId: "project",
        } as unknown as Options;
        const firebaseConfig = { projectId: "project" };
        const runtimeConfig = {};

        await prepare.loadCodebases(config, options, firebaseConfig, runtimeConfig);

        expect(discoverBuildStub).to.have.been.calledThrice;

        // Match discovery envs for the first kit instance
        expect(discoverBuildStub.firstCall.args[1]).to.deep.include({
          FIREBASE_KIT_INSTANCE_ID: "inst-alpha",
        });

        // Match discovery envs for the second kit instance
        expect(discoverBuildStub.secondCall.args[1]).to.deep.include({
          FIREBASE_KIT_INSTANCE_ID: "inst-beta",
        });

        // Match discovery envs for the default codebase (should NOT include FIREBASE_KIT_INSTANCE_ID)
        expect(discoverBuildStub.thirdCall.args[1]).to.not.have.property(
          "FIREBASE_KIT_INSTANCE_ID",
        );
      } finally {
        experiments.setEnabled("kits", null);
      }
    });

    it("should load user envs and pass them to discoverBuild", async () => {
      sandbox.stub(functionsEnv, "loadUserEnvs").returns({ MY_ENV_VAR: "my_val" });
      const config: ValidatedConfig = [
        { source: "source", codebase: "codebase", runtime: "nodejs22" },
      ];
      const options = {
        config: {
          path: (p: string) => p,
        },
        projectId: "project",
      } as unknown as Options;
      const firebaseConfig = { projectId: "project" };
      const runtimeConfig = {};

      await prepare.loadCodebases(config, options, firebaseConfig, runtimeConfig);

      expect(discoverBuildStub.firstCall.args[1]).to.deep.include({
        MY_ENV_VAR: "my_val",
      });
    });

    it("should preserve runtime from codebase config", async () => {
      const config: ValidatedConfig = [
        { source: "source", codebase: "codebase", runtime: "nodejs20" },
      ];
      const options = {
        config: {
          path: (p: string) => p,
        },
        projectId: "project",
      } as unknown as Options;
      const firebaseConfig = { projectId: "project" };
      const runtimeConfig = {};

      const builds = await prepare.loadCodebases(config, options, firebaseConfig, runtimeConfig);

      expect(builds.codebase.runtime).to.equal("nodejs20");
    });

    it("should throw and print valid versions in the 'invalid runtime' error message", async () => {
      const config: ValidatedConfig = [
        {
          source: "source",
          codebase: "codebase",
          // @ts-expect-error the runtime is intentionally invalid
          runtime: "does-not-exist",
        },
      ];
      const options = {
        config: {
          path: (p: string) => p,
        },
        projectId: "project",
      } as unknown as Options;
      const firebaseConfig = { projectId: "project" };
      const runtimeConfig = {};

      await expect(prepare.loadCodebases(config, options, firebaseConfig, runtimeConfig))
        .to.be.rejectedWith(FirebaseError)
        .then((error) => {
          // Should always list latest runtimes
          expect(error.message).to.include(latest("nodejs"));
          expect(error.message).to.include(latest("python"));

          // Should never list a decommissioned runtime
          expect(error.message).to.not.include("nodejs6");
        });
    });

    it("should pass only firebase config when disallowLegacyRuntimeConfig is true", async () => {
      const config: ValidatedConfig = [
        {
          source: "source",
          codebase: "codebase",
          disallowLegacyRuntimeConfig: true,
          runtime: "nodejs22",
        },
      ];
      const options = {
        config: {
          path: (p: string) => p,
        },
        projectId: "project",
      } as unknown as Options;
      const firebaseConfig = { projectId: "project" };
      const runtimeConfig = { firebase: firebaseConfig, customKey: "customValue" };

      await prepare.loadCodebases(config, options, firebaseConfig, runtimeConfig);

      expect(discoverBuildStub.calledOnce).to.be.true;
      const callArgs = discoverBuildStub.firstCall.args;
      expect(callArgs[0]).to.deep.equal({ firebase: firebaseConfig });
      expect(callArgs[0]).to.not.have.property("customKey");
    });

    it("should pass full runtime config when disallowLegacyRuntimeConfig is false", async () => {
      const config: ValidatedConfig = [
        {
          source: "source",
          codebase: "codebase",
          disallowLegacyRuntimeConfig: false,
          runtime: "nodejs22",
        },
      ];
      const options = {
        config: {
          path: (p: string) => p,
        },
        projectId: "project",
      } as unknown as Options;
      const firebaseConfig = { projectId: "project" };
      const runtimeConfig = { firebase: firebaseConfig, customKey: "customValue" };

      await prepare.loadCodebases(config, options, firebaseConfig, runtimeConfig);

      expect(discoverBuildStub.calledOnce).to.be.true;
      const callArgs = discoverBuildStub.firstCall.args;
      expect(callArgs[0]).to.deep.equal(runtimeConfig);
      expect(callArgs[0]).to.have.property("customKey", "customValue");
    });
  });

  describe("resolveDefaultRegionsForBuild", () => {
    let sandbox: sinon.SinonSandbox;
    let getDatabaseStub: sinon.SinonStub;
    let getBucketStub: sinon.SinonStub;
    let getDatabaseInstanceDetailsStub: sinon.SinonStub;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      firestoreService.clearCache();
      storageService.clearCache();
      databaseService.clearCache();
      getDatabaseStub = sandbox.stub(firestore, "getDatabase");
      getBucketStub = sandbox.stub(storage, "getBucket");
      getDatabaseInstanceDetailsStub = sandbox.stub(database, "getDatabaseInstanceDetails");
    });

    afterEach(() => {
      sandbox.restore();
    });

    it("does nothing if no endpoints or in REGION_TBD", async () => {
      const want = build.empty();
      const have = backend.empty();
      await prepare.resolveDefaultRegionsForBuild(want, have);
      expect(want.endpoints).to.deep.equal({});
    });

    it("infers region from have backend if unique", async () => {
      const want = build.of({
        id: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          httpsTrigger: {},
          region: [build.REGION_TBD],
        },
      });

      const haveE = { ...ENDPOINT, region: "us-east1" };
      const have = backend.of(haveE);

      await prepare.resolveDefaultRegionsForBuild(want, have);

      expect(want.endpoints["id"].region).to.deep.equal(["us-east1"]);
    });

    it("resolves region to us-east1 and correctly formats VPC connector path with us-east1", async () => {
      const want = build.of({
        id: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          httpsTrigger: {},
          region: [build.REGION_TBD],
          vpc: {
            connector: "my-connector",
          },
        },
      });

      const haveE = { ...ENDPOINT, id: "id", region: "us-east1" };
      const have = backend.of(haveE);

      await prepare.resolveDefaultRegionsForBuild(want, have);
      expect(want.endpoints["id"].region).to.deep.equal(["us-east1"]);

      const backendResult = build.toBackend(want, {});
      const endpointDef = backendResult.endpoints["us-east1"]?.["id"];
      expect(endpointDef).to.not.be.undefined;
      expect(endpointDef?.vpc?.connector).to.equal(
        "projects/project/locations/us-east1/connectors/my-connector",
      );
    });

    it("resolves region and preserves pre-formatted VPC connector paths", async () => {
      const want = build.of({
        id: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          httpsTrigger: {},
          region: [build.REGION_TBD],
          vpc: {
            connector: "projects/my-project/locations/us-central1/connectors/my-connector",
          },
        },
      });

      const haveE = { ...ENDPOINT, id: "id", region: "us-east1" };
      const have = backend.of(haveE);

      await prepare.resolveDefaultRegionsForBuild(want, have);
      expect(want.endpoints["id"].region).to.deep.equal(["us-east1"]);

      const backendResult = build.toBackend(want, {});
      const endpointDef = backendResult.endpoints["us-east1"]?.["id"];
      expect(endpointDef).to.not.be.undefined;
      expect(endpointDef?.vpc?.connector).to.equal(
        "projects/my-project/locations/us-central1/connectors/my-connector",
      );
    });

    it("throws error if ambiguous", async () => {
      const want = build.of({
        id: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          httpsTrigger: {},
          region: [build.REGION_TBD],
        },
      });

      const haveE1 = { ...ENDPOINT, id: "id", region: "us-east1" };
      const haveE2 = { ...ENDPOINT, id: "id", region: "us-west1" };
      const have = backend.of(haveE1, haveE2);

      await expect(prepare.resolveDefaultRegionsForBuild(want, have)).to.be.rejectedWith(
        FirebaseError,
        /Cannot resolve default region for function id. It exists in multiple regions. The region must be specified to continue./,
      );
    });

    it("resolves us-east1 for global resource blocking triggers", async () => {
      const want = build.of({
        beforeCreate: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          blockingTrigger: {
            eventType: "providers/cloud.auth/eventTypes/user.beforeCreate",
          },
        },
      });
      const have = backend.empty();

      await prepare.resolveDefaultRegionsForBuild(want, have);

      expect(want.endpoints["beforeCreate"].region).to.deep.equal(["us-east1"]);
    });

    it("resolves us-east1 for global event triggers", async () => {
      const want = build.of({
        onPublish: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          eventTrigger: {
            eventType: "google.cloud.pubsub.topic.v1.messagePublished",
            retry: false,
          },
          region: [build.REGION_TBD],
        },
      });
      const have = backend.empty();

      await prepare.resolveDefaultRegionsForBuild(want, have);

      expect(want.endpoints["onPublish"].region).to.deep.equal(["us-east1"]);
    });

    describe("Firestore event triggers", () => {
      const testCases = [
        { dbLocation: "nam5", expectedRegion: "us-central1" },
        { dbLocation: "nam7", expectedRegion: "us-central1" },
        { dbLocation: "eur3", expectedRegion: "europe-west1" },
        { dbLocation: "asia-northeast1", expectedRegion: "asia-northeast1" },
      ];

      testCases.forEach(({ dbLocation, expectedRegion }) => {
        it(`should resolve ${expectedRegion} when database location is ${dbLocation}`, async () => {
          const want = build.of({
            onDocumentCreate: {
              platform: "gcfv2",
              entryPoint: "entry",
              project: "project",
              runtime: latest("nodejs"),
              eventTrigger: {
                eventType: "google.cloud.firestore.document.v1.created",
                eventFilters: { database: "(default)" },
                retry: false,
              },
              region: [build.REGION_TBD],
            },
          });
          const have = backend.empty();

          getDatabaseStub.resolves({ locationId: dbLocation });

          await prepare.resolveDefaultRegionsForBuild(want, have);

          expect(want.endpoints["onDocumentCreate"].region).to.deep.equal([expectedRegion]);
        });
      });

      it("resolves region when database location is eur3 with parameterized database", async () => {
        const want = build.of({
          onDocumentCreate: {
            platform: "gcfv2",
            entryPoint: "entry",
            project: "project",
            runtime: latest("nodejs"),
            eventTrigger: {
              eventType: "google.cloud.firestore.document.v1.created",
              eventFilters: { database: "{{ params.DATABASE }}" },
              retry: false,
            },
            region: [build.REGION_TBD],
          },
        });
        const have = backend.empty();
        const paramValues = {
          DATABASE: new params.ParamValue("custom-db", false, { string: true }),
        };

        getDatabaseStub.resolves({ locationId: "eur3" });

        await prepare.resolveDefaultRegionsForBuild(want, have, paramValues);

        const ep = want.endpoints["onDocumentCreate"];
        expect(ep.region).to.deep.equal(["europe-west1"]);
        expect(getDatabaseStub).to.have.been.calledWith("project", "custom-db");
        expect(build.isEventTriggered(ep)).to.be.true;
        if (build.isEventTriggered(ep)) {
          expect(ep.eventTrigger.eventFilters).to.deep.equal({ database: "{{ params.DATABASE }}" });
          expect(ep.eventTrigger.eventFilters?.database).to.equal("{{ params.DATABASE }}");
        }
      });

      it("falls back to us-central1 if parameterized trigger database resolution fails", async () => {
        const want = build.of({
          onDocumentCreate: {
            platform: "gcfv2",
            entryPoint: "entry",
            project: "project",
            runtime: latest("nodejs"),
            eventTrigger: {
              eventType: "google.cloud.firestore.document.v1.created",
              eventFilters: { database: "{{ params.UNDEFINED_DB }}" },
              retry: false,
            },
            region: [build.REGION_TBD],
          },
        });
        const have = backend.empty();

        await prepare.resolveDefaultRegionsForBuild(want, have, {});

        const ep = want.endpoints["onDocumentCreate"];
        expect(ep.region).to.deep.equal(["us-central1"]);
        expect(build.isEventTriggered(ep)).to.be.true;
        if (build.isEventTriggered(ep)) {
          expect(ep.eventTrigger.eventFilters).to.deep.equal({
            database: "{{ params.UNDEFINED_DB }}",
          });
        }
      });
    });

    describe("Storage event triggers", () => {
      const testCases = [
        { bucketLocation: "us", expectedRegion: "us-east1" },
        { bucketLocation: "eu", expectedRegion: "europe-west1" },
        { bucketLocation: "asia", expectedRegion: "asia-east1" },
        { bucketLocation: "us-central1", expectedRegion: "us-central1" },
      ];

      testCases.forEach(({ bucketLocation, expectedRegion }) => {
        it(`should resolve ${expectedRegion} when bucket location is ${bucketLocation}`, async () => {
          const want = build.of({
            onArchive: {
              platform: "gcfv2",
              entryPoint: "entry",
              project: "project",
              runtime: latest("nodejs"),
              eventTrigger: {
                eventType: "google.cloud.storage.object.v1.archived",
                eventFilters: { bucket: "my-bucket" },
                retry: false,
              },
              region: [build.REGION_TBD],
            },
          });
          const have = backend.empty();

          getBucketStub.resolves({ location: bucketLocation });

          await prepare.resolveDefaultRegionsForBuild(want, have);

          expect(want.endpoints["onArchive"].region).to.deep.equal([expectedRegion]);
        });
      });

      it("resolves region when bucket location is eu with parameterized bucket", async () => {
        const want = build.of({
          onArchive: {
            platform: "gcfv2",
            entryPoint: "entry",
            project: "project",
            runtime: latest("nodejs"),
            eventTrigger: {
              eventType: "google.cloud.storage.object.v1.archived",
              eventFilters: { bucket: "{{ params.BUCKET }}" },
              retry: false,
            },
            region: [build.REGION_TBD],
          },
        });
        const have = backend.empty();
        const paramValues = {
          BUCKET: new params.ParamValue("custom-bucket", false, { string: true }),
        };

        getBucketStub.resolves({ location: "eu" });

        await prepare.resolveDefaultRegionsForBuild(want, have, paramValues);

        const ep = want.endpoints["onArchive"];
        expect(ep.region).to.deep.equal(["europe-west1"]);
        expect(getBucketStub).to.have.been.calledWith("custom-bucket");
        expect(build.isEventTriggered(ep)).to.be.true;
        if (build.isEventTriggered(ep)) {
          expect(ep.eventTrigger.eventFilters).to.deep.equal({ bucket: "{{ params.BUCKET }}" });
          expect(ep.eventTrigger.eventFilters?.bucket).to.equal("{{ params.BUCKET }}");
        }
      });
    });

    it("resolves region for Database event triggers based on instance location", async () => {
      const want = build.of({
        onWrite: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          eventTrigger: {
            eventType: "google.firebase.database.ref.v1.written",
            eventFilters: { instance: "my-instance" },
            retry: false,
          },
          region: [build.REGION_TBD],
        },
      });
      const have = backend.empty();

      getDatabaseInstanceDetailsStub.resolves({ location: "europe-west1" });

      await prepare.resolveDefaultRegionsForBuild(want, have);

      expect(want.endpoints["onWrite"].region).to.deep.equal(["europe-west1"]);
    });

    it("resolves region for DataConnect event triggers based on service location", async () => {
      const want = build.of({
        onMutationExecuted: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          eventTrigger: {
            eventType: "google.firebase.dataconnect.connector.v1.mutationExecuted",
            eventFilters: {
              service: "projects/project/locations/europe-west1/services/my-service",
            },
            retry: false,
          },
          region: [build.REGION_TBD],
        },
      });
      const have = backend.empty();

      await prepare.resolveDefaultRegionsForBuild(want, have);

      expect(want.endpoints["onMutationExecuted"].region).to.deep.equal(["europe-west1"]);
    });

    it("resolves region for DataConnect event triggers based on connector location", async () => {
      const want = build.of({
        onMutationExecutedConnector: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          eventTrigger: {
            eventType: "google.firebase.dataconnect.connector.v1.mutationExecuted",
            eventFilters: {
              connector:
                "projects/project/locations/europe-west2/services/my-service/connectors/my-connector",
            },
            retry: false,
          },
          region: [build.REGION_TBD],
        },
      });
      const have = backend.empty();

      await prepare.resolveDefaultRegionsForBuild(want, have);

      expect(want.endpoints["onMutationExecutedConnector"].region).to.deep.equal(["europe-west2"]);
    });

    it("does not infer region from have backend if it belongs to a different codebase", async () => {
      const want = build.of({
        id: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          httpsTrigger: {},
          region: [build.REGION_TBD],
        },
      });

      const haveE = { ...ENDPOINT, id: "id", region: "europe-west1", codebase: "codebaseB" };
      const have = backend.of(haveE);

      const relevantEndpoints = backend
        .allEndpoints(have)
        .filter((e) => e.codebase === "codebaseA" || e.codebase === undefined);

      await prepare.resolveDefaultRegionsForBuild(want, backend.of(...relevantEndpoints));

      expect(want.endpoints["id"].region).to.deep.equal(["us-central1"]);
    });

    it("resolves us-east1 for global AI Logic triggers", async () => {
      const want = build.of({
        globalAI: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          blockingTrigger: {
            eventType: "google.firebase.ailogic.v1.beforeGenerate",
          },
          region: [build.REGION_TBD],
        },
      });
      const have = backend.empty();

      await prepare.resolveDefaultRegionsForBuild(want, have);

      expect(want.endpoints["globalAI"].region).to.deep.equal(["us-east1"]);
    });

    it("resolves us-central1 for regional AI Logic triggers", async () => {
      const want = build.of({
        regionalAI: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          blockingTrigger: {
            eventType: "google.firebase.ailogic.v1.beforeGenerate",
            options: {
              regionalWebhook: true,
            },
          },
          region: [build.REGION_TBD],
        },
      });
      const have = backend.empty();

      await prepare.resolveDefaultRegionsForBuild(want, have);

      expect(want.endpoints["regionalAI"].region).to.deep.equal(["us-central1"]);
    });

    it("falls back to us-central1 when getDatabase or getBucket throws an API error during region resolution", async () => {
      const want = build.of({
        firestoreTrigger: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          eventTrigger: {
            eventType: "google.cloud.firestore.document.v1.created",
            eventFilters: { database: "(default)" },
            retry: false,
          },
          region: [build.REGION_TBD],
        },
        storageTrigger: {
          platform: "gcfv2",
          entryPoint: "entry",
          project: "project",
          runtime: latest("nodejs"),
          eventTrigger: {
            eventType: "google.cloud.storage.object.v1.archived",
            eventFilters: { bucket: "my-bucket" },
            retry: false,
          },
          region: [build.REGION_TBD],
        },
      });
      const have = backend.empty();

      getDatabaseStub.rejects(new Error("API Error fetching database location"));
      getBucketStub.rejects(new Error("API Error fetching bucket location"));

      await prepare.resolveDefaultRegionsForBuild(want, have);

      expect(want.endpoints["firestoreTrigger"].region).to.deep.equal(["us-central1"]);
      expect(want.endpoints["storageTrigger"].region).to.deep.equal(["us-central1"]);
    });
  });

  describe("checkKitForGen1", () => {
    it("should do nothing for regular codebases with gen1 functions", () => {
      const localCfg = { source: "src", codebase: "default" };
      const wantBuild = build.of({
        test: {
          platform: "gcfv1",
          entryPoint: "test",
          project: "project",
          runtime: latest("nodejs"),
          httpsTrigger: {},
        },
      });

      expect(() => prepare.checkKitForGen1(localCfg, wantBuild)).to.not.throw();
    });

    it("should do nothing for kit instances with only gen2 functions", () => {
      const localCfg = { source: "src", kit: "my-kit", instances: { "my-kit-instance": "dir" } };
      const wantBuild = build.of({
        test: {
          platform: "gcfv2",
          entryPoint: "test",
          project: "project",
          runtime: latest("nodejs"),
          httpsTrigger: {},
        },
      });

      expect(() => prepare.checkKitForGen1(localCfg, wantBuild)).to.not.throw();
    });

    it("should throw a FirebaseError if a kit instance contains a gen1 function", () => {
      const localCfg = { source: "src", kit: "my-kit", instances: { "my-kit-instance": "dir" } };
      const wantBuild = build.of({
        validFunc: {
          platform: "gcfv2",
          entryPoint: "validFunc",
          project: "project",
          runtime: latest("nodejs"),
          httpsTrigger: {},
        },
        invalidFunc: {
          platform: "gcfv1",
          entryPoint: "invalidFunc",
          project: "project",
          runtime: latest("nodejs"),
          httpsTrigger: {},
        },
      });

      expect(() => prepare.checkKitForGen1(localCfg, wantBuild)).to.throw(
        'Function kit "my-kit" contains gen1 functions, which are not supported in kits. Please remove this kit or upgrade these functions to gen2.',
      );
    });
  });

  describe("inferDetailsFromExisting", () => {
    it("merges env vars if .env is not used", () => {
      const oldE = {
        ...ENDPOINT,
        environmentVariables: {
          foo: "old value",
          old: "value",
        },
      };
      const newE = {
        ...ENDPOINT,
        environmentVariables: {
          foo: "new value",
          new: "value",
        },
      };

      prepare.inferDetailsFromExisting(backend.of(newE), backend.of(oldE), /* usedDotenv= */ false);

      expect(newE.environmentVariables).to.deep.equals({
        old: "value",
        new: "value",
        foo: "new value",
      });
    });

    it("overwrites env vars if .env is used", () => {
      const oldE = {
        ...ENDPOINT,
        environmentVariables: {
          foo: "old value",
          old: "value",
        },
      };
      const newE = {
        ...ENDPOINT,
        environmentVariables: {
          foo: "new value",
          new: "value",
        },
      };

      prepare.inferDetailsFromExisting(backend.of(newE), backend.of(oldE), /* usedDotEnv= */ true);

      expect(newE.environmentVariables).to.deep.equals({
        new: "value",
        foo: "new value",
      });
    });

    it("can noop when there is no prior endpoint", () => {
      const e = { ...ENDPOINT };
      prepare.inferDetailsFromExisting(backend.of(e), backend.of(), /* usedDotEnv= */ false);
      expect(e).to.deep.equal(ENDPOINT);
    });

    it("can fill in regions from last deploy", () => {
      const want: backend.Endpoint = {
        ...ENDPOINT_BASE,
        eventTrigger: {
          eventType: "google.cloud.storage.object.v1.finalized",
          eventFilters: { bucket: "bucket" },
          retry: false,
        },
      };
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const have: backend.Endpoint & backend.EventTriggered = JSON.parse(JSON.stringify(want));
      have.eventTrigger.region = "us";

      prepare.inferDetailsFromExisting(backend.of(want), backend.of(have), /* usedDotEnv= */ false);
      expect(want.eventTrigger.region).to.equal("us");
    });

    it("doesn't fill in regions if triggers changed", () => {
      const want: backend.Endpoint = {
        ...ENDPOINT_BASE,
        eventTrigger: {
          eventType: "google.cloud.storage.object.v1.finalzied",
          eventFilters: { bucket: "us-bucket" },
          retry: false,
        },
      };
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const have: backend.Endpoint & backend.EventTriggered = JSON.parse(JSON.stringify(want));
      have.eventTrigger.eventFilters = { bucket: "us-central1-bucket" };
      have.eventTrigger.region = "us-central1";

      prepare.inferDetailsFromExisting(backend.of(want), backend.of(have), /* usedDotEnv= */ false);
      expect(want.eventTrigger.region).to.be.undefined;
    });

    it("fills in instance size", () => {
      const want: backend.Endpoint = {
        ...ENDPOINT_BASE,
        httpsTrigger: {},
      };
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const have: backend.Endpoint = JSON.parse(JSON.stringify(want));
      have.availableMemoryMb = 512;

      prepare.inferDetailsFromExisting(backend.of(want), backend.of(have), /* usedDotEnv= */ false);
      expect(want.availableMemoryMb).to.equal(512);
    });

    it("fills in timeout from last deploy", () => {
      const want: backend.Endpoint = {
        ...ENDPOINT_BASE,
        httpsTrigger: {},
      };
      const have: backend.Endpoint = JSON.parse(JSON.stringify(want));
      have.timeoutSeconds = 120;

      prepare.inferDetailsFromExisting(backend.of(want), backend.of(have), /* usedDotEnv= */ false);
      expect(want.timeoutSeconds).to.equal(120);
    });

    it("downgrades concurrency if necessary (explicit)", () => {
      const have: backend.Endpoint = {
        ...ENDPOINT_BASE,
        httpsTrigger: {},
        concurrency: 80,
        cpu: 1,
      };
      const want: backend.Endpoint = {
        ...ENDPOINT_BASE,
        httpsTrigger: {},
        cpu: 0.5,
      };

      prepare.inferDetailsFromExisting(backend.of(want), backend.of(have), /* useDotEnv= */ false);
      prepare.resolveCpuAndConcurrency(backend.of(want));
      expect(want.concurrency).to.equal(1);
    });

    it("downgrades concurrency if necessary (implicit)", () => {
      const have: backend.Endpoint = {
        ...ENDPOINT_BASE,
        httpsTrigger: {},
        concurrency: 80,
        cpu: 1,
      };
      const want: backend.Endpoint = {
        ...ENDPOINT_BASE,
        httpsTrigger: {},
        cpu: "gcf_gen1",
      };

      prepare.inferDetailsFromExisting(backend.of(want), backend.of(have), /* useDotEnv= */ false);
      prepare.resolveCpuAndConcurrency(backend.of(want));
      expect(want.concurrency).to.equal(1);
    });

    it("upgrades default concurrency with CPU upgrades", () => {
      const have: backend.Endpoint = {
        ...ENDPOINT_BASE,
        httpsTrigger: {},
        availableMemoryMb: 256,
        cpu: "gcf_gen1",
      };
      const want: backend.Endpoint = {
        ...ENDPOINT_BASE,
        httpsTrigger: {},
      };

      prepare.inferDetailsFromExisting(backend.of(want), backend.of(have), /* useDotEnv= */ false);
      prepare.resolveCpuAndConcurrency(backend.of(want));
      expect(want.concurrency).to.equal(1);
    });

    it("defaults timeout to 60 for run platform functions", () => {
      const want: backend.Endpoint = {
        ...ENDPOINT_BASE,
        platform: "run",
        httpsTrigger: {},
      };

      prepare.resolveDefaultTimeout(backend.of(want));
      expect(want.timeoutSeconds).to.equal(60);
    });

    it("does not default timeout for gcfv2 platform functions", () => {
      const want: backend.Endpoint = {
        ...ENDPOINT_BASE,
        platform: "gcfv2",
        httpsTrigger: {},
      };

      prepare.resolveDefaultTimeout(backend.of(want));
      expect(want.timeoutSeconds).to.be.undefined;
    });
  });

  describe("inferBlockingDetails", () => {
    it("should merge the blocking options and set default value", () => {
      const beforeCreate: backend.Endpoint = {
        ...ENDPOINT_BASE,
        id: "beforeCreate",
        blockingTrigger: {
          eventType: BEFORE_CREATE_EVENT,
          options: {
            accessToken: true,
            refreshToken: false,
          },
        },
      };
      const beforeSignIn: backend.Endpoint = {
        ...ENDPOINT_BASE,
        id: "beforeSignIn",
        blockingTrigger: {
          eventType: BEFORE_SIGN_IN_EVENT,
          options: {
            accessToken: false,
            idToken: true,
          },
        },
      };

      prepare.inferBlockingDetails(backend.of(beforeCreate, beforeSignIn));

      expect(beforeCreate.blockingTrigger.options?.accessToken).to.be.true;
      expect(beforeCreate.blockingTrigger.options?.idToken).to.be.true;
      expect(beforeCreate.blockingTrigger.options?.refreshToken).to.be.false;
      expect(beforeSignIn.blockingTrigger.options?.accessToken).to.be.true;
      expect(beforeSignIn.blockingTrigger.options?.idToken).to.be.true;
      expect(beforeSignIn.blockingTrigger.options?.refreshToken).to.be.false;
    });
  });

  describe("updateEndpointTargetedStatus", () => {
    let endpoint1InBackend1: backend.Endpoint;
    let endpoint2InBackend1: backend.Endpoint;
    let endpoint1InBackend2: backend.Endpoint;
    let endpoint2InBackend2: backend.Endpoint;

    let backends: Record<string, backend.Backend>;

    beforeEach(() => {
      endpoint1InBackend1 = {
        ...ENDPOINT,
        id: "endpoint1",
        platform: "gcfv1",
        codebase: "backend1",
      };
      endpoint2InBackend1 = {
        ...ENDPOINT,
        id: "endpoint2",
        platform: "gcfv1",
        codebase: "backend1",
      };
      endpoint1InBackend2 = {
        ...ENDPOINT,
        id: "endpoint1",
        platform: "gcfv2",
        codebase: "backend2",
      };
      endpoint2InBackend2 = {
        ...ENDPOINT,
        id: "endpoint2",
        platform: "gcfv2",
        codebase: "backend2",
      };

      const backend1 = backend.of(endpoint1InBackend1, endpoint2InBackend1);
      const backend2 = backend.of(endpoint1InBackend2, endpoint2InBackend2);

      backends = { backend1, backend2 };
    });

    it("should mark targeted codebases", () => {
      const filters = [{ codebase: "backend1" }];
      // Execute
      prepare.updateEndpointTargetedStatus(backends, filters);

      // Expect
      expect(endpoint1InBackend1.targetedByOnly).to.be.true;
      expect(endpoint2InBackend1.targetedByOnly).to.be.true;
      expect(endpoint1InBackend2.targetedByOnly).to.be.false;
      expect(endpoint2InBackend2.targetedByOnly).to.be.false;
    });

    it("should mark targeted codebases + ids", () => {
      const filters = [{ codebase: "backend1", idChunks: ["endpoint1"] }];

      // Execute
      prepare.updateEndpointTargetedStatus(backends, filters);

      // Expect
      expect(endpoint1InBackend1.targetedByOnly).to.be.true;
      expect(endpoint2InBackend1.targetedByOnly).to.be.false;
      expect(endpoint1InBackend2.targetedByOnly).to.be.false;
      expect(endpoint2InBackend2.targetedByOnly).to.be.false;
    });

    it("should mark targeted ids", () => {
      const filters = [{ idChunks: ["endpoint1"] }];

      // Execute
      prepare.updateEndpointTargetedStatus(backends, filters);

      // Expect
      expect(endpoint1InBackend1.targetedByOnly).to.be.true;
      expect(endpoint2InBackend1.targetedByOnly).to.be.false;
      expect(endpoint1InBackend1.targetedByOnly).to.be.true;
      expect(endpoint2InBackend2.targetedByOnly).to.be.false;
    });
  });

  describe("ensureScheduleRegionsSupported", () => {
    let listLocationsStub: sinon.SinonStub;

    const scheduled = (
      id: string,
      region: string,
      platform: backend.FunctionsPlatform = "gcfv2",
    ): backend.Endpoint =>
      ({
        ...ENDPOINT_BASE,
        id,
        region,
        platform,
        scheduleTrigger: { schedule: "every 5 minutes" },
      }) as backend.Endpoint;

    beforeEach(() => {
      listLocationsStub = sinon
        .stub(scheduler, "listLocations")
        .resolves(["us-central1", "europe-west9"]);
    });

    afterEach(() => {
      listLocationsStub.restore();
    });

    it("rejects scheduled functions in regions without Cloud Scheduler", async () => {
      const want = backend.of(
        scheduled("ok", "europe-west9"),
        scheduled("north", "europe-north1"),
        scheduled("south", "us-east5"),
      );

      await expect(prepare.ensureScheduleRegionsSupported("project", want)).to.be.rejectedWith(
        FirebaseError,
        "Cloud Scheduler is not available in the region of these scheduled functions: " +
          "north(europe-north1), south(us-east5). " +
          "Deploy them to a region that supports Cloud Scheduler: europe-west9, us-central1.",
      );
      expect(listLocationsStub).to.have.been.calledOnceWithExactly("project");
    });

    it("allows scheduled functions in supported regions", async () => {
      const want = backend.of(scheduled("ok", "europe-west9"), scheduled("ok2", "us-central1"));

      await expect(prepare.ensureScheduleRegionsSupported("project", want)).to.be.fulfilled;
    });

    it("ignores 1st gen scheduled functions", async () => {
      const want = backend.of(scheduled("v1", "europe-north1", "gcfv1"));

      await expect(prepare.ensureScheduleRegionsSupported("project", want)).to.be.fulfilled;
      expect(listLocationsStub).to.not.have.been.called;
    });

    it("does not list regions when there are no scheduled functions", async () => {
      const want = backend.of({ ...ENDPOINT, region: "europe-north1" });

      await expect(prepare.ensureScheduleRegionsSupported("project", want)).to.be.fulfilled;
      expect(listLocationsStub).to.not.have.been.called;
    });

    it("allows the deploy when no regions are listed", async () => {
      listLocationsStub.resolves([]);
      const want = backend.of(scheduled("north", "europe-north1"));

      await expect(prepare.ensureScheduleRegionsSupported("project", want)).to.be.fulfilled;
    });

    it("allows the deploy when the regions can't be listed", async () => {
      listLocationsStub.rejects(new FirebaseError("Permission denied.", { status: 403 }));
      const want = backend.of(scheduled("north", "europe-north1"));

      await expect(prepare.ensureScheduleRegionsSupported("project", want)).to.be.fulfilled;
    });

    describe("prepare", () => {
      let sandbox: sinon.SinonSandbox;
      let promptForFailurePoliciesStub: sinon.SinonStub;

      beforeEach(() => {
        sandbox = sinon.createSandbox();
        sandbox.stub(projectUtils, "needProjectNumber").resolves("123");
        sandbox.stub(ensureApiEnabled, "ensure").resolves();
        sandbox
          .stub(ensureApiEnabled, "check")
          .callsFake((_, apiOrigin) => Promise.resolve(!apiOrigin.includes("runtimeconfig")));
        sandbox.stub(ensure, "cloudBuildEnabled").resolves();
        sandbox.stub(functionsConfig, "getFirebaseConfig").resolves({ projectId: "project" });
        sandbox.stub(serviceusage, "generateServiceIdentity").resolves();
        sandbox.stub(backend, "existingBackend").resolves(backend.empty());
        sandbox.stub(prepareFunctionsUpload, "prepareFunctionsUpload").resolves(undefined);
        promptForFailurePoliciesStub = sandbox.stub(prompts, "promptForFailurePolicies").resolves();
        sandbox.stub(runtimes, "getRuntimeDelegate").resolves({
          language: "nodejs",
          runtime: latest("nodejs"),
          bin: "node",
          validate: sandbox.stub().resolves(),
          build: sandbox.stub().resolves(),
          watch: sandbox.stub().resolves(() => Promise.resolve()),
          discoverBuild: sandbox.stub().resolves(
            build.of({
              north: {
                platform: "gcfv2",
                region: ["europe-north1"],
                entryPoint: "north",
                project: "project",
                runtime: latest("nodejs"),
                scheduleTrigger: { schedule: "every 5 minutes" },
              },
            }),
          ),
        });
      });

      afterEach(() => {
        sandbox.restore();
      });

      it("rejects a deploy of a scheduled function in a region without Cloud Scheduler", async () => {
        const options = {
          config: {
            src: { functions: { source: "functions" } },
            path: (p: string) => p,
            projectDir: "/project",
          },
          projectId: "project",
          nonInteractive: true,
        } as unknown as DeployOptions;

        await expect(
          prepare.prepare({ projectId: "project" } as args.Context, options, {} as args.Payload),
        ).to.be.rejectedWith(FirebaseError, "north(europe-north1)");
        expect(listLocationsStub).to.have.been.calledOnceWithExactly("project");
        expect(promptForFailurePoliciesStub).to.not.have.been.called;
      });
    });
  });

  describe("warnIfNewGenkitFunctionIsMissingSecrets", () => {
    const nonGenkitEndpoint: backend.Endpoint = {
      id: "nonGenkit",
      platform: "gcfv2",
      region: "us-central1",
      project: "project",
      entryPoint: "entry",
      runtime: latest("nodejs"),
      httpsTrigger: {},
    };

    const genkitEndpointWithSecrets: backend.Endpoint = {
      id: "genkitWithSecrets",
      platform: "gcfv2",
      region: "us-central1",
      project: "project",
      entryPoint: "entry",
      runtime: latest("nodejs"),
      callableTrigger: {
        genkitAction: "action",
      },
      secretEnvironmentVariables: [
        {
          key: "SECRET",
          secret: "secret",
          projectId: "project",
        },
      ],
    };

    const genkitEndpointWithoutSecrets: backend.Endpoint = {
      id: "genkitWithoutSecrets",
      platform: "gcfv2",
      region: "us-central1",
      project: "project",
      entryPoint: "entry",
      runtime: latest("nodejs"),
      callableTrigger: {
        genkitAction: "action",
      },
    };

    let confirm: sinon.SinonStub<
      Parameters<typeof prompt.confirm>,
      ReturnType<typeof prompt.confirm>
    >;

    beforeEach(() => {
      confirm = sinon.stub(prompt, "confirm");
    });

    afterEach(() => {
      sinon.verifyAndRestore();
    });

    it("should not prompt if there are no genkit functions", async () => {
      await prepare.warnIfNewGenkitFunctionIsMissingSecrets(
        backend.empty(),
        backend.of(nonGenkitEndpoint),
        {} as any,
      );
      expect(confirm).to.not.be.called;
    });

    it("should not prompt if all genkit functions have secrets", async () => {
      await prepare.warnIfNewGenkitFunctionIsMissingSecrets(
        backend.empty(),
        backend.of(genkitEndpointWithSecrets),
        {} as any,
      );
      expect(confirm).to.not.be.called;
    });

    it("should not prompt if the function is already deployed", async () => {
      await prepare.warnIfNewGenkitFunctionIsMissingSecrets(
        backend.of(genkitEndpointWithoutSecrets),
        backend.of(genkitEndpointWithoutSecrets),
        {} as any,
      );
      expect(confirm).to.not.be.called;
    });

    it("should not prompt if force is true", async () => {
      await prepare.warnIfNewGenkitFunctionIsMissingSecrets(
        backend.empty(),
        backend.of(genkitEndpointWithoutSecrets),
        { force: true } as any,
      );
      expect(confirm).to.not.be.called;
    });

    it("should throw if missing secrets and noninteractive", async () => {
      confirm.resolves(false);
      await expect(
        prepare.warnIfNewGenkitFunctionIsMissingSecrets(
          backend.empty(),
          backend.of(genkitEndpointWithoutSecrets),
          { nonInteractive: true } as any,
        ),
      ).to.be.rejectedWith(FirebaseError);
      expect(confirm).to.have.been.calledWithMatch({ nonInteractive: true });
    });

    it("should prompt if missing secrets and interactive", async () => {
      confirm.resolves(true);
      await prepare.warnIfNewGenkitFunctionIsMissingSecrets(
        backend.empty(),
        backend.of(genkitEndpointWithoutSecrets),
        {} as any,
      );
      expect(confirm).to.be.calledOnce;
    });

    it("should throw if user declines to deploy", async () => {
      confirm.resolves(false);
      await expect(
        prepare.warnIfNewGenkitFunctionIsMissingSecrets(
          backend.empty(),
          backend.of(genkitEndpointWithoutSecrets),
          {} as any,
        ),
      ).to.be.rejectedWith(FirebaseError);
    });
  });

  describe("ensureAllRequiredAPIsEnabled", () => {
    let sinonSandbox: sinon.SinonSandbox;
    let ensureApiStub: sinon.SinonStub;
    let generateServiceIdentityStub: sinon.SinonStub;
    let checkApiStub: sinon.SinonStub;
    let promptStub: sinon.SinonStub;

    beforeEach(() => {
      sinonSandbox = sinon.createSandbox();
      ensureApiStub = sinonSandbox.stub(ensureApiEnabled, "ensure").resolves();
      checkApiStub = sinonSandbox.stub(ensureApiEnabled, "check").resolves(true);
      generateServiceIdentityStub = sinonSandbox
        .stub(serviceusage, "generateServiceIdentity")
        .resolves();
      promptStub = sinonSandbox.stub(prompt, "confirm").resolves(true);
    });

    afterEach(() => {
      sinonSandbox.restore();
    });

    const mockOptions = {};

    it("should not enable any APIs for an empty backend", async () => {
      await prepare.ensureAllRequiredAPIsEnabled("project", backend.empty(), mockOptions);
      expect(ensureApiStub.called).to.be.false;
      expect(generateServiceIdentityStub.called).to.be.false;
    });

    it("should not prompt when APIs are part of allowlist", async () => {
      const b = backend.empty();
      b.requiredAPIs = [{ api: "cloudscheduler.googleapis.com" }]; // Standard API

      await prepare.ensureAllRequiredAPIsEnabled("project", b, mockOptions);

      expect(promptStub.called).to.be.false;
      expect(
        ensureApiStub.calledWith("project", "cloudscheduler.googleapis.com", "functions", false),
      ).to.be.true;
    });

    it("should not prompt when additional API is already enabled", async () => {
      const b = backend.empty();
      const customApi = "custom.googleapis.com";
      b.requiredAPIs = [{ api: customApi }];
      checkApiStub.withArgs("project", customApi, "functions", true).resolves(true);

      await prepare.ensureAllRequiredAPIsEnabled("project", b, mockOptions);

      expect(promptStub.called).to.be.false;
      expect(ensureApiStub.calledWith("project", customApi, "functions", false)).to.be.false;
    });

    it("should prompt and enable additional API when user confirms", async () => {
      const b = backend.empty();
      const customApi = "custom.googleapis.com";
      const customReason = "Needed for custom stuff";
      b.requiredAPIs = [{ api: customApi, reason: customReason }];
      checkApiStub.withArgs("project", customApi, "functions", true).resolves(false);
      promptStub.resolves(true);

      await prepare.ensureAllRequiredAPIsEnabled("project", b, mockOptions);

      expect(promptStub.calledOnce).to.be.true;
      expect(
        promptStub.calledWith(
          sinon.match({
            message: `This codebase depends on the following additional API(s) which are currently disabled:\n - ${customApi}: ${customReason}\nWould you like to enable them?`,
            default: false,
          }),
        ),
      ).to.be.true;
      expect(ensureApiStub.calledWith("project", customApi, "functions", false)).to.be.true;
    });

    it("should throw exception when user aborts prompt", async () => {
      const b = backend.empty();
      const customApi = "custom.googleapis.com";
      b.requiredAPIs = [{ api: customApi }];
      checkApiStub.withArgs("project", customApi, "functions", true).resolves(false);
      promptStub.resolves(false);

      await expect(
        prepare.ensureAllRequiredAPIsEnabled("project", b, mockOptions),
      ).to.be.rejectedWith(FirebaseError, "Must enable required APIs to deploy.");

      expect(ensureApiStub.calledWith("project", customApi, "functions", false)).to.be.false;
    });

    it("should enable Secret Manager API if secrets are used ", async () => {
      const e: backend.Endpoint = {
        id: "hasSecrets",
        platform: "gcfv1",
        region: "us-central1",
        project: "project",
        entryPoint: "entry",
        runtime: latest("nodejs"),
        httpsTrigger: {},
        secretEnvironmentVariables: [
          {
            key: "SECRET",
            secret: "secret",
            projectId: "project",
          },
        ],
      };
      await prepare.ensureAllRequiredAPIsEnabled("project", backend.of(e), mockOptions);
      expect(
        ensureApiStub.calledWith(
          "project",
          "https://secretmanager.googleapis.com",
          "functions",
          false,
        ),
      ).to.be.true;
    });

    it("should enable GCFv2 APIs and generate required service identities", async () => {
      const e: backend.Endpoint = {
        id: "v2",
        platform: "gcfv2",
        region: "us-central1",
        project: "project",
        entryPoint: "entry",
        runtime: latest("nodejs"),
        httpsTrigger: {},
      };

      await prepare.ensureAllRequiredAPIsEnabled("project", backend.of(e), mockOptions);

      expect(ensureApiStub.calledWith("project", "https://run.googleapis.com", "functions")).to.be
        .true;
      expect(ensureApiStub.calledWith("project", "https://eventarc.googleapis.com", "functions")).to
        .be.true;
      expect(ensureApiStub.calledWith("project", "https://pubsub.googleapis.com", "functions")).to
        .be.true;
      expect(ensureApiStub.calledWith("project", "https://storage.googleapis.com", "functions")).to
        .be.true;
      expect(
        generateServiceIdentityStub.calledWith("project", "pubsub.googleapis.com", "functions"),
      ).to.be.true;
      expect(
        generateServiceIdentityStub.calledWith("project", "eventarc.googleapis.com", "functions"),
      ).to.be.true;
    });
  });

  describe("discoverSecurityDetails", () => {
    let testIamPermissionsStub: sinon.SinonStub;
    let checkApiStub: sinon.SinonStub;

    beforeEach(() => {
      testIamPermissionsStub = sinon
        .stub(iam, "testIamPermissions")
        .resolves({ passed: true } as any);
      sinon.stub(iam, "generateManagedServiceAccountName").resolves("firebase-fn-123");
      sinon.stub(resourcemanager, "getServiceAccountRoles").resolves([]);
      checkApiStub = sinon.stub(ensureApiEnabled, "check").resolves(true);
    });

    afterEach(() => {
      sinon.restore();
    });

    it("should mutate endpoints to use managed service account when enrolling in declarative security", async () => {
      const e: backend.Endpoint = {
        ...ENDPOINT,
      };
      const want = backend.of(e);
      want.requiredRoles = ["roles/viewer"];
      const have = backend.empty();

      const result = await prepare.discoverSecurityDetails("default", want, have, "project");

      expect(result.managedSA).to.equal("firebase-fn-123@project.iam.gserviceaccount.com");
      expect(result.newEtag).to.be.a("string");
      expect(e.serviceAccount).to.equal("firebase-fn-123@project.iam.gserviceaccount.com");
      expect(e.labels?.["firebase-declarative-security-etag"]).to.equal(result.newEtag);
    });

    it("should skip permission checks when haveRolesEtag matches newEtag", async () => {
      const etag = iam.computeRolesEtag(["roles/viewer"]);
      const e: backend.Endpoint = {
        ...ENDPOINT,
        serviceAccount: "firebase-fn-123@project.iam.gserviceaccount.com",
        labels: {
          "firebase-declarative-security-etag": etag,
        },
      };
      const want = backend.of(e);
      want.requiredRoles = ["roles/viewer"];
      const have = backend.of({
        ...e,
        labels: { ...e.labels },
      });

      testIamPermissionsStub.rejects(new Error("Should not be called"));
      const result = await prepare.discoverSecurityDetails("default", want, have, "project");

      expect(result.haveRolesEtag).to.equal(etag);
      expect(result.newEtag).to.equal(etag);
      expect(testIamPermissionsStub).to.not.have.been.called;
    });

    it("should reset endpoints to default service account when unenrolling (opting out)", async () => {
      const e: backend.Endpoint = {
        ...ENDPOINT,
        serviceAccount: "firebase-fn-123@project.iam.gserviceaccount.com",
        labels: {
          "firebase-declarative-security-etag": "salt-etag",
        },
      };
      const want = backend.of(e);
      const have = backend.of({
        ...e,
        labels: { ...e.labels },
      });

      const result = await prepare.discoverSecurityDetails("default", want, have, "project");

      expect(result.existingManagedSA).to.equal("firebase-fn-123@project.iam.gserviceaccount.com");
      expect(result.haveRolesEtag).to.equal("salt-etag");
      expect(e.serviceAccount).to.be.null;
      expect(e.labels?.["firebase-declarative-security-etag"]).to.be.undefined;
    });

    it("should return existingManagedSA without checking permissions when wantBackend is empty", async () => {
      testIamPermissionsStub.rejects(new Error("Should not be called"));
      const want = backend.empty();
      want.requiredRoles = ["roles/viewer"];
      const have = backend.of({
        ...ENDPOINT,
        serviceAccount: "firebase-fn-123@project.iam.gserviceaccount.com",
        labels: {
          "firebase-declarative-security-etag": "salt-etag",
        },
      });

      const result = await prepare.discoverSecurityDetails("default", want, have, "project");

      expect(result.existingManagedSA).to.equal("firebase-fn-123@project.iam.gserviceaccount.com");
      expect(result.haveRolesEtag).to.equal("salt-etag");
      expect(testIamPermissionsStub).to.not.have.been.called;
    });

    it("should return empty security object and not create SA when both want and have backends are empty", async () => {
      testIamPermissionsStub.rejects(new Error("Should not be called"));
      const want = backend.empty();
      want.requiredRoles = ["roles/viewer"];
      const have = backend.empty();

      const result = await prepare.discoverSecurityDetails("default", want, have, "project");

      expect(result).to.deep.equal({});
      expect(testIamPermissionsStub).to.not.have.been.called;
    });

    it("should keep explicit custom service accounts and not reset to default when unenrolling from declarative security", async () => {
      const eCustom: backend.Endpoint = {
        ...ENDPOINT,
        id: "custom",
        serviceAccount: "custom-sa@project.iam.gserviceaccount.com",
      };
      const eManaged: backend.Endpoint = {
        ...ENDPOINT,
        id: "managed",
        serviceAccount: "firebase-fn-123@project.iam.gserviceaccount.com",
      };
      const want = backend.merge(backend.of(eCustom), backend.of(eManaged));

      const have = backend.merge(
        backend.of({
          ...eCustom,
          serviceAccount: "firebase-fn-123@project.iam.gserviceaccount.com",
          labels: { "firebase-declarative-security-etag": "salt-etag" },
        }),
        backend.of({
          ...eManaged,
          serviceAccount: "firebase-fn-123@project.iam.gserviceaccount.com",
          labels: { "firebase-declarative-security-etag": "salt-etag" },
        }),
      );

      await prepare.discoverSecurityDetails("default", want, have, "project");

      expect(eCustom.serviceAccount).to.equal("custom-sa@project.iam.gserviceaccount.com");
      expect(eManaged.serviceAccount).to.be.null;
    });

    it("should throw error if user combines custom SA and declarative security", async () => {
      const e: backend.Endpoint = {
        ...ENDPOINT,
        serviceAccount: "custom-sa@project.iam.gserviceaccount.com",
      };
      const want = backend.of(e);
      want.requiredRoles = ["roles/viewer"];
      const have = backend.empty();

      await expect(
        prepare.discoverSecurityDetails("default", want, have, "project"),
      ).to.be.rejectedWith(
        FirebaseError,
        /Cannot use explicit custom service accounts on functions while using declarative security/,
      );
    });

    it("should throw error if user lacks IAM operator permissions", async () => {
      testIamPermissionsStub.resolves({
        passed: false,
        missing: ["iam.serviceAccounts.create"],
      });
      const e: backend.Endpoint = {
        ...ENDPOINT,
      };
      const want = backend.of(e);
      want.requiredRoles = ["roles/viewer"];
      const have = backend.empty();

      await expect(prepare.discoverSecurityDetails("default", want, have, "project")).to.be
        .rejected;
    });

    it("should throw error if attempting to enroll during a partially filtered deploy", async () => {
      const e: backend.Endpoint = {
        ...ENDPOINT,
      };
      const want = backend.of(e);
      want.requiredRoles = ["roles/viewer"];
      const have = backend.empty();

      await expect(
        prepare.discoverSecurityDetails("default", want, have, "project", [
          { codebase: "default", idChunks: ["myFunc"] },
        ]),
      ).to.be.rejectedWith(
        FirebaseError,
        /To ensure a whole codebase is migrated cleanly, you may not deploy only part of a codebase when opting into or out of declarative security/,
      );
    });

    it("should throw error if attempting to unenroll during a partially filtered deploy", async () => {
      const e: backend.Endpoint = {
        ...ENDPOINT,
        serviceAccount: "firebase-fn-123@project.iam.gserviceaccount.com",
        labels: {
          "firebase-declarative-security-etag": "salt-etag",
        },
      };
      const want = backend.of(e);
      const have = backend.of({
        ...e,
        labels: { ...e.labels },
      });

      await expect(
        prepare.discoverSecurityDetails("default", want, have, "project", [
          { codebase: "default", idChunks: ["myFunc"] },
        ]),
      ).to.be.rejectedWith(
        FirebaseError,
        /To ensure a whole codebase is migrated cleanly, you may not deploy only part of a codebase when opting into or out of declarative security/,
      );
    });

    describe("API enablement checks", () => {
      it("should throw actionable error when both iam and cloudresourcemanager APIs are disabled", async () => {
        checkApiStub.resolves(false);

        const e: backend.Endpoint = { ...ENDPOINT };
        const want = backend.of(e);
        want.requiredRoles = ["roles/viewer"];
        const have = backend.empty();

        let error: FirebaseError | undefined;
        try {
          await prepare.discoverSecurityDetails("default", want, have, "test-project");
        } catch (err) {
          if (err instanceof FirebaseError) {
            error = err;
          }
        }

        expect(error).to.be.instanceOf(FirebaseError);
        expect(error?.message).to.include("iam.googleapis.com");
        expect(error?.message).to.include("cloudresourcemanager.googleapis.com");
        expect(error?.message).to.include(
          "gcloud services enable iam.googleapis.com cloudresourcemanager.googleapis.com --project test-project",
        );
        expect(testIamPermissionsStub).to.not.have.been.called;
      });

      it("should throw actionable error when only iam API is disabled", async () => {
        checkApiStub.withArgs("test-project", "iam.googleapis.com").resolves(false);

        const e: backend.Endpoint = { ...ENDPOINT };
        const want = backend.of(e);
        want.requiredRoles = ["roles/viewer"];
        const have = backend.empty();

        let error: FirebaseError | undefined;
        try {
          await prepare.discoverSecurityDetails("default", want, have, "test-project");
        } catch (err) {
          if (err instanceof FirebaseError) {
            error = err;
          }
        }

        expect(error).to.be.instanceOf(FirebaseError);
        expect(error?.message).to.include("iam.googleapis.com");
        expect(error?.message).to.not.include("cloudresourcemanager.googleapis.com");
        expect(error?.message).to.include(
          "gcloud services enable iam.googleapis.com --project test-project",
        );
      });

      it("should throw actionable error when only cloudresourcemanager API is disabled", async () => {
        checkApiStub
          .withArgs("test-project", "cloudresourcemanager.googleapis.com")
          .resolves(false);

        const e: backend.Endpoint = { ...ENDPOINT };
        const want = backend.of(e);
        want.requiredRoles = ["roles/viewer"];
        const have = backend.empty();

        let error: FirebaseError | undefined;
        try {
          await prepare.discoverSecurityDetails("default", want, have, "test-project");
        } catch (err) {
          if (err instanceof FirebaseError) {
            error = err;
          }
        }

        expect(error).to.be.instanceOf(FirebaseError);
        expect(error?.message).to.include("cloudresourcemanager.googleapis.com");
        expect(error?.message).to.not.include("iam.googleapis.com");
        expect(error?.message).to.include(
          "gcloud services enable cloudresourcemanager.googleapis.com --project test-project",
        );
      });

      it("should not check security APIs when codebase does not use declarative security", async () => {
        const e: backend.Endpoint = { ...ENDPOINT };
        const want = backend.of(e);
        const have = backend.empty();

        await prepare.discoverSecurityDetails("default", want, have, "test-project");

        expect(checkApiStub).to.not.have.been.calledWith("test-project", "iam.googleapis.com");
        expect(checkApiStub).to.not.have.been.calledWith(
          "test-project",
          "cloudresourcemanager.googleapis.com",
        );
      });

      it("should not block deployment if caller lacks permission to check API enablement", async () => {
        checkApiStub.rejects(
          new FirebaseError("HTTP Error: 403, PERMISSION_DENIED on serviceusage.services.get", {
            status: 403,
          }),
        );

        const e: backend.Endpoint = { ...ENDPOINT };
        const want = backend.of(e);
        want.requiredRoles = ["roles/viewer"];
        const have = backend.empty();

        const result = await prepare.discoverSecurityDetails("default", want, have, "test-project");
        expect(result.managedSA).to.equal("firebase-fn-123@test-project.iam.gserviceaccount.com");
      });

      it("should rethrow unexpected non-permission errors when checking API enablement", async () => {
        checkApiStub.rejects(new Error("Network timeout"));

        const e: backend.Endpoint = { ...ENDPOINT };
        const want = backend.of(e);
        want.requiredRoles = ["roles/viewer"];
        const have = backend.empty();

        await expect(
          prepare.discoverSecurityDetails("default", want, have, "test-project"),
        ).to.be.rejectedWith(Error, "Network timeout");
      });

      it("should not block unenrollment even if security APIs are disabled", async () => {
        checkApiStub.resolves(false);

        const e: backend.Endpoint = {
          ...ENDPOINT,
          serviceAccount: "firebase-fn-123@project.iam.gserviceaccount.com",
          labels: {
            "firebase-declarative-security-etag": "salt-etag",
          },
        };
        const want = backend.of(e);
        const have = backend.of({
          ...e,
          labels: { ...e.labels },
        });

        const result = await prepare.discoverSecurityDetails("default", want, have, "project");
        expect(result.existingManagedSA).to.equal(
          "firebase-fn-123@project.iam.gserviceaccount.com",
        );
        expect(e.serviceAccount).to.be.null;
      });
    });
  });

  describe("writeResolvedSecretRefs gating", () => {
    let sandbox: sinon.SinonSandbox;
    let writeResolvedSecretRefsStub: sinon.SinonStub;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      sandbox.stub(ensureApiEnabled, "ensure").resolves();
      sandbox.stub(ensureApiEnabled, "check").resolves(false);
      sandbox.stub(ensure, "cloudBuildEnabled").resolves();
      sandbox.stub(functionsConfig, "getFirebaseConfig").resolves({ projectId: "test-project" });
      sandbox.stub(backend, "existingBackend").resolves(backend.empty());
      sandbox.stub(backend, "checkAvailability").resolves();
      sandbox.stub(runtimes, "getRuntimeDelegate").resolves({
        language: "nodejs",
        runtime: latest("nodejs"),
        bin: "node",
        validate: sandbox.stub().resolves(),
        build: sandbox.stub().resolves(),
        watch: sandbox.stub().resolves(() => Promise.resolve()),
        discoverBuild: sandbox.stub().resolves(build.empty()),
      });
      sandbox.stub(functionsEnv, "loadUserEnvs").returns({});
      sandbox.stub(functionsEnv, "writeResolvedParams");
      writeResolvedSecretRefsStub = sandbox.stub(functionsEnv, "writeResolvedSecretRefs");
      sandbox.stub(functionsEnv, "hasUserEnvs").returns(false);
      sandbox.stub(build, "resolveBackend").resolves({
        backend: backend.empty(),
        envs: {},
        secretRefs: { MY_SECRET: "MY_SECRET:latest" },
      });
    });

    afterEach(() => {
      experiments.setEnabled("secretEnvParams", null);
      experiments.setEnabled("writeDefaultSecretBindings", null);
      sandbox.restore();
    });

    function createDeployOptions(): Options {
      return {
        project: "test-project",
        projectNumber: "123456789",
        config: {
          src: {
            functions: [{ source: "functions", codebase: "default" }],
          },
          path: (p: string) => `/mock/project/${p}`,
          projectDir: "/mock/project",
        },
      } as unknown as Options;
    }

    it("writes resolved secret refs when both secretEnvParams and writeDefaultSecretBindings are enabled", async () => {
      experiments.setEnabled("secretEnvParams", true);
      experiments.setEnabled("writeDefaultSecretBindings", true);

      await prepare.prepare({} as args.Context, createDeployOptions(), {} as args.Payload);

      expect(writeResolvedSecretRefsStub).to.have.been.calledOnceWith(
        { MY_SECRET: "MY_SECRET:latest" },
        {},
        sinon.match.object,
      );
    });

    it("does not write resolved secret refs when writeDefaultSecretBindings is disabled", async () => {
      experiments.setEnabled("secretEnvParams", true);
      experiments.setEnabled("writeDefaultSecretBindings", false);

      await prepare.prepare({} as args.Context, createDeployOptions(), {} as args.Payload);

      expect(writeResolvedSecretRefsStub).to.not.have.been.called;
    });

    it("does not write resolved secret refs when secretEnvParams is disabled", async () => {
      experiments.setEnabled("secretEnvParams", false);
      experiments.setEnabled("writeDefaultSecretBindings", true);

      await prepare.prepare({} as args.Context, createDeployOptions(), {} as args.Payload);

      expect(writeResolvedSecretRefsStub).to.not.have.been.called;
    });
  });

  describe("Genkit Monitoring roles for declarative security", () => {
    let sandbox: sinon.SinonSandbox;
    let ensureGenkitMonitoringRolesStub: sinon.SinonStub;
    const managedSA = "firebase-fn-123@test-project.iam.gserviceaccount.com";

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      sandbox.stub(ensureApiEnabled, "ensure").resolves();
      sandbox.stub(ensureApiEnabled, "check").resolves(false);
      sandbox.stub(ensure, "cloudBuildEnabled").resolves();
      sandbox.stub(ensure, "checkDeclarativeSecurityApisEnabled").resolves();
      sandbox.stub(functionsConfig, "getFirebaseConfig").resolves({ projectId: "test-project" });
      sandbox.stub(backend, "existingBackend").resolves(backend.empty());
      sandbox.stub(backend, "checkAvailability").resolves();
      sandbox.stub(runtimes, "getRuntimeDelegate").resolves({
        language: "nodejs",
        runtime: latest("nodejs"),
        bin: "node",
        validate: sandbox.stub().resolves(),
        build: sandbox.stub().resolves(),
        watch: sandbox.stub().resolves(() => Promise.resolve()),
        discoverBuild: sandbox.stub().resolves(build.empty()),
      });
      sandbox.stub(functionsEnv, "loadUserEnvs").returns({});
      sandbox.stub(functionsEnv, "writeResolvedParams");
      sandbox.stub(functionsEnv, "hasUserEnvs").returns(false);
      sandbox.stub(iam, "generateManagedServiceAccountName").resolves("firebase-fn-123");
      sandbox.stub(iam, "testIamPermissions").resolves({ passed: true, allowed: [], missing: [] });
      sandbox.stub(checkIam, "ensureServiceAgentRoles").resolves();
      sandbox.stub(prepareFunctionsUpload, "prepareFunctionsUpload").resolves(undefined);
      sandbox.stub(serviceusage, "generateServiceIdentity").resolves();
      ensureGenkitMonitoringRolesStub = sandbox
        .stub(checkIam, "ensureGenkitMonitoringRoles")
        .resolves();
      const want = backend.of({
        ...ENDPOINT_BASE,
        id: "genkitFn",
        entryPoint: "genkitFn",
        callableTrigger: { genkitAction: "action" },
      });
      want.requiredRoles = ["roles/viewer"];
      sandbox.stub(build, "resolveBackend").resolves({
        backend: want,
        envs: {},
        secretRefs: {},
      });
    });

    afterEach(() => {
      sandbox.restore();
    });

    it("passes the managed service account it will create to ensureGenkitMonitoringRoles", async () => {
      const options = {
        project: "test-project",
        projectNumber: "123456789",
        config: {
          src: { functions: [{ source: "functions", codebase: "default" }] },
          path: (p: string) => `/mock/project/${p}`,
          projectDir: "/mock/project",
        },
      } as unknown as Options;
      const payload = {} as args.Payload;

      await prepare.prepare({} as args.Context, options, payload);

      expect(payload.functions?.default.managedSA).to.equal(managedSA);
      expect(ensureGenkitMonitoringRolesStub).to.have.been.calledOnce;
      expect(ensureGenkitMonitoringRolesStub.firstCall.args[5]).to.deep.equal([managedSA]);
    });

    it("passes no accounts to create to ensureGenkitMonitoringRoles when the managed service account exists", async () => {
      (backend.existingBackend as sinon.SinonStub).resolves(
        backend.of({
          ...ENDPOINT,
          id: "existingFn",
          entryPoint: "existingFn",
          codebase: "default",
          serviceAccount: managedSA,
          labels: {
            [prepare.DECLARATIVE_SECURITY_ETAG_LABEL]: iam.computeRolesEtag(["roles/viewer"]),
          },
        }),
      );
      const options = {
        project: "test-project",
        projectNumber: "123456789",
        config: {
          src: { functions: [{ source: "functions", codebase: "default" }] },
          path: (p: string) => `/mock/project/${p}`,
          projectDir: "/mock/project",
        },
      } as unknown as Options;
      const payload = {} as args.Payload;

      await prepare.prepare({} as args.Context, options, payload);

      expect(payload.functions?.default.existingManagedSA).to.equal(managedSA);
      expect(ensureGenkitMonitoringRolesStub).to.have.been.calledOnce;
      expect(ensureGenkitMonitoringRolesStub.firstCall.args[5]).to.deep.equal([]);
    });

    for (const dryRun of [false, true]) {
      it(`${dryRun ? "does not pass" : "passes"} an existing managed service account whose roles change to ensureGenkitMonitoringRoles${dryRun ? " on a dry run" : ""}`, async () => {
        (backend.existingBackend as sinon.SinonStub).resolves(
          backend.of({
            ...ENDPOINT,
            id: "existingFn",
            entryPoint: "existingFn",
            codebase: "default",
            serviceAccount: managedSA,
            labels: {
              [prepare.DECLARATIVE_SECURITY_ETAG_LABEL]: iam.computeRolesEtag(["roles/editor"]),
            },
          }),
        );
        sandbox.stub(resourcemanager, "getServiceAccountRoles").resolves(["roles/editor"]);
        const options = {
          project: "test-project",
          projectNumber: "123456789",
          dryRun,
          config: {
            src: { functions: [{ source: "functions", codebase: "default" }] },
            path: (p: string) => `/mock/project/${p}`,
            projectDir: "/mock/project",
          },
        } as unknown as Options;
        const payload = {} as args.Payload;

        await prepare.prepare({} as args.Context, options, payload);

        expect(payload.functions?.default.haveRoles).to.deep.equal(["roles/editor"]);
        expect(ensureGenkitMonitoringRolesStub).to.have.been.calledOnce;
        expect(ensureGenkitMonitoringRolesStub.firstCall.args[5]).to.deep.equal(
          dryRun ? [] : [managedSA],
        );
      });
    }
  });

  describe("resolved param values", () => {
    let sandbox: sinon.SinonSandbox;
    let writeResolvedParamsStub: sinon.SinonStub;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      sandbox.stub(ensureApiEnabled, "ensure").resolves();
      sandbox.stub(ensureApiEnabled, "check").resolves(false);
      sandbox.stub(ensure, "cloudBuildEnabled").resolves();
      sandbox.stub(functionsConfig, "getFirebaseConfig").resolves({ projectId: "test-project" });
      sandbox.stub(backend, "existingBackend").resolves(backend.empty());
      sandbox.stub(backend, "checkAvailability").resolves();
      sandbox.stub(runtimes, "getRuntimeDelegate").resolves({
        language: "nodejs",
        runtime: latest("nodejs"),
        bin: "node",
        validate: sandbox.stub().resolves(),
        build: sandbox.stub().resolves(),
        watch: sandbox.stub().resolves(() => Promise.resolve()),
        discoverBuild: sandbox.stub().resolves(build.empty()),
      });
      sandbox.stub(functionsEnv, "loadUserEnvs").returns({});
      writeResolvedParamsStub = sandbox.stub(functionsEnv, "writeResolvedParams");
      sandbox.stub(functionsEnv, "hasUserEnvs").returns(false);
      sandbox.stub(build, "resolveBackend").resolves({
        backend: backend.empty(),
        envs: {
          GREETING: new params.ParamValue("hello", false, { string: true }),
          MESSAGE: new params.ParamValue("", false, { string: true }),
        },
        secretRefs: {},
      });
    });

    afterEach(() => {
      sandbox.restore();
    });

    function createDeployOptions(nonInteractive: boolean): Options {
      return {
        project: "test-project",
        projectNumber: "123456789",
        nonInteractive,
        config: {
          src: {
            functions: [{ source: "functions", codebase: "default" }],
          },
          path: (p: string) => `/mock/project/${p}`,
          projectDir: "/mock/project",
        },
      } as unknown as Options;
    }

    it("writes resolved params to a dotenv file in interactive mode", async () => {
      await prepare.prepare({} as args.Context, createDeployOptions(false), {} as args.Payload);

      expect(writeResolvedParamsStub).to.have.been.calledOnce;
    });

    it("does not write resolved params to a dotenv file in non-interactive mode", async () => {
      await prepare.prepare({} as args.Context, createDeployOptions(true), {} as args.Payload);

      expect(writeResolvedParamsStub).to.not.have.been.called;
    });

    it("sets resolved params, including empty strings, as environment variables", async () => {
      const payload = {} as args.Payload;

      await prepare.prepare({} as args.Context, createDeployOptions(true), payload);

      expect(payload.functions?.default.wantBackend.environmentVariables).to.include({
        GREETING: "hello",
        MESSAGE: "",
      });
    });
  });
});
