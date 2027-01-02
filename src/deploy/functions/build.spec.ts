import { expect } from "chai";
import * as sinon from "sinon";
import * as build from "./build";
import { ParamValue, Param } from "./params";
import { FirebaseError } from "../../error";
import * as projects from "../../management/projects";
import * as secretManager from "../../gcp/secretManager";

describe("parseSecretRef", () => {
  it("can parse short form secrets", () => {
    expect(build.parseSecretRef("foo")).to.deep.equal({ secretId: "foo" });
    expect(build.parseSecretRef("foo:11")).to.deep.equal({ secretId: "foo", version: "11" });
    expect(build.parseSecretRef("foo:latest")).to.deep.equal({
      secretId: "foo",
      version: "latest",
    });
    expect(build.parseSecretRef("foo:golden")).to.deep.equal({
      secretId: "foo",
      version: "golden",
    });
    expect(build.parseSecretRef("gcp-allows-numbers-1234:labels_allow_underscores")).to.deep.equal({
      secretId: "gcp-allows-numbers-1234",
      version: "labels_allow_underscores",
    });
  });

  it("can parse long form secrets", () => {
    expect(build.parseSecretRef("projects/my-project-1234/secrets/foo")).to.deep.equal({
      projectId: "my-project-1234",
      secretId: "foo",
    });
    expect(build.parseSecretRef("projects/my-project-1234/secrets/foo:1")).to.deep.equal({
      projectId: "my-project-1234",
      secretId: "foo",
      version: "1",
    });
    expect(
      build.parseSecretRef("projects/my-project-1234/secrets/foo/versions/latest"),
    ).to.deep.equal({ projectId: "my-project-1234", secretId: "foo", version: "latest" });
    expect(build.parseSecretRef("projects/725885452845/secrets/foo/versions/1")).to.deep.equal({
      projectId: "725885452845",
      secretId: "foo",
      version: "1",
    });
  });

  it("errors on bad formats", () => {
    expect(() => {
      build.parseSecretRef("");
    }).to.throw(FirebaseError, /Unknown format/);
    expect(() => {
      build.parseSecretRef("b@d:characters");
    }).to.throw(FirebaseError, /Unknown format/);
    expect(() => {
      build.parseSecretRef("nested:version:delimiters");
    }).to.throw(FirebaseError, /Unknown format/);
    expect(() => {
      build.parseSecretRef(
        "projects/my-project-1234/secrets/foo/versions/latest/versions/laterest",
      );
    }).to.throw(FirebaseError, /Unknown format/);

    expect(() => {
      build.parseSecretRef("foo@4");
    }).to.throw(FirebaseError, /Malformed secret/);
    expect(() => {
      build.parseSecretRef("projects/my-project-1234/secrets/foo#latest");
    }).to.throw(FirebaseError, /Malformed secret/);
  });
});

describe("toBackend", () => {
  it("populates backend info from Build", () => {
    const desiredBuild: build.Build = build.of({
      func: {
        platform: "gcfv1",
        region: ["us-central1"],
        project: "project",
        runtime: "nodejs16",
        entryPoint: "func",
        maxInstances: 42,
        minInstances: 1,
        serviceAccount: "service-account-1@",
        vpc: {
          connector: "projects/project/locations/region/connectors/connector",
          egressSettings: "PRIVATE_RANGES_ONLY",
        },
        ingressSettings: "ALLOW_ALL",
        labels: {
          test: "testing",
        },
        httpsTrigger: {
          invoker: ["public"],
        },
      },
    });
    const backend = build.toBackend(desiredBuild, {});
    expect(Object.keys(backend.endpoints).length).to.equal(1);
    const endpointDef = Object.values(backend.endpoints)[0];
    expect(endpointDef).to.not.equal(undefined);
    if (endpointDef) {
      expect(endpointDef.func.id).to.equal("func");
      expect(endpointDef.func.project).to.equal("project");
      expect(endpointDef.func.region).to.equal("us-central1");
      expect(
        "httpsTrigger" in endpointDef.func
          ? endpointDef.func.httpsTrigger.invoker
            ? endpointDef.func.httpsTrigger.invoker[0]
            : ""
          : "",
      ).to.equal("public");
    }
  });

  it("defaults region to REGION_TBD if not specified", () => {
    const desiredBuild: build.Build = build.of({
      func: {
        platform: "gcfv1",
        project: "project",
        runtime: "nodejs16",
        entryPoint: "func",
        httpsTrigger: {},
      },
    });
    const backend = build.toBackend(desiredBuild, {});
    expect(Object.keys(backend.endpoints).length).to.equal(1);
    const endpointDef = Object.values(backend.endpoints)[0];
    if (endpointDef) {
      expect(endpointDef.func.region).to.equal(build.REGION_TBD);
    }
  });

  it("doesn't populate if omit is set on the build", () => {
    const desiredBuild: build.Build = build.of({
      func: {
        omit: true,
        platform: "gcfv1",
        region: ["us-central1"],
        project: "project",
        runtime: "nodejs16",
        entryPoint: "func",
        maxInstances: 42,
        minInstances: 1,
        serviceAccount: "service-account-1@",
        vpc: {
          connector: "projects/project/locations/region/connectors/connector",
          egressSettings: "PRIVATE_RANGES_ONLY",
        },
        ingressSettings: "ALLOW_ALL",
        labels: {
          test: "testing",
        },
        httpsTrigger: {
          invoker: ["public"],
        },
      },
    });
    const backend = build.toBackend(desiredBuild, {});
    expect(Object.keys(backend.endpoints).length).to.equal(0);
  });

  it("populates multiple specified https invokers correctly", () => {
    const desiredBuild: build.Build = build.of({
      func: {
        platform: "gcfv1",
        region: ["us-central1"],
        project: "project",
        runtime: "nodejs16",
        entryPoint: "func",
        maxInstances: 42,
        minInstances: 1,
        serviceAccount: "service-account-1@",
        vpc: {
          connector: "projects/project/locations/region/connectors/connector",
          egressSettings: "PRIVATE_RANGES_ONLY",
        },
        ingressSettings: "ALLOW_ALL",
        labels: {
          test: "testing",
        },
        httpsTrigger: {
          invoker: ["service-account-1@", "service-account-2@"],
        },
      },
    });
    const backend = build.toBackend(desiredBuild, {});
    expect(Object.keys(backend.endpoints).length).to.equal(1);
    const endpointDef = Object.values(backend.endpoints)[0];
    expect(endpointDef).to.not.equal(undefined);
    if (endpointDef) {
      expect(endpointDef.func.id).to.equal("func");
      expect(endpointDef.func.project).to.equal("project");
      expect(endpointDef.func.region).to.equal("us-central1");
      expect(
        "httpsTrigger" in endpointDef.func ? endpointDef.func.httpsTrigger.invoker : [],
      ).to.have.members(["service-account-1@", "service-account-2@"]);
    }
  });

  it("populates multiple specified data connect https invokers correctly", () => {
    const desiredBuild: build.Build = build.of({
      func: {
        platform: "gcfv2",
        region: ["us-central1"],
        project: "project",
        runtime: "nodejs16",
        entryPoint: "func",
        maxInstances: 42,
        minInstances: 1,
        serviceAccount: "service-account-1@",
        vpc: {
          connector: "projects/project/locations/region/connectors/connector",
          egressSettings: "PRIVATE_RANGES_ONLY",
        },
        ingressSettings: "ALLOW_ALL",
        labels: {
          test: "testing",
        },
        dataConnectGraphqlTrigger: {
          invoker: ["service-account-1@", "service-account-2@"],
        },
      },
    });
    const backend = build.toBackend(desiredBuild, {});
    expect(Object.keys(backend.endpoints).length).to.equal(1);
    const endpointDef = Object.values(backend.endpoints)[0];
    expect(endpointDef).to.not.equal(undefined);
    if (endpointDef) {
      expect(endpointDef.func.id).to.equal("func");
      expect(endpointDef.func.project).to.equal("project");
      expect(endpointDef.func.region).to.equal("us-central1");
      expect(
        "dataConnectGraphqlTrigger" in endpointDef.func
          ? endpointDef.func.dataConnectGraphqlTrigger.invoker
          : [],
      ).to.have.members(["service-account-1@", "service-account-2@"]);
    }
  });

  it("populates multiple param values", () => {
    const desiredBuild: build.Build = build.of({
      func: {
        platform: "gcfv2",
        region: ["us-central1"],
        project: "project",
        runtime: "nodejs16",
        entryPoint: "func",
        maxInstances: "{{ params.maxinstances }}",
        minInstances: "{{ params.mininstances }}",
        serviceAccount: "{{ params.serviceaccount }}",
        vpc: {
          connector: "{{ params.connector }}",
          egressSettings: "{{ params.egressSettings }}",
        },
        ingressSettings: "ALLOW_ALL",
        labels: {
          test: "testing",
        },
        httpsTrigger: {
          invoker: ["service-account-2@", "service-account-3@"],
        },
      },
    });
    const backend = build.toBackend(desiredBuild, {
      maxinstances: new ParamValue("42", false, { number: true }),
      mininstances: new ParamValue("1", false, { number: true }),
      serviceaccount: new ParamValue("service-account-1@", false, { string: true }),
      connector: new ParamValue("connector", false, { string: true }),
      egressSettings: new ParamValue("ALL_TRAFFIC", false, { string: true }),
    });
    expect(Object.keys(backend.endpoints).length).to.equal(1);
    const endpointDef = Object.values(backend.endpoints)[0];
    expect(endpointDef).to.not.equal(undefined);
    if (endpointDef) {
      expect(endpointDef.func.id).to.equal("func");
      expect(endpointDef.func.project).to.equal("project");
      expect(endpointDef.func.region).to.equal("us-central1");
      expect(endpointDef.func.maxInstances).to.equal(42);
      expect(endpointDef.func.minInstances).to.equal(1);
      expect(endpointDef.func.serviceAccount).to.equal("service-account-1@");
      expect(
        "httpsTrigger" in endpointDef.func ? endpointDef.func.httpsTrigger.invoker : [],
      ).to.have.members(["service-account-2@", "service-account-3@"]);
      expect(endpointDef.func.vpc?.connector).to.equal(
        "projects/project/locations/us-central1/connectors/connector",
      );
      expect(endpointDef.func.vpc?.egressSettings).to.equal("ALL_TRAFFIC");
    }
  });

  it("populates networkInterfaces from param values", () => {
    const desiredBuild: build.Build = build.of({
      func: {
        platform: "gcfv2",
        region: ["us-central1"],
        project: "project",
        runtime: "nodejs16",
        entryPoint: "func",
        vpc: {
          networkInterfaces: [
            {
              network: "{{ params.NETWORK }}",
              subnetwork: "{{ params.SUBNETWORK }}",
              tags: ["{{ params.TAG }}"],
            },
          ],
          egressSettings: "ALL_TRAFFIC",
        },
        httpsTrigger: {},
      },
    });
    const backendResult = build.toBackend(desiredBuild, {
      NETWORK: new ParamValue("my-network", false, { string: true }),
      SUBNETWORK: new ParamValue("my-subnetwork", false, { string: true }),
      TAG: new ParamValue("my-tag", false, { string: true }),
    });
    expect(Object.keys(backendResult.endpoints).length).to.equal(1);
    const endpointDef = Object.values(backendResult.endpoints)[0];
    expect(endpointDef).to.not.equal(undefined);
    if (endpointDef) {
      expect(endpointDef.func.vpc?.networkInterfaces).to.deep.equal([
        { network: "my-network", subnetwork: "my-subnetwork", tags: ["my-tag"] },
      ]);
      expect(endpointDef.func.vpc?.egressSettings).to.equal("ALL_TRAFFIC");
    }
  });

  it("enforces enum correctness for VPC egress settings", () => {
    const desiredBuild: build.Build = build.of({
      func: {
        platform: "gcfv2",
        region: ["us-central1"],
        project: "project",
        runtime: "nodejs16",
        entryPoint: "func",
        vpc: {
          connector: "connector",
          egressSettings: "{{ params.egressSettings }}",
        },
        httpsTrigger: {},
      },
    });
    expect(() => {
      build.toBackend(desiredBuild, {
        egressSettings: new ParamValue("INVALID", false, { string: true }),
      });
    }).to.throw(FirebaseError, /Value "INVALID" is an invalid egress setting./);
  });

  it("can resolve a service account param", () => {
    const desiredBuild: build.Build = build.of({
      func: {
        platform: "gcfv1",
        region: ["us-central1"],
        project: "project",
        runtime: "nodejs16",
        entryPoint: "func",
        maxInstances: 42,
        minInstances: 1,
        serviceAccount: "{{ params.SERVICE_ACCOUNT }}",
        vpc: {
          connector: "projects/project/locations/region/connectors/connector",
          egressSettings: "PRIVATE_RANGES_ONLY",
        },
        ingressSettings: "ALLOW_ALL",
        labels: {
          test: "testing",
        },
        httpsTrigger: {
          invoker: ["public"],
        },
      },
    });
    const env = {
      SERVICE_ACCOUNT: new ParamValue("service-account-1@", false, {
        string: true,
        number: false,
        boolean: false,
      }),
    };

    const backend = build.toBackend(desiredBuild, env);
    const endpointDef = Object.values(backend.endpoints)[0];
    if (endpointDef) {
      expect(endpointDef.func.serviceAccount).to.equal("service-account-1@");
    }
  });
});

describe("envWithType", () => {
  it("converts raw environment variables to params with correct type", () => {
    const params: Param[] = [
      {
        name: "A_STR",
        type: "string",
      },
      {
        name: "AN_INT",
        type: "int",
      },
      {
        name: "A_BOOL",
        type: "boolean",
      },
    ];
    const rawEnvs: Record<string, string> = {
      A_STR: "foo",
      AN_INT: "1",
      A_BOOL: "true",
      NOT_PARAM: "not-a-param",
    };
    const out = build.envWithTypes(params, rawEnvs);

    expect(out).to.include.keys(["A_STR", "AN_INT", "A_BOOL"]);

    expect(out.A_STR.legalString).to.be.true;
    expect(out.A_STR.legalBoolean).to.be.false;
    expect(out.A_STR.legalNumber).to.be.false;
    expect(out.A_STR.legalList).to.be.false;
    expect(out.A_STR.asString()).to.equal("foo");

    expect(out.AN_INT.legalString).to.be.false;
    expect(out.AN_INT.legalBoolean).to.be.false;
    expect(out.AN_INT.legalNumber).to.be.true;
    expect(out.AN_INT.legalList).to.be.false;
    expect(out.AN_INT.asNumber()).to.equal(1);

    expect(out.A_BOOL.legalString).to.be.false;
    expect(out.A_BOOL.legalBoolean).to.be.true;
    expect(out.A_BOOL.legalNumber).to.be.false;
    expect(out.A_BOOL.legalList).to.be.false;
    expect(out.A_BOOL.asBoolean()).to.be.true;
  });

  it("converts raw environment variable for secret param with correct type", () => {
    const params: Param[] = [
      {
        name: "WHOOPS_SECRET",
        type: "secret",
      },
    ];
    const rawEnvs: Record<string, string> = {
      A_STR: "foo",
      WHOOPS_SECRET: "super-secret",
    };
    const out = build.envWithTypes(params, rawEnvs);

    expect(out).to.include.keys(["WHOOPS_SECRET"]);

    expect(out.WHOOPS_SECRET.legalString).to.be.true;
    expect(out.WHOOPS_SECRET.legalBoolean).to.be.false;
    expect(out.WHOOPS_SECRET.legalNumber).to.be.false;
    expect(out.WHOOPS_SECRET.legalList).to.be.false;
    expect(out.WHOOPS_SECRET.asString()).to.equal("super-secret");
  });
});

describe("applyEnvSecretBindingsToBuild", () => {
  let sandbox: sinon.SinonSandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("throws an error if the secret explicitly references a different project ID", async () => {
    const testBuild: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
        },
      },
      params: [],
      requiredAPIs: [],
    };
    const testSecretRefs: Record<string, build.ParsedSecretRef> = {
      foo: {
        projectId: "other-project",
        secretId: "bar",
      },
    };
    await expect(build.applyEnvSecretBindingsToBuild(testBuild, testSecretRefs)).to.be.rejectedWith(
      FirebaseError,
      /unsupported cross-project secret/,
    );
  });

  it("merges resourceID and version fields into the SecretParam", async () => {
    const testBuild: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
          secretEnvironmentVariables: [
            {
              key: "foo",
              secret: "foo",
              projectId: "test-project",
            },
          ],
        },
      },
      params: [{ type: "secret", name: "FOO" }],
      requiredAPIs: [],
    };
    const testSecretRefs: Record<string, build.ParsedSecretRef> = {
      FOO: {
        projectId: "test-project",
        secretId: "bar",
        version: "2",
      },
    };
    await build.applyEnvSecretBindingsToBuild(testBuild, testSecretRefs);
    expect(testBuild.params).to.deep.equal([
      {
        type: "secret",
        name: "FOO",
        resourceId: "bar",
        version: "2",
        inLocalEnvironment: true,
      },
    ]);
  });

  it("converts numeric project numbers to project IDs and allows same-project secret references", async () => {
    const getProjectStub = sandbox.stub(projects, "getProject").resolves({
      projectId: "test-project",
      projectNumber: "725885452845",
      lifecycleState: "ACTIVE",
      name: "projects/test-project",
      createTime: "2026-01-01T00:00:00Z",
      parent: { type: "organization", id: "123" },
    });
    const testBuild: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
          secretEnvironmentVariables: [
            {
              key: "foo",
              secret: "foo",
              projectId: "test-project",
            },
          ],
        },
      },
      params: [{ type: "secret", name: "FOO" }],
      requiredAPIs: [],
    };
    const testSecretRefs: Record<string, build.ParsedSecretRef> = {
      FOO: {
        projectId: "725885452845",
        secretId: "bar",
        version: "1",
      },
    };
    await build.applyEnvSecretBindingsToBuild(testBuild, testSecretRefs);
    expect(getProjectStub).to.have.been.calledOnceWithExactly("725885452845");
    expect(testBuild.params).to.deep.equal([
      {
        type: "secret",
        name: "FOO",
        resourceId: "bar",
        version: "1",
        inLocalEnvironment: true,
      },
    ]);
  });

  it("throws an error if a numeric project number resolves to a different project ID", async () => {
    const getProjectStub = sandbox.stub(projects, "getProject").resolves({
      projectId: "other-project",
      projectNumber: "725885452845",
      lifecycleState: "ACTIVE",
      name: "projects/other-project",
      createTime: "2026-01-01T00:00:00Z",
      parent: { type: "organization", id: "123" },
    });
    const testBuild: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
        },
      },
      params: [],
      requiredAPIs: [],
    };
    const testSecretRefs: Record<string, build.ParsedSecretRef> = {
      foo: {
        projectId: "725885452845",
        secretId: "bar",
      },
    };
    await expect(build.applyEnvSecretBindingsToBuild(testBuild, testSecretRefs)).to.be.rejectedWith(
      FirebaseError,
      "Secret binding foo referenced unsupported cross-project secret in 'other-project'",
    );
    expect(getProjectStub).to.have.been.calledOnceWithExactly("725885452845");
  });

  it("is case-insensitive when matching SecretParam name and .env file key", async () => {
    const testBuild: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
          secretEnvironmentVariables: [
            {
              key: "foo",
              secret: "foo",
              projectId: "test-project",
            },
          ],
        },
      },
      params: [{ type: "secret", name: "foo" }],
      requiredAPIs: [],
    };
    const testSecretRefs: Record<string, build.ParsedSecretRef> = {
      FOO: {
        projectId: "test-project",
        secretId: "bar",
        version: "2",
      },
    };
    await build.applyEnvSecretBindingsToBuild(testBuild, testSecretRefs);
    expect(testBuild.params).to.deep.equal([
      {
        type: "secret",
        name: "foo",
        resourceId: "bar",
        version: "2",
        inLocalEnvironment: true,
      },
    ]);
  });

  it("should not add the referenced secret to secretEnvironmentVariables if not present", async () => {
    const testBuildEmpty: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
        },
      },
      params: [],
      requiredAPIs: [],
    };
    const testBuildDifferent: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
          secretEnvironmentVariables: [
            {
              key: "baz",
              secret: "baz",
              projectId: "test-project",
            },
          ],
        },
      },
      params: [],
      requiredAPIs: [],
    };
    const testSecretRefs: Record<string, build.ParsedSecretRef> = {
      foo: {
        projectId: "test-project",
        secretId: "bar",
      },
    };
    await build.applyEnvSecretBindingsToBuild(testBuildEmpty, testSecretRefs);
    expect(testBuildEmpty.endpoints["func"].secretEnvironmentVariables).to.be.undefined;
    await build.applyEnvSecretBindingsToBuild(testBuildDifferent, testSecretRefs);
    expect(testBuildDifferent.endpoints["func"].secretEnvironmentVariables).to.deep.equal([
      {
        key: "baz",
        secret: "baz",
        projectId: "test-project",
      },
    ]);
  });

  it("should override a secret in secretEnvironmentVariables with the .env reference with the same key", async () => {
    const testBuild: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
          secretEnvironmentVariables: [
            {
              key: "foo",
              secret: "foo",
              projectId: "test-project",
            },
          ],
        },
      },
      params: [],
      requiredAPIs: [],
    };
    const testSecretRefs: Record<string, build.ParsedSecretRef> = {
      foo: {
        projectId: "test-project",
        secretId: "bar",
      },
    };
    await build.applyEnvSecretBindingsToBuild(testBuild, testSecretRefs);
    expect(testBuild.endpoints["func"].secretEnvironmentVariables).to.deep.equal([
      {
        key: "foo",
        secret: "bar",
        projectId: "test-project",
      },
    ]);
  });

  it("should override a secret in secretEnvironmentVariables with the .env reference/version with the same key", async () => {
    const testBuild: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
          secretEnvironmentVariables: [
            {
              key: "foo",
              secret: "foo",
              projectId: "test-project",
            },
          ],
        },
      },
      params: [],
      requiredAPIs: [],
    };
    const testSecretRefs: Record<string, build.ParsedSecretRef> = {
      foo: {
        projectId: "test-project",
        secretId: "bar",
        version: "4",
      },
    };
    await build.applyEnvSecretBindingsToBuild(testBuild, testSecretRefs);
    expect(testBuild.endpoints["func"].secretEnvironmentVariables).to.deep.equal([
      {
        key: "foo",
        secret: "bar",
        projectId: "test-project",
        version: "4",
        allowVersionPinning: true,
      },
    ]);
  });
});

describe("applyKitSecretRefPrefix", () => {
  it("prefixes only the secret params with a kit instance id", () => {
    const testBuild: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
          secretEnvironmentVariables: [
            { key: "API_KEY", secret: "API_KEY", projectId: "test-project" },
            { key: "SMTP_ADDRESS", secret: "SMTP_ADDRESS", projectId: "test-project" },
          ],
        },
      },
      params: [
        { type: "secret", name: "API_KEY" },
        { type: "int", name: "PORT" },
        { type: "secret", name: "SMTP_ADDRESS" },
      ],
      requiredAPIs: [],
    };
    build.applyKitSecretRefPrefix(testBuild, "foo");
    expect(testBuild.params).to.deep.equal([
      { type: "secret", name: "API_KEY", resourceId: "kit-foo-API_KEY" },
      { type: "int", name: "PORT" },
      { type: "secret", name: "SMTP_ADDRESS", resourceId: "kit-foo-SMTP_ADDRESS" },
    ]);
  });

  it("prefixes all of the secretEnvVars", () => {
    const testBuild: build.Build = {
      endpoints: {
        func: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
          secretEnvironmentVariables: [
            { key: "API_KEY", secret: "API_KEY", projectId: "test-project" },
            { key: "SMTP_ADDRESS", secret: "SMTP_ADDRESS", projectId: "test-project" },
          ],
        },
      },
      params: [
        { type: "secret", name: "API_KEY" },
        { type: "int", name: "PORT" },
        { type: "secret", name: "SMTP_ADDRESS" },
      ],
      requiredAPIs: [],
    };
    build.applyKitSecretRefPrefix(testBuild, "foo");
    expect(testBuild.endpoints.func.secretEnvironmentVariables).to.deep.equal([
      { key: "API_KEY", secret: "kit-foo-API_KEY", projectId: "test-project" },
      { key: "SMTP_ADDRESS", secret: "kit-foo-SMTP_ADDRESS", projectId: "test-project" },
    ]);
  });
});

describe("applyEnvSecretBindingsToParams", () => {
  it("merges resourceId and version into matching SecretParams case-insensitively", () => {
    const testParams: Param[] = [
      { type: "secret", name: "foo" },
      { type: "string", name: "other" },
    ];
    const testSecretRefs: Record<string, build.ParsedSecretRef> = {
      FOO: {
        secretId: "bar",
        version: "3",
      },
    };
    build.applyEnvSecretBindingsToParams(testParams, testSecretRefs);
    expect(testParams).to.deep.equal([
      {
        type: "secret",
        name: "foo",
        resourceId: "bar",
        version: "3",
        inLocalEnvironment: true,
      },
      {
        type: "string",
        name: "other",
      },
    ]);
  });
});

describe("applyEndpointPrefix", () => {
  const createTestBuild = (): build.Build => ({
    endpoints: {
      func1: {
        region: "us-central1",
        project: "test-project",
        platform: "gcfv2",
        runtime: "nodejs18",
        entryPoint: "func1",
        httpsTrigger: {},
      },
      func2: {
        region: "us-west1",
        project: "test-project",
        platform: "gcfv1",
        runtime: "nodejs16",
        entryPoint: "func2",
        httpsTrigger: {},
      },
    },
    params: [],
    requiredAPIs: [],
  });

  it("should update endpoint keys with prefix", () => {
    const testBuild = createTestBuild();
    build.applyEndpointPrefix(testBuild, "test");
    expect(Object.keys(testBuild.endpoints).sort()).to.deep.equal(["test-func1", "test-func2"]);
    expect(testBuild.endpoints["test-func1"].entryPoint).to.equal("func1");
    expect(testBuild.endpoints["test-func2"].entryPoint).to.equal("func2");
  });

  it("should do nothing for an empty prefix", () => {
    const testBuild = createTestBuild();
    build.applyEndpointPrefix(testBuild, "");
    expect(Object.keys(testBuild.endpoints).sort()).to.deep.equal(["func1", "func2"]);
  });

  it("throws if combined function id exceeds 63 characters", () => {
    const longId = "a".repeat(34); // with 30-char prefix + dash = 65 total
    const testBuild: build.Build = build.of({
      [longId]: {
        region: "us-central1",
        project: "test-project",
        platform: "gcfv2",
        runtime: "nodejs18",
        entryPoint: longId,
        httpsTrigger: {},
      },
    });
    const longPrefix = "p".repeat(30);
    expect(() => build.applyEndpointPrefix(testBuild, longPrefix)).to.throw(
      /exceeds 63 characters/,
    );
  });

  it("throws if prefix makes function id invalid (must start with a letter)", () => {
    const testBuild: build.Build = build.of({
      func: {
        region: "us-central1",
        project: "test-project",
        platform: "gcfv2",
        runtime: "nodejs18",
        entryPoint: "func",
        httpsTrigger: {},
      },
    });
    expect(() => build.applyEndpointPrefix(testBuild, "1abc")).to.throw(
      /Function names must start with a letter/,
    );
  });

  it("should prefix target functions in lifecycleHooks", () => {
    const testBuild: build.Build = {
      endpoints: {
        func1: {
          region: "us-central1",
          project: "test-project",
          platform: "gcfv2",
          runtime: "nodejs18",
          entryPoint: "func1",
          httpsTrigger: {},
        },
      },
      params: [],
      requiredAPIs: [],
      lifecycleHooks: {
        afterFirstDeploy: {
          task: {
            function: "func1",
            body: { foo: "bar" },
          },
        },
        afterRedeploy: {
          call: {
            function: "func1",
          },
        },
      },
    };

    build.applyEndpointPrefix(testBuild, "staging");

    expect(testBuild.lifecycleHooks).to.deep.equal({
      afterFirstDeploy: {
        task: {
          function: "staging-func1",
          body: { foo: "bar" },
        },
      },
      afterRedeploy: {
        call: {
          function: "staging-func1",
        },
      },
    });
  });
});

describe("resolveBackend", () => {
  it("resolves parameters and executes resolveRegions hook before generating backend", async () => {
    const testBuild = build.of({
      myFunc: {
        platform: "gcfv2",
        entryPoint: "myFunc",
        runtime: "nodejs16",
        project: "test-project",
        region: [build.REGION_TBD],
        httpsTrigger: {},
        vpc: {
          connector: "my-connector",
        },
      },
    });

    let hookCalled = false;
    let hookParamValues: Record<string, ParamValue> | undefined;

    const result = await build.resolveBackend({
      build: testBuild,
      firebaseConfig: { projectId: "test-project" },
      userEnvs: {},
      codebase: "default",
      isEmulator: false,
      resolveRegions: async (b, paramValues) => {
        hookCalled = true;
        hookParamValues = paramValues;
        b.endpoints["myFunc"].region = ["europe-west1"];
      },
    });

    expect(hookCalled).to.be.true;
    expect(hookParamValues).to.deep.equal({
      PROJECT_ID: new ParamValue("test-project", true, { string: true }),
      GCLOUD_PROJECT: new ParamValue("test-project", true, { string: true }),
    });
    expect(result.backend.endpoints["europe-west1"]["myFunc"]).to.exist;
    expect(result.backend.endpoints["europe-west1"]["myFunc"].region).to.equal("europe-west1");
    expect(result.backend.endpoints["europe-west1"]["myFunc"].vpc?.connector).to.equal(
      "projects/test-project/locations/europe-west1/connectors/my-connector",
    );
  });

  it("only resolves secret params that pass the filter", async () => {
    const usedSecret: secretManager.Secret = {
      name: "USED",
      projectId: "test-project",
      labels: {},
      replication: {},
    };
    const getSecretMetadataStub = sinon.stub(secretManager, "getSecretMetadata").resolves({
      secret: usedSecret,
      secretVersion: { secret: usedSecret, versionId: "latest", state: "ENABLED" },
    });
    const testBuild: build.Build = {
      requiredAPIs: [],
      params: [
        { name: "USED", type: "secret" },
        { name: "UNUSED", type: "secret" },
      ],
      endpoints: {
        used: {
          platform: "gcfv2",
          entryPoint: "used",
          runtime: "nodejs22",
          project: "test-project",
          region: ["us-central1"],
          httpsTrigger: {},
          secretEnvironmentVariables: [{ key: "USED", secret: "USED", projectId: "test-project" }],
        },
      },
    };

    const result = await build.resolveBackend({
      build: testBuild,
      firebaseConfig: { projectId: "test-project" },
      userEnvs: {},
      codebase: "default",
      nonInteractive: true,
      secretParamFilter: (param) => param.name === "USED",
    });

    expect(Object.keys(result.secretRefs)).to.deep.equal(["USED"]);
    expect(getSecretMetadataStub).to.have.been.calledOnce;
    expect(getSecretMetadataStub.firstCall.args[1]).to.equal("USED");
    getSecretMetadataStub.restore();
  });
});
