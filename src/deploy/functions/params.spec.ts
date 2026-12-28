import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as chai from "chai";
import * as sinon from "sinon";

import * as prompt from "../../prompt";
import * as build from "./build";
import * as params from "./params";
import * as functionsEnv from "../../functions/env";
import * as secretManager from "../../gcp/secretManager";
import { FirebaseError } from "../../error";
import * as utils from "../../utils";
import * as experiments from "../../experiments";
import { logger } from "../../logger";

const expect = chai.expect;
const fakeConfig = {
  locationId: "",
  projectId: "foo",
  storageBucket: "foo.appspot.com",
  databaseURL: "https://foo.firebaseio.com",
};
const expectedInternalParams = {
  DATABASE_URL: new params.ParamValue(fakeConfig.databaseURL, true, {
    string: true,
    boolean: false,
    number: false,
  }),
  GCLOUD_PROJECT: new params.ParamValue(fakeConfig.projectId, true, {
    string: true,
    boolean: false,
    number: false,
  }),
  PROJECT_ID: new params.ParamValue(fakeConfig.projectId, true, {
    string: true,
    boolean: false,
    number: false,
  }),
  STORAGE_BUCKET: new params.ParamValue(fakeConfig.storageBucket, true, {
    string: true,
    boolean: false,
    number: false,
  }),
};

describe("CEL resolution", () => {
  it("can interpolate a provided param into a CEL expression", () => {
    expect(
      params.resolveString("{{ params.foo }} baz", {
        foo: new params.ParamValue("bar", false, { string: true }),
      }),
    ).to.equal("bar baz");
  });

  it("can interpolate multiple params into a CEL expression", () => {
    expect(
      params.resolveString("{{ params.foo }} {{ params.bar }}", {
        foo: new params.ParamValue("asdf", false, { string: true }),
        bar: new params.ParamValue("jkl;", false, { string: true }),
      }),
    ).to.equal("asdf jkl;");
  });

  it("can interpolate a nested ternary into a CEL expression", () => {
    const ternary =
      '{{ params.PROJECT_ID == "xxx" ? "aaa" : params.PROJECT_ID == "yyy" ? "bbb" : "ccc" }}';
    const projectId = {
      PROJECT_ID: new params.ParamValue("yyy", false, { string: true }),
    };
    expect(params.resolveString(`sa-${ternary}@proj.iam`, projectId)).to.equal("sa-bbb@proj.iam");
    expect(
      params.resolveString(`${ternary}/{{ params.REGION }}`, {
        ...projectId,
        REGION: new params.ParamValue("west1", false, { string: true }),
      }),
    ).to.equal("bbb/west1");
  });

  it("throws instead of coercing a param value with the wrong type", () => {
    expect(() =>
      params.resolveString("{{ params.foo }}", {
        foo: new params.ParamValue("0", false, { number: true }),
      }),
    ).to.throw();
    expect(() =>
      params.resolveInt("{{ params.foo }}", {
        foo: new params.ParamValue("asdf", false, { string: true }),
      }),
    ).to.throw();
  });

  it("can't handle non-identity CEL expressions yet", () => {
    expect(() =>
      params.resolveString("{{ params.foo == 0 ? 'asdf' : 'jkl;' }}", {
        foo: new params.ParamValue("0", false, { number: true }),
      }),
    ).to.throw();
  });
});

describe("resolveParams", () => {
  let input: sinon.SinonStub;
  let logBulletStub: sinon.SinonStub;

  let loggerInfoStub: sinon.SinonStub;

  beforeEach(() => {
    input = sinon.stub(prompt, "input");
    logBulletStub = sinon.stub(utils, "logBullet");
    loggerInfoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
    input.restore();
    logBulletStub.restore();
    loggerInfoStub.restore();
  });

  it("always contains the precanned internal param values", async () => {
    const paramsToResolve: params.Param[] = [];
    const userEnv: Record<string, params.ParamValue> = {};
    expect(
      (
        await params.resolveParams({
          params: paramsToResolve,
          firebaseConfig: fakeConfig,
          userEnvs: userEnv,
          codebase: "default",
        })
      ).paramValues,
    ).to.deep.equal(expectedInternalParams);
  });

  it("can pull a literal value out of the dotenvs", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "foo",
        type: "string",
      },
      {
        name: "bar",
        type: "int",
      },
      {
        name: "qux",
        type: "float",
      },
    ];
    const userEnv: Record<string, params.ParamValue> = {
      foo: new params.ParamValue("bar", false, { string: true, number: false, boolean: false }),
      bar: new params.ParamValue("24", false, { string: false, number: true, boolean: false }),
      qux: new params.ParamValue("3.14", false, { string: false, number: true, boolean: false }),
      baz: new params.ParamValue("true", false, { string: false, number: false, boolean: true }),
    };
    expect(
      (
        await params.resolveParams({
          params: paramsToResolve,
          firebaseConfig: fakeConfig,
          userEnvs: userEnv,
          codebase: "default",
        })
      ).paramValues,
    ).to.deep.equal(
      Object.assign(
        {
          foo: new params.ParamValue("bar", false, { string: true, number: false, boolean: false }),
          bar: new params.ParamValue("24", false, { string: false, number: true, boolean: false }),
          qux: new params.ParamValue("3.14", false, {
            string: false,
            number: true,
            boolean: false,
          }),
        },
        expectedInternalParams,
      ),
    );
  });

  it("params from dotenvs override internal params of the same name", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "PROJECT_ID",
        type: "string",
      },
    ];
    const userEnv: Record<string, params.ParamValue> = {
      PROJECT_ID: new params.ParamValue("other_value", false, {
        string: true,
        number: false,
        boolean: false,
      }),
    };
    expect(
      (
        await params.resolveParams({
          params: paramsToResolve,
          firebaseConfig: fakeConfig,
          userEnvs: userEnv,
          codebase: "default",
        })
      ).paramValues,
    ).to.deep.equal({
      DATABASE_URL: new params.ParamValue(fakeConfig.databaseURL, true, {
        string: true,
        boolean: false,
        number: false,
      }),
      GCLOUD_PROJECT: new params.ParamValue(fakeConfig.projectId, true, {
        string: true,
        boolean: false,
        number: false,
      }),
      PROJECT_ID: new params.ParamValue("other_value", false, {
        string: true,
        boolean: false,
        number: false,
      }),
      STORAGE_BUCKET: new params.ParamValue(fakeConfig.storageBucket, true, {
        string: true,
        boolean: false,
        number: false,
      }),
    });
  });

  it("does not create the corresponding internal params if database url/storage bucket are not configured", async () => {
    const paramsToResolve: params.Param[] = [];
    const userEnv: Record<string, params.ParamValue> = {};
    expect(
      (
        await params.resolveParams({
          params: paramsToResolve,
          firebaseConfig: { locationId: "", projectId: "foo", storageBucket: "", databaseURL: "" },
          userEnvs: userEnv,
          codebase: "default",
        })
      ).paramValues,
    ).to.deep.equal({
      GCLOUD_PROJECT: expectedInternalParams.GCLOUD_PROJECT,
      PROJECT_ID: expectedInternalParams.PROJECT_ID,
    });
  });

  it("can use a provided literal", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "foo",
        default: "bar",
        type: "string",
        input: { text: {} },
      },
    ];
    input.resolves("bar");
    expect(
      (
        await params.resolveParams({
          params: paramsToResolve,
          firebaseConfig: fakeConfig,
          userEnvs: {},
          codebase: "default",
        })
      ).paramValues,
    ).to.deep.equal(
      Object.assign(
        {
          foo: new params.ParamValue("bar", false, { string: true }),
        },
        expectedInternalParams,
      ),
    );
  });

  it("can resolve a CEL identity expression", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "foo",
        default: "baz",
        type: "string",
        input: { text: {} },
      },
      {
        name: "bar",
        default: "{{ params.foo }}",
        type: "string",
        input: { text: {} },
      },
    ];
    input.resolves("baz");
    await params.resolveParams({
      params: paramsToResolve,
      firebaseConfig: fakeConfig,
      userEnvs: {},
      codebase: "default",
    });
    expect(input.getCall(1).args[0].default).to.eq("baz");
  });

  it("can resolve a CEL expression containing only identities", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "foo",
        default: "baz",
        type: "string",
        input: { text: {} },
      },
      {
        name: "bar",
        default: "{{ params.foo }}/quox",
        type: "string",
        input: { text: {} },
      },
    ];
    input.resolves("baz");
    await params.resolveParams({
      params: paramsToResolve,
      firebaseConfig: fakeConfig,
      userEnvs: {},
      codebase: "default",
    });
    expect(input.getCall(1).args[0].default).to.eq("baz/quox");
  });

  it("can resolve a CEL expression depending on the internal params", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "foo",
        default: "{{ params.DATABASE_URL }}/quox",
        type: "string",
        input: { text: {} },
      },
      {
        name: "foo",
        default: "projectID: {{ params.GCLOUD_PROJECT }}",
        type: "string",
        input: { text: {} },
      },
      {
        name: "foo",
        default: "http://{{ params.STORAGE_BUCKET }}.storage.googleapis.com/",
        type: "string",
        input: { text: {} },
      },
    ];
    input.resolves("baz");
    await params.resolveParams({
      params: paramsToResolve,
      firebaseConfig: fakeConfig,
      userEnvs: {},
      codebase: "default",
    });
    expect(input.getCall(0).args[0].default).to.eq("https://foo.firebaseio.com/quox");
    expect(input.getCall(1).args[0].default).to.eq("projectID: foo");
    expect(input.getCall(2).args[0].default).to.eq(
      "http://foo.appspot.com.storage.googleapis.com/",
    );
  });

  it("errors when the default is an unresolvable CEL expression", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "bar",
        default: "{{ params.foo }}",
        type: "string",
        input: { text: {} },
      },
    ];
    input.resolves("");
    await expect(
      params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      }),
    ).to.eventually.be.rejected;
  });

  it("errors when the default is a CEL expression that resolves to the wrong type", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "foo",
        default: "22",
        type: "string",
        input: { text: {} },
      },
      {
        name: "bar",
        default: "{{ params.foo }}",
        type: "int",
        input: { text: {} },
      },
    ];
    input.resolves("22");
    await expect(
      params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      }),
    ).to.eventually.be.rejected;
  });

  it("preselects the default values in a multi-select prompt", async () => {
    const checkbox = sinon.stub(prompt, "checkbox").resolves(["b", "c"]);
    try {
      const paramsToResolve: params.Param[] = [
        {
          name: "REGIONS",
          type: "list",
          default: ["b", "c"],
          input: {
            multiSelect: {
              options: [
                { label: "A", value: "a" },
                { label: "B", value: "b" },
                { label: "C", value: "c" },
              ],
            },
          },
        },
      ];
      const resolved = await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      });
      const choices = checkbox.firstCall.args[0].choices as { value: string; checked: boolean }[];
      expect(choices.map((c) => [c.value, c.checked])).to.deep.equal([
        ["a", false],
        ["b", true],
        ["c", true],
      ]);
      expect(resolved.paramValues.REGIONS).to.deep.equal(
        new params.ParamValue("b,c", false, {
          string: false,
          number: false,
          boolean: false,
          list: true,
        }),
      );
    } finally {
      checkbox.restore();
    }
  });

  it("preselects a boolean default in a select prompt", async () => {
    const select = sinon.stub(prompt, "select").resolves("false");
    try {
      const paramsToResolve: params.Param[] = [
        {
          name: "MAKE_PUBLIC",
          type: "boolean",
          default: false,
          input: {
            select: {
              options: [
                { label: "Yes", value: true },
                { label: "No", value: false },
              ],
            },
          },
        },
      ];
      const resolved = await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      });
      expect(select.firstCall.args[0].default).to.equal("false");
      expect(resolved.paramValues.MAKE_PUBLIC).to.deep.equal(
        new params.ParamValue("false", false, { string: false, number: false, boolean: true }),
      );
    } finally {
      select.restore();
    }
  });

  it("preselects an int default in a select prompt", async () => {
    const select = sinon.stub(prompt, "select").resolves("2");
    try {
      const paramsToResolve: params.Param[] = [
        {
          name: "REPLICAS",
          type: "int",
          default: 2,
          input: {
            select: {
              options: [
                { label: "One", value: 1 },
                { label: "Two", value: 2 },
              ],
            },
          },
        },
      ];
      const resolved = await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      });
      expect(select.firstCall.args[0].default).to.equal("2");
      expect(resolved.paramValues.REPLICAS).to.deep.equal(
        new params.ParamValue("2", false, { string: false, number: true, boolean: false }),
      );
    } finally {
      select.restore();
    }
  });

  it("prompts for an int param via text input and validates parsed integer values", async () => {
    const loggerErrorStub = sinon.stub(logger, "error");
    try {
      input.onCall(0).resolves("   ");
      input.onCall(1).resolves("Infinity");
      input.onCall(2).resolves("1e-1");
      input.onCall(3).resolves("1.5");
      input.onCall(4).resolves("1.5e1");
      input.onCall(5).resolves("1.0");

      const resolved = await params.resolveParams({
        params: [
          { name: "COUNT", type: "int" },
          { name: "RETRIES", type: "int" },
        ],
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      });

      expect(input.callCount).to.equal(6);
      expect(input.firstCall.args[0]).to.deep.equal({
        default: undefined,
        message: "Enter an integer value for COUNT:",
      });
      expect(loggerErrorStub.callCount).to.equal(4);
      expect(loggerErrorStub.getCall(0).args[0]).to.equal(
        '"   " could not be converted to a number.',
      );
      expect(loggerErrorStub.getCall(1).args[0]).to.equal(
        '"Infinity" could not be converted to a number.',
      );
      expect(loggerErrorStub.getCall(2).args[0]).to.equal("1e-1 is not an integer value.");
      expect(loggerErrorStub.getCall(3).args[0]).to.equal("1.5 is not an integer value.");
      expect(resolved.paramValues.COUNT).to.deep.equal(
        new params.ParamValue("15", false, { number: true }),
      );
      expect(resolved.paramValues.RETRIES).to.deep.equal(
        new params.ParamValue("1", false, { number: true }),
      );
    } finally {
      loggerErrorStub.restore();
    }
  });

  it("prompts for a float param via text input and retries invalid values", async () => {
    const loggerErrorStub = sinon.stub(logger, "error");
    try {
      input.onCall(0).resolves("not-a-number");
      input.onCall(1).resolves("");
      input.onCall(2).resolves("3.14");

      const paramsToResolve: params.Param[] = [
        {
          name: "RANDOM_FLOAT",
          type: "float",
          default: 1.5,
        },
      ];
      const resolved = await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      });

      expect(input).to.have.been.calledThrice;
      expect(input.firstCall.args[0]).to.deep.equal({
        default: "1.5",
        message: "Enter a float value for RANDOM_FLOAT:",
      });
      expect(loggerErrorStub.firstCall.args[0]).to.include('"not-a-number" could not be converted');
      expect(loggerErrorStub.secondCall.args[0]).to.include('"" could not be converted');
      expect(resolved.paramValues.RANDOM_FLOAT).to.deep.equal(
        new params.ParamValue("3.14", false, { string: false, number: true, boolean: false }),
      );
    } finally {
      loggerErrorStub.restore();
    }
  });

  it("prompts for a defaultless float param in emulator mode, saves to .env.local, and reloads without reprompting", async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "firebase-float-param-"));
    const functionsSource = path.join(projectDir, "functions");
    fs.mkdirSync(functionsSource);
    const userEnvOpt: functionsEnv.UserEnvsOpts = {
      projectId: fakeConfig.projectId,
      projectDir,
      functionsSource,
      isEmulator: true,
    };
    const paramsToResolve: params.Param[] = [{ name: "RANDOM_FLOAT", type: "float" }];
    try {
      input.resolves("0.25");
      const firstUserEnvs = functionsEnv.loadUserEnvs(userEnvOpt);
      expect(firstUserEnvs).to.deep.equal({});

      const first = await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: build.envWithTypes(paramsToResolve, firstUserEnvs),
        codebase: "default",
        isEmulator: true,
      });

      expect(input).to.have.been.calledOnce;
      expect(input.firstCall.args[0]).to.deep.equal({
        default: undefined,
        message: "Enter a float value for RANDOM_FLOAT:",
      });
      expect(first.paramValues.RANDOM_FLOAT).to.deep.equal(
        new params.ParamValue("0.25", false, { number: true }),
      );

      functionsEnv.writeResolvedParams(first.paramValues, firstUserEnvs, userEnvOpt);
      const envLocal = fs.readFileSync(path.join(functionsSource, ".env.local"), "utf-8");
      expect(envLocal).to.include("RANDOM_FLOAT=0.25");

      const reloadedUserEnvs = functionsEnv.loadUserEnvs(userEnvOpt);
      const second = await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: build.envWithTypes(paramsToResolve, reloadedUserEnvs),
        codebase: "default",
        isEmulator: true,
      });

      expect(input).to.have.been.calledOnce;
      expect(second.paramValues.RANDOM_FLOAT.asNumber()).to.equal(0.25);
      expect(second.paramValues.RANDOM_FLOAT.legalNumber).to.be.true;
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("preselects a float default in a select prompt", async () => {
    const select = sinon.stub(prompt, "select").resolves("0.5");
    try {
      const paramsToResolve: params.Param[] = [
        {
          name: "SAMPLE_RATE",
          type: "float",
          default: 0.5,
          input: {
            select: {
              options: [
                { label: "Half", value: 0.5 },
                { label: "Full", value: 1.0 },
              ],
            },
          },
        },
      ];
      const resolved = await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      });
      expect(select.firstCall.args[0].default).to.equal("0.5");
      expect(resolved.paramValues.SAMPLE_RATE).to.deep.equal(
        new params.ParamValue("0.5", false, { string: false, number: true, boolean: false }),
      );
    } finally {
      select.restore();
    }
  });

  it("resolves a CEL default expression for a float param", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "USE_HIGH",
        type: "boolean",
        default: true,
      },
      {
        name: "THRESHOLD",
        type: "float",
        default: "{{ params.USE_HIGH ? 2.5 : 0.25 }}",
      },
    ];
    input.onCall(0).resolves("true");
    input.onCall(1).resolves("2.5");

    const resolved = await params.resolveParams({
      params: paramsToResolve,
      firebaseConfig: fakeConfig,
      userEnvs: {},
      codebase: "default",
    });

    expect(input.getCall(1).args[0].default).to.equal("2.5");
    expect(resolved.paramValues.THRESHOLD).to.deep.equal(
      new params.ParamValue("2.5", false, { string: false, number: true, boolean: false }),
    );
  });

  it("errors when an int param has a CEL float default", async () => {
    input.resolves("1.5");
    const paramsToResolve: params.Param[] = [
      {
        name: "FLOAT_PARAM",
        type: "float",
        default: 1.5,
      },
      {
        name: "INT_PARAM",
        type: "int",
        default: "{{ params.FLOAT_PARAM }}",
      },
    ];
    await expect(
      params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      }),
    ).to.eventually.be.rejectedWith(FirebaseError, /has default value 1\.5 of wrong type/);
  });

  it("errors when a float param uses a resource selector input", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "BAD_FLOAT",
        type: "float",
        input: { resource: { type: "storage.googleapis.com/Bucket" } },
      },
    ];
    await expect(
      params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      }),
    ).to.eventually.be.rejectedWith(
      FirebaseError,
      /Numeric params cannot have Cloud Resource selector inputs/,
    );
  });

  it("does not throw in non-interactive mode if secret exists in cloud", async () => {
    const paramsToResolve: params.Param[] = [{ name: "MY_SECRET", type: "secret" }];
    const getSecretMetadataStub = sinon.stub(secretManager, "getSecretMetadata").resolves({
      secret: { name: "MY_SECRET", projectId: "foo", labels: {}, replication: {} },
      secretVersion: { versionId: "1", state: "ENABLED", secret: {} as any },
    });

    await expect(
      params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
        nonInteractive: true,
      }),
    ).to.be.fulfilled;

    getSecretMetadataStub.restore();
  });

  it("throws in non-interactive mode if secret is missing in cloud", async () => {
    const paramsToResolve: params.Param[] = [{ name: "MY_SECRET", type: "secret" }];
    const getSecretMetadataStub = sinon.stub(secretManager, "getSecretMetadata").resolves({
      secret: undefined,
    });

    await expect(
      params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
        nonInteractive: true,
      }),
    ).to.be.rejectedWith(FirebaseError, /In non-interactive mode but have no value for the secret/);

    getSecretMetadataStub.restore();
  });

  it("never calls ensureSecret if running in the emulator", async () => {
    const paramsToResolve: params.Param[] = [{ name: "MY_SECRET", type: "secret" }];
    const getSecretMetadataSpy = sinon.spy(secretManager, "getSecretMetadata");

    await params.resolveParams({
      params: paramsToResolve,
      firebaseConfig: fakeConfig,
      userEnvs: {},
      codebase: "default",
      isEmulator: true,
    });
    expect(getSecretMetadataSpy.called).to.be.false;

    getSecretMetadataSpy.restore();
  });

  it("should print a header when prompting for a codebase", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "foo",
        type: "string",
        input: { text: {} },
      },
    ];
    input.resolves("bar");
    await params.resolveParams({
      params: paramsToResolve,
      firebaseConfig: fakeConfig,
      userEnvs: {},
      codebase: "my-codebase",
    });
    expect(
      loggerInfoStub.calledWith(sinon.match(/Prompting for parameters for codebase.*my-codebase/)),
    ).to.be.true;
  });

  it("should log bold label and description when description is present", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "foo",
        label: "Foo Label",
        description: "A helpful description",
        type: "string",
        input: { text: {} },
      },
    ];
    input.resolves("bar");
    await params.resolveParams({
      params: paramsToResolve,
      firebaseConfig: fakeConfig,
      userEnvs: {},
      codebase: "my-codebase",
    });
    expect(loggerInfoStub.calledWith(sinon.match(/Foo Label.*A helpful description/))).to.be.true;
    expect(input).to.have.been.calledWith(
      sinon.match({ message: "Enter a string value for Foo Label:" }),
    );
  });

  it("should log empty newline and prompt without description when description is absent", async () => {
    const paramsToResolve: params.Param[] = [
      {
        name: "foo",
        type: "string",
        input: { text: {} },
      },
    ];
    input.resolves("bar");
    await params.resolveParams({
      params: paramsToResolve,
      firebaseConfig: fakeConfig,
      userEnvs: {},
      codebase: "my-codebase",
    });
    expect(loggerInfoStub.calledWith("")).to.be.true;
    expect(input).to.have.been.calledWith(
      sinon.match({ message: "Enter a string value for foo:" }),
    );
  });

  it("should pass clear text instructions to select", async () => {
    const selectStub = sinon.stub(prompt, "select").resolves("opt1");
    const paramsToResolve: params.Param[] = [
      {
        name: "choice",
        type: "string",
        input: {
          select: {
            options: [{ label: "Option 1", value: "opt1" }],
          },
        },
      },
    ];
    try {
      await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "my-codebase",
      });
      expect(selectStub.firstCall.args[0].message).to.eq("Select a value for choice:");
      expect(selectStub.firstCall.args[0].instructions).to.eq(
        "(Use arrow keys to navigate, and Enter to confirm your choice)",
      );
    } finally {
      selectStub.restore();
    }
  });

  it("should pass clear text instructions to checkbox for multi-select", async () => {
    const checkboxStub = sinon.stub(prompt, "checkbox").resolves(["opt1"]);
    const paramsToResolve: params.Param[] = [
      {
        name: "choices",
        type: "list",
        input: {
          multiSelect: {
            options: [{ label: "Option 1", value: "opt1" }],
          },
        },
      },
    ];
    try {
      await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "my-codebase",
      });
      expect(checkboxStub.firstCall.args[0].message).to.eq("Select values for choices:");
      expect(checkboxStub.firstCall.args[0].instructions).to.eq(
        "(Press Space to select, and Enter to confirm your choices)",
      );
    } finally {
      checkboxStub.restore();
    }
  });

  it("should log bold label, description, and notice, and prompt for secret value", async () => {
    const passwordStub = sinon.stub(prompt, "password").resolves("secret-val");
    const getSecretMetadataStub = sinon.stub(secretManager, "getSecretMetadata").resolves({
      secret: undefined,
    });
    const createSecretStub = sinon.stub(secretManager, "createSecret").resolves();
    const addVersionStub = sinon.stub(secretManager, "addVersion").resolves();
    const paramsToResolve: params.Param[] = [
      {
        name: "API_KEY",
        label: "API Key",
        description: "Key used to authenticate with 3rd party API.",
        type: "secret",
        resourceId: "API_KEY",
      },
    ];
    try {
      await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "my-codebase",
      });
      expect(
        loggerInfoStub.calledWith(
          sinon.match(/API Key.*Key used to authenticate.*Cloud Secret Manager/),
        ),
      ).to.be.true;
      expect(passwordStub).to.have.been.calledWith(
        sinon.match({ message: "Enter a value for API Key:" }),
      );
    } finally {
      passwordStub.restore();
      getSecretMetadataStub.restore();
      createSecretStub.restore();
      addVersionStub.restore();
    }
  });

  it("validates that secret prompt input is not empty", async () => {
    const passwordStub = sinon.stub(prompt, "password").resolves("secret-val");
    const getSecretMetadataStub = sinon.stub(secretManager, "getSecretMetadata").resolves({
      secret: undefined,
    });
    const createSecretStub = sinon.stub(secretManager, "createSecret").resolves();
    const addVersionStub = sinon.stub(secretManager, "addVersion").resolves();

    const paramsToResolve: params.Param[] = [
      {
        name: "API_KEY",
        label: "API Key",
        description: "Key used to authenticate with 3rd party API.",
        type: "secret",
        resourceId: "API_KEY",
      },
    ];

    try {
      await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "my-codebase",
      });

      // 1. Verify password prompt was called once
      expect(passwordStub).to.have.been.calledOnce;

      // 2. Verify the validate contract directly (both empty and valid cases)
      const opts = passwordStub.firstCall.args[0];
      expect(opts.validate).to.be.a("function");
      expect(opts.validate!("")).to.equal("Secrets cannot have an empty value.");
      expect(opts.validate!("secret-val")).to.be.true;

      // 3. Verify downstream Secret Manager propagation
      expect(createSecretStub).to.have.been.calledOnceWith("foo", "API_KEY", sinon.match.any);
      expect(addVersionStub).to.have.been.calledOnceWith("foo", "API_KEY", "secret-val");
    } finally {
      passwordStub.restore();
      getSecretMetadataStub.restore();
      createSecretStub.restore();
      addVersionStub.restore();
    }
  });

  it("logs Onetime existing secret reference message only when both secretEnvParams and writeDefaultSecretBindings are enabled", async () => {
    const paramsToResolve: params.Param[] = [{ name: "MY_SECRET", type: "secret" }];
    const mockSecret = { name: "MY_SECRET", projectId: "foo", labels: {}, replication: {} };
    const getSecretMetadataStub = sinon.stub(secretManager, "getSecretMetadata").resolves({
      secret: mockSecret,
      secretVersion: { versionId: "1", state: "ENABLED", secret: mockSecret },
    });

    try {
      experiments.setEnabled("secretEnvParams", true);
      experiments.setEnabled("writeDefaultSecretBindings", true);

      await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      });
      expect(
        loggerInfoStub.calledWith(
          sinon.match(/Onetime.*storing a reference to existing secret MY_SECRET=MY_SECRET:latest/),
        ),
      ).to.be.true;

      loggerInfoStub.resetHistory();
      experiments.setEnabled("secretEnvParams", true);
      experiments.setEnabled("writeDefaultSecretBindings", false);

      await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      });
      expect(
        loggerInfoStub.calledWith(
          sinon.match(/Onetime.*storing a reference to existing secret MY_SECRET=MY_SECRET:latest/),
        ),
      ).to.be.false;

      loggerInfoStub.resetHistory();
      experiments.setEnabled("secretEnvParams", false);
      experiments.setEnabled("writeDefaultSecretBindings", true);

      await params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs: {},
        codebase: "default",
      });
      expect(
        loggerInfoStub.calledWith(
          sinon.match(/Onetime.*storing a reference to existing secret MY_SECRET=MY_SECRET:latest/),
        ),
      ).to.be.false;
    } finally {
      experiments.setEnabled("secretEnvParams", null);
      experiments.setEnabled("writeDefaultSecretBindings", null);
      getSecretMetadataStub.restore();
    }
  });
});
