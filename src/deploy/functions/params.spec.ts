import * as chai from "chai";
import * as sinon from "sinon";

import * as prompt from "../../prompt";
import * as params from "./params";
import * as secretManager from "../../gcp/secretManager";
import { FirebaseError } from "../../error";
import * as utils from "../../utils";
import * as experiments from "../../experiments";
import { logger } from "../../logger";
import { buildFromV1Alpha1 } from "./runtimes/discovery/v1alpha1";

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
    ];
    const userEnv: Record<string, params.ParamValue> = {
      foo: new params.ParamValue("bar", false, { string: true, number: false, boolean: false }),
      bar: new params.ParamValue("24", false, { string: false, number: true, boolean: false }),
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

  describe("in non-interactive mode", () => {
    function resolveDefaults(
      paramsToResolve: params.Param[],
      userEnvs: Record<string, params.ParamValue> = {},
    ): ReturnType<typeof params.resolveParams> {
      return params.resolveParams({
        params: paramsToResolve,
        firebaseConfig: fakeConfig,
        userEnvs,
        codebase: "default",
        nonInteractive: true,
      });
    }

    it("resolves params with defaults without prompting", async () => {
      const paramsToResolve: params.Param[] = [
        { name: "GREETING", default: "hello", type: "string", input: { text: {} } },
        { name: "ENABLED", default: false, type: "boolean" },
        { name: "RETRIES", default: 3, type: "int" },
        { name: "REGIONS", default: ["us-central1", "europe-west1"], type: "list" },
        { name: "PROJECT", default: "{{ params.PROJECT_ID }}", type: "string" },
      ];

      const { paramValues } = await resolveDefaults(paramsToResolve);

      expect(input).to.not.have.been.called;
      expect(paramValues.GREETING).to.deep.equal(
        new params.ParamValue("hello", false, { string: true }),
      );
      expect(paramValues.ENABLED).to.deep.equal(
        new params.ParamValue("false", false, { boolean: true }),
      );
      expect(paramValues.RETRIES).to.deep.equal(
        new params.ParamValue("3", false, { number: true }),
      );
      expect(paramValues.REGIONS).to.deep.equal(
        params.ParamValue.fromList(["us-central1", "europe-west1"]),
      );
      expect(paramValues.PROJECT).to.deep.equal(
        new params.ParamValue(fakeConfig.projectId, false, { string: true }),
      );
    });

    it("prefers a dotenv value over the default", async () => {
      const { paramValues } = await resolveDefaults(
        [{ name: "GREETING", default: "hello", type: "string" }],
        { GREETING: new params.ParamValue("hi", false, { string: true }) },
      );

      expect(paramValues.GREETING).to.deep.equal(
        new params.ParamValue("hi", false, { string: true }),
      );
    });

    it("preserves an empty string, zero, and false when they are valid defaults", async () => {
      const { paramValues } = await resolveDefaults([
        { name: "MESSAGE", default: "", type: "string" },
        {
          name: "COUNT",
          default: 0,
          type: "int",
          input: { select: { options: [{ value: 0 }, { value: 1 }] } },
        },
        {
          name: "ENABLED",
          default: false,
          type: "boolean",
          input: { select: { options: [{ value: true }, { value: false }] } },
        },
      ]);

      expect(paramValues.MESSAGE.asString()).to.equal("");
      expect(paramValues.COUNT.toString()).to.equal("0");
      expect(paramValues.ENABLED.toString()).to.equal("false");
    });

    for (const [type, label] of [
      ["int", "an integer"],
      ["list", "a list"],
    ] as const) {
      it(`rejects an empty string as ${label} default`, async () => {
        await expect(
          resolveDefaults([{ name: "INVALID_DEFAULT", type, default: "" }]),
        ).to.be.rejectedWith(
          FirebaseError,
          /Parameter INVALID_DEFAULT has default value .* of wrong type/,
        );
      });
    }

    it("reports a null default from the build manifest as missing", async () => {
      const build = buildFromV1Alpha1(
        { endpoints: {}, params: [{ name: "REGIONS", type: "list", default: null }] },
        fakeConfig.projectId,
        "us-central1",
        "nodejs22",
      );

      await expect(resolveDefaults(build.params)).to.be.rejectedWith(
        FirebaseError,
        /no value for the following environment variables: REGIONS\n/,
      );
    });

    it("rejects an integer default that resolves to NaN", async () => {
      await expect(
        resolveDefaults(
          [
            { name: "CONFIGURED_COUNT", type: "int" },
            { name: "RETRIES", type: "int", default: "{{ params.CONFIGURED_COUNT }}" },
          ],
          { CONFIGURED_COUNT: new params.ParamValue("many", false, { number: true }) },
        ),
      ).to.be.rejectedWith(FirebaseError, /Parameter RETRIES has default value NaN of wrong type/);
    });

    it("validates and serializes a text list default with its custom delimiter", async () => {
      const { paramValues } = await resolveDefaults([
        {
          name: "REGIONS",
          type: "list",
          default: ["us", "eu"],
          delimiter: "|",
          input: { text: { validationRegex: "^us\\|eu$", nonEmpty: true } },
        },
      ]);

      expect(paramValues.REGIONS.toString()).to.equal("us|eu");
      expect(paramValues.REGIONS.asList()).to.deep.equal(["us", "eu"]);
    });

    it("rejects an empty multi-select default when a selection is required", async () => {
      await expect(
        resolveDefaults([
          {
            name: "REGIONS",
            type: "list",
            default: [],
            input: { multiSelect: { options: [{ value: "us" }], nonEmpty: true } },
          },
        ]),
      ).to.be.rejectedWith(FirebaseError, /REGIONS is empty, but a value is required/);
    });

    it("rejects a select default outside the available options", async () => {
      await expect(
        resolveDefaults(
          [
            { name: "CONFIGURED_REGION", type: "string" },
            {
              name: "REGION",
              type: "string",
              default: "{{ params.CONFIGURED_REGION }}",
              input: { select: { options: [{ value: "us" }] } },
            },
          ],
          { CONFIGURED_REGION: new params.ParamValue("eu", false, { string: true }) },
        ),
      ).to.be.rejectedWith(FirebaseError, /default value for REGION is not among its options/);
    });

    it("rejects a multi-select default with an unavailable option", async () => {
      await expect(
        resolveDefaults([
          {
            name: "REGIONS",
            type: "list",
            default: ["us", "eu"],
            input: { multiSelect: { options: [{ value: "us" }] } },
          },
        ]),
      ).to.be.rejectedWith(FirebaseError, /default value for REGIONS contains an invalid option/);
    });

    it("reports a missing param before resolving a default that refers to it", async () => {
      const paramsToResolve: params.Param[] = [
        { name: "API_HOST", type: "string" },
        { name: "URL", type: "string", default: "{{ params.API_HOST }}" },
      ];

      await expect(resolveDefaults(paramsToResolve)).to.be.rejectedWith(
        FirebaseError,
        /no value for the following environment variables: API_HOST\n/,
      );
    });

    it("rejects a default that fails its validationRegex", async () => {
      const paramsToResolve: params.Param[] = [
        {
          name: "REGION",
          type: "string",
          default: "mars-central1",
          input: {
            text: { validationRegex: "^us-", validationErrorMessage: "Region must be in the US" },
          },
        },
      ];

      await expect(resolveDefaults(paramsToResolve)).to.be.rejectedWith(
        FirebaseError,
        /REGION is not valid: Region must be in the US/,
      );
    });

    it("ends the generated validationRegex message before the remediation hint", async () => {
      await expect(
        resolveDefaults([
          {
            name: "REGION",
            type: "string",
            default: "mars-central1",
            input: { text: { validationRegex: "^us-" } },
          },
        ]),
      ).to.be.rejectedWith(
        FirebaseError,
        /REGION is not valid: "mars-central1" does not match \^us-\. Set a value in a dotenv file/,
      );
    });

    it("rejects an empty default for a nonEmpty param", async () => {
      const paramsToResolve: params.Param[] = [
        { name: "GREETING", type: "string", default: "", input: { text: { nonEmpty: true } } },
      ];

      await expect(resolveDefaults(paramsToResolve)).to.be.rejectedWith(
        FirebaseError,
        /GREETING is empty, but a value is required/,
      );
    });

    it("accepts a default that passes its validationRegex", async () => {
      const { paramValues } = await resolveDefaults([
        {
          name: "REGION",
          type: "string",
          default: "us-central1",
          input: { text: { validationRegex: "^us-" } },
        },
      ]);

      expect(paramValues.REGION).to.deep.equal(
        new params.ParamValue("us-central1", false, { string: true }),
      );
    });

    it("only reports the params that have no default", async () => {
      const paramsToResolve: params.Param[] = [
        { name: "GREETING", default: "hello", type: "string" },
        { name: "API_HOST", type: "string" },
      ];

      await expect(resolveDefaults(paramsToResolve)).to.be.rejectedWith(
        FirebaseError,
        /no value for the following environment variables: API_HOST\n/,
      );
      expect(input).to.not.have.been.called;
    });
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

describe("ParamValue.asList()", () => {
  describe("basic usage", () => {
    it("should parse JSON-style array with double quotes", () => {
      const paramValue = new params.ParamValue('["1", "2", "3"]', false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["1", "2", "3"]);
    });

    it("should split comma-separated values", () => {
      const paramValue = new params.ParamValue("a,b,c", false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["a", "b", "c"]);
    });

    it("should handle empty array", () => {
      const paramValue = new params.ParamValue("[]", false, { list: true });
      expect(paramValue.asList()).to.deep.equal([]);
    });

    it("should handle a single value", () => {
      const paramValue = new params.ParamValue("foo", false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["foo"]);
    });

    it("should handle whitespace around values", () => {
      const paramValue = new params.ParamValue(" a , b , c ", false, { list: true });
      expect(paramValue.asList()).to.deep.equal([" a ", " b ", " c "]);
    });
  });

  describe("delimiter handling", () => {
    it("should use custom delimiter", () => {
      const paramValue = new params.ParamValue("a;b;c", false, { list: true });
      paramValue.setDelimiter(";");
      expect(paramValue.asList()).to.deep.equal(["a", "b", "c"]);
    });
  });

  describe("robustness", () => {
    it("should handle values with commas inside JSON array", () => {
      const paramValue = new params.ParamValue('["hello, world", "foo, bar"]', false, {
        list: true,
      });
      expect(paramValue.asList()).to.deep.equal(["hello, world", "foo, bar"]);
    });

    it("should fall back to delimiter splitting for malformed JSON", () => {
      const paramValue = new params.ParamValue("[a, b, c]", false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["a", " b", " c"]);
    });

    it("should handle special characters", () => {
      const paramValue = new params.ParamValue('["@#$%", "^&*()"]', false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["@#$%", "^&*()"]);
    });

    it("should work with fromList static method", () => {
      const originalList = ["apple", "banana", "cherry"];
      const paramValue = params.ParamValue.fromList(originalList);
      expect(paramValue.asList()).to.deep.equal(originalList);
    });

    it("should handle square brackets in the middle of the string", () => {
      const paramValue = new params.ParamValue('["]", "[", "]"]', false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["]", "[", "]"]);
    });

    it("should handle quotes, apostrophes, and backticks in the middle of the string", () => {
      const paramValue = new params.ParamValue('["a\\"b", "c`d", "e\'f"]', false, { list: true });
      expect(paramValue.asList()).to.deep.equal(['a"b', "c`d", "e'f"]);
    });

    it("should handle empty string", () => {
      const paramValue = new params.ParamValue("", false, { list: true });
      expect(paramValue.asList()).to.deep.equal([""]);
    });

    it("should handle whitespace-only string", () => {
      const paramValue = new params.ParamValue("   ", false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["   "]);
    });

    it("should handle JSON array with numbers", () => {
      const paramValue = new params.ParamValue("[1, 2, 3]", false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["1", "2", "3"]);
    });

    it("should handle JSON array with booleans", () => {
      const paramValue = new params.ParamValue("[true, false, true]", false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["true", "false", "true"]);
    });

    it("should handle JSON array with nulls", () => {
      const paramValue = new params.ParamValue('["a", null, "b"]', false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["a", "null", "b"]);
    });

    it("should handle trailing delimiter", () => {
      const paramValue = new params.ParamValue("a,b,c,", false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["a", "b", "c", ""]);
    });

    it("should handle leading delimiter", () => {
      const paramValue = new params.ParamValue(",a,b,c", false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["", "a", "b", "c"]);
    });

    it("should handle consecutive delimiters", () => {
      const paramValue = new params.ParamValue("a,,b", false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["a", "", "b"]);
    });

    it("should handle only delimiters", () => {
      const paramValue = new params.ParamValue(",,,", false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["", "", "", ""]);
    });

    it("should handle JSON array with empty strings", () => {
      const paramValue = new params.ParamValue('["", "a", ""]', false, { list: true });
      expect(paramValue.asList()).to.deep.equal(["", "a", ""]);
    });

    it("should handle JSON array with whitespace strings", () => {
      const paramValue = new params.ParamValue('[" ", "a", "  "]', false, { list: true });
      expect(paramValue.asList()).to.deep.equal([" ", "a", "  "]);
    });

    it("should handle JSON array with nested arrays", () => {
      const paramValue = new params.ParamValue('[["a", "b"], ["c"]]', false, { list: true });
      expect(paramValue.asList()).to.deep.equal(['["a","b"]', '["c"]']);
    });

    it("should handle JSON array with objects", () => {
      const paramValue = new params.ParamValue('[{"foo":1}, {"bar":2}]', false, { list: true });
      expect(paramValue.asList()).to.deep.equal(['{"foo":1}', '{"bar":2}']);
    });
  });
});
