import * as clc from "colorette";
import { logger } from "../../logger";
import { FirebaseError } from "../../error";
import { checkbox, input, password, select } from "../../prompt";
import { validateJsonSecret } from "../../functions/secrets";
import * as build from "./build";
import { assertExhaustive, partition } from "../../functional";
import * as secretManager from "../../gcp/secretManager";
import { listBuckets } from "../../gcp/storage";
import { isCelExpression, resolveExpression } from "./cel";
import { FirebaseConfig } from "./args";
import { labels as secretLabels } from "../../gcp/secretManager";
import * as experiments from "../../experiments";
import { marked } from "marked";

// A convenience type containing options for Prompt's select
interface ListItem {
  name?: string; // User friendly display name for the option
  value: string; // Value of the option
  checked: boolean; // Whether the option should be checked by default
}

type CEL = build.Expression<string> | build.Expression<number> | build.Expression<boolean>;

function dependenciesCEL(expr: CEL): string[] {
  const deps: string[] = [];
  const paramCapture = /{{ params\.(\w+) }}/g;
  let match: RegExpMatchArray | null;
  while ((match = paramCapture.exec(expr)) != null) {
    deps.push(match[1]);
  }
  return deps;
}

/**
 * Resolves a numeric field in a Build to an an actual numeric value.
 * Fields can be literal or an expression written in a subset of the CEL specification.
 * We support the identity CEL {{ params.FOO }} and equality/ternary operators like
 * {{ params.FOO == "asdf"}} or {{ params.FOO == 24 ? params.BAR : 0 }}
 */
export function resolveInt(
  from: number | build.Expression<number>,
  paramValues: Record<string, ParamValue>,
): number {
  if (typeof from === "number") {
    return from;
  }
  return resolveExpression("number", from, paramValues) as number;
}

/**
 * Resolves a string field in a Build to an an actual string.
 * Fields can be literal or an expression written in a subset of the CEL specification.
 * We support the identity CEL {{ params.FOO }} and ternary operators {{ params.FOO == 24 ? params.BAR : 0 }}.
 * You can also use string-typed CEl expressions as part of an interpolation, region: "us-central-{{ params.ZONE }}"
 */
export function resolveString(
  from: string | build.Expression<string>,
  paramValues: Record<string, ParamValue>,
): string {
  let output = from;
  const celCapture = /{{ .+? }}/g;
  const subExprs = from.match(celCapture);
  if (!subExprs || subExprs.length === 0) {
    return output;
  }
  for (const expr of subExprs) {
    const resolved = resolveExpression("string", expr, paramValues) as string;
    output = output.replace(expr, resolved);
  }
  return output;
}

/**
 * Resolves a FieldList in a Build to an an actual string[] value.
 * FieldLists can be a list of string | Expression<string>, or a single
 * Expression<string[]>.
 */
export function resolveList(
  from: build.ListField,
  paramValues: Record<string, ParamValue>,
): string[] {
  if (!from) {
    return [];
  } else if (Array.isArray(from)) {
    return from.map((entry) => resolveString(entry, paramValues));
  } else if (typeof from === "string") {
    return resolveExpression("string[]", from, paramValues) as string[];
  } else {
    assertExhaustive(from);
  }
}

/**
 * Resolves a boolean field in a Build to an an actual boolean value.
 * Fields can be literal or an expression written in a subset of the CEL specification.
 * We support the identity CEL {{ params.FOO }} and ternary operators {{ params.FOO == 24 ? params.BAR : true }}
 */
export function resolveBoolean(
  from: boolean | build.Expression<boolean>,
  paramValues: Record<string, ParamValue>,
): boolean {
  if (typeof from === "boolean") {
    return from;
  }
  return resolveExpression("boolean", from, paramValues) as boolean;
}

type ParamInput<T> = TextInput<T> | SelectInput<T> | MultiSelectInput | ResourceInput;

type ParamBase<T extends string | number | boolean | string[]> = {
  // name of the param. Will be exposed as an environment variable with this name
  name: string;

  // A human friendly name for the param. Will be used in install/configure flows to describe
  // what param is being updated. If omitted, UX will use the value of "param" instead.
  label?: string;

  // A long description of the parameter's purpose and allowed values. If omitted, UX will not
  // provide a description of the parameter
  description?: string;

  // Default value. If not provided, a param must be supplied.
  default?: T | build.Expression<T>;

  // Defines how the CLI will prompt for the value of the param if it's not in .env files
  input?: ParamInput<T>;
};

/**
 * Determines whether an Input field value can be coerced to TextInput.
 */
export function isTextInput<T>(input: ParamInput<T>): input is TextInput<T> {
  return {}.hasOwnProperty.call(input, "text");
}
/**
 * Determines whether an Input field value can be coerced to SelectInput.
 */
export function isSelectInput<T>(input: ParamInput<T>): input is SelectInput<T> {
  return {}.hasOwnProperty.call(input, "select");
}
/**
 * Determines whether an Input field value can be coerced to ResourceInput.
 */
export function isResourceInput<T>(input: ParamInput<T>): input is ResourceInput {
  return {}.hasOwnProperty.call(input, "resource");
}
/**
 * Determines whether an Input field value can be coerced to MultiSelectInput.
 */
export function isMultiSelectInput<T>(input: ParamInput<T>): input is MultiSelectInput {
  return {}.hasOwnProperty.call(input, "multiSelect");
}

export interface StringParam extends ParamBase<string> {
  type: "string";
}

export interface IntParam extends ParamBase<number> {
  type: "int";
}

export interface BooleanParam extends ParamBase<boolean> {
  type: "boolean";
}

export interface ListParam extends ParamBase<string[]> {
  type: "list";

  delimiter?: string;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- T is a phantom type parameter representing the resolved input value
export interface TextInput<T> {
  text: {
    example?: string;

    // If present, retry the prompt if the user provides a string that does not match this regexp
    validationRegex?: string;
    // The error message to display if validationRegex is missing
    validationErrorMessage?: string;

    // Reject the empty string as valid input.
    nonEmpty?: boolean;
  };
}

interface SelectOptions<T> {
  // Optional human-facing value for this option (e.g. "US Central (Iowa)" instead of value
  // "us-central1")
  label?: string;

  // Actual value of the parameter if this option is selected
  value: T;
}

export interface SelectInput<T> {
  select: {
    options: Array<SelectOptions<T>>;
  };
}

// Future supported resource types will be added to this literal type. Tooling SHOULD fall back
// to text entry if it encounters an unknown ResourceParamType
type ResourceType = "storage.googleapis.com/Bucket" | string;

interface ResourceInput {
  resource: {
    type: ResourceType;
  };
}

interface MultiSelectInput {
  multiSelect: {
    options: Array<SelectOptions<string>>;

    // Reject the empty string as valid input.
    nonEmpty?: boolean;
  };
}

export interface SecretParam {
  type: "secret";

  // name of the param. Will be exposed as an environment variable with this name
  name: string;

  // A human friendly name for the param. Will be used in install/configure flows to describe
  // what param is being updated. If omitted, UX will use the value of "param" instead.
  label?: string;

  // A long description of the parameter's purpose and allowed values. If omitted, UX will not
  // provide a description of the parameter
  description?: string;

  // The format of the secret, e.g. "json"
  format?: string;

  // The resource name of the backing Secret in Cloud Secret Manager.
  // Defaults to `name` if not present.
  resourceId?: string;

  // The version of the backing Secret to use. Can be an index, "latest",
  // or a previously configured version alias. Functions will resolve the version to
  // the current latest version if not present.
  version?: string;

  // Internal use only. Populated with whether or not a corresponding FIREBASE_SECRET_REF_
  // key was found in the local .env files.
  inLocalEnvironment?: boolean;
}

export type Param = StringParam | IntParam | BooleanParam | ListParam | SecretParam;
type RawParamValue = string | number | boolean | string[];
const PARAM_DEFAULT_REMEDIATION =
  "Set a value in a dotenv file or rerun `firebase deploy` interactively.";

export function isSecretParam(param: Param): param is SecretParam {
  return param.type === "secret";
}

/**
 * A type which contains the resolved value of a param, and metadata ensuring
 * that it's used in the correct way:
 * - ParamValues coming from a dotenv file will have all three legal type fields set.
 * - ParamValues coming from prompting a param will have type fields corresponding to
 *   the type of the Param.
 * - ParamValues coming from Cloud Secrets Manager will have a string type field set
 *   and isSecret = true, telling the Build process not to write the value to .env files.
 */
export class ParamValue {
  // Whether this param value can be sensibly interpreted as a string
  legalString: boolean;
  // Whether this param value can be sensibly interpreted as a boolean
  legalBoolean: boolean;
  // Whether this param value can be sensibly interpreted as a number
  legalNumber: boolean;
  // Whether this param value can be sensibly interpreted as a list
  legalList: boolean;
  // What delimiter to use between fields when reading/writing to .env format
  delimiter: string;

  constructor(
    private readonly rawValue: string,
    readonly internal: boolean,
    types: { string?: boolean; boolean?: boolean; number?: boolean; list?: boolean },
  ) {
    this.legalString = types.string || false;
    this.legalBoolean = types.boolean || false;
    this.legalNumber = types.number || false;
    this.legalList = types.list || false;
    this.delimiter = ",";
  }

  static fromList(ls: string[], delimiter = ","): ParamValue {
    const pv = new ParamValue(ls.join(delimiter), false, { list: true });
    pv.setDelimiter(delimiter);
    return pv;
  }

  setDelimiter(delimiter: string) {
    this.delimiter = delimiter;
  }

  // Returns this param's representation as it should be in .env files
  toString(): string {
    return this.rawValue;
  }

  // Returns this param's representatiom as it should be in process.env during runtime
  toSDK(): string {
    return this.legalList ? JSON.stringify(this.asList()) : this.toString();
  }

  asString(): string {
    return this.rawValue;
  }

  asBoolean(): boolean {
    return ["true", "y", "yes", "1"].includes(this.rawValue);
  }

  asList(): string[] {
    let modifiedValue = this.rawValue;

    // Handle something like "["a", "b", "c"]"
    if (modifiedValue.startsWith("[") && modifiedValue.endsWith("]")) {
      try {
        const parsed = JSON.parse(modifiedValue);
        if (Array.isArray(parsed)) {
          // The return type is string[], so we must convert all elements to strings.
          return parsed.map((elem: any) => {
            if (typeof elem === "object") {
              // String(obj) is "[object Object]", JSON.stringify is more useful.
              // Avoid inserting spaces after commas for objects/arrays
              return JSON.stringify(elem);
            }
            return String(elem);
          });
        }
        // It's valid JSON but not an array (e.g. a string literal "foo,bar").
        // Fall through to splitting by delimiter.
      } catch (e) {
        // Malformed JSON, e.g. "[a, b, c]". Remove brackets and fall through.
        modifiedValue = modifiedValue.slice(1, -1);
      }
    }

    // Continue to handle something like "a,b,c"
    return modifiedValue.split(this.delimiter);
  }

  asNumber(): number {
    return +this.rawValue;
  }
}

/**
 * Calls the corresponding resolveX function for the type of a param.
 * To be used when resolving the default value of a param, if CEL.
 * It's an error to call this on a CEL expression that depends on params not already known in the currentEnv.
 */
function resolveDefaultCEL(
  type: string,
  expr: CEL,
  currentEnv: Record<string, ParamValue>,
): RawParamValue {
  const deps = dependenciesCEL(expr);
  const allDepsFound = deps.every((dep) => !!currentEnv[dep]);
  if (!allDepsFound) {
    throw new FirebaseError(
      "Build specified parameter with un-resolvable default value " +
        expr +
        "; dependencies missing.",
    );
  }

  switch (type) {
    case "boolean":
      return resolveBoolean(expr, currentEnv);
    case "string":
      return resolveString(expr, currentEnv);
    case "int":
      return resolveInt(expr, currentEnv);
    case "list":
      return resolveList(expr, currentEnv);
    default:
      throw new FirebaseError(
        "Build specified parameter with default " + expr + " of unsupported type",
      );
  }
}

/**
 * Tests whether a mooted ParamValue literal is of the correct type to be the value for a Param.
 */
function canSatisfyParam(param: Param, value: RawParamValue): boolean {
  if (param.type === "string") {
    return typeof value === "string";
  } else if (param.type === "int") {
    return typeof value === "number" && Number.isInteger(value);
  } else if (param.type === "boolean") {
    return typeof value === "boolean";
  } else if (param.type === "list") {
    return Array.isArray(value);
  } else if (param.type === "secret") {
    return false;
  }
  assertExhaustive(param);
}

export interface ResolveParamOpts {
  params: Param[];
  firebaseConfig: FirebaseConfig;
  userEnvs: Record<string, ParamValue>;
  codebase: string;
  nonInteractive?: boolean;
  isEmulator?: boolean;
}

/**
 * A param defined by the SDK may resolve to:
 * - a reference to a secret in Cloud Secret Manager, which we validate the existence of and prompt for if missing
 * - a literal value of the same type already defined in one of the .env files with key == param name
 * - the value returned by interactively prompting the user
 *   - in non-interactive mode, a param with a default resolves to that default instead (after the same
 *     validation checks), and it is an error for a param to have neither a dotenv value nor a default
 *   - the default value of the prompt comes from the SDK via param.default, which may be a literal value or a CEL expression
 *   - if the default CEL expression is not resolvable--it depends on a param whose value is not yet known--we throw an error
 *   - yes, this means that the same set of params may or may not throw depending on the order the SDK provides them to us in
 *   - after prompting, the resolved value of the param is written to the most specific .env file available
 */
export async function resolveParams(
  opts: ResolveParamOpts,
): Promise<{ paramValues: Record<string, ParamValue>; secretRefs: Record<string, string> }> {
  const {
    params,
    firebaseConfig,
    userEnvs,
    codebase,
    nonInteractive = false,
    isEmulator = false,
  } = opts;
  const paramValues: Record<string, ParamValue> = populateDefaultParams(firebaseConfig);
  const secretRefs: Record<string, string> = {};

  // TODO(vsfan@): should we ever reject param values from .env files based on the appearance of the string?
  const [resolved, outstanding] = partition(params, (param) => {
    return {}.hasOwnProperty.call(userEnvs, param.name);
  });
  for (const param of resolved) {
    paramValues[param.name] = userEnvs[param.name];
  }

  const needPrompt = outstanding.filter(
    (param): param is Exclude<Param, SecretParam> => param.type !== "secret",
  );

  // The functions emulator will handle secrets
  if (!isEmulator) {
    for (const param of outstanding.filter(isSecretParam)) {
      secretRefs[param.name] = await ensureSecret(param, firebaseConfig.projectId, nonInteractive);
    }
  }

  // In non-interactive mode a param with a default resolves to that default;
  // only params without one need a value from a dotenv file. Report those
  // before resolving any default, since a default may depend on one of them.
  if (nonInteractive) {
    const missing = needPrompt.filter((param) => param.default == null);
    if (missing.length > 0) {
      const envNames = missing.map((p) => p.name).join(", ");
      throw new FirebaseError(
        `In non-interactive mode but have no value for the following environment variables: ${envNames}\n` +
          "To continue, either run `firebase deploy` with an interactive terminal, or add values to a dotenv file. " +
          "For information regarding how to use dotenv files, see https://firebase.google.com/docs/functions/config-env",
      );
    }
  } else if (needPrompt.length > 0) {
    logger.info(`Prompting for parameters for codebase ${clc.bold(codebase)}:`);
  }
  for (const param of needPrompt) {
    let paramDefault = param.default ?? undefined;
    if (typeof paramDefault === "string" && isCelExpression(paramDefault)) {
      paramDefault = resolveDefaultCEL(param.type, paramDefault, paramValues);
    }
    if (paramDefault !== undefined && !canSatisfyParam(param, paramDefault)) {
      const remediation = nonInteractive ? `. ${PARAM_DEFAULT_REMEDIATION}` : "";
      throw new FirebaseError(
        `Parameter ${param.name} has default value ${String(paramDefault)} of wrong type${remediation}`,
      );
    }
    if (nonInteractive) {
      if (paramDefault === undefined) {
        throw new FirebaseError(
          `Parameter ${param.name} has no default value. ${PARAM_DEFAULT_REMEDIATION}`,
          { exit: 1 },
        );
      }
      checkNonInteractiveDefault(param, paramDefault);
      const delimiter = param.type === "list" ? param.delimiter : undefined;
      paramValues[param.name] = toParamValue(paramDefault, delimiter);
      continue;
    }
    paramValues[param.name] = await promptParam(param, firebaseConfig.projectId, paramDefault);
  }

  return { paramValues: paramValues, secretRefs: secretRefs };
}

function checkNonInteractiveDefault(
  param: Exclude<Param, SecretParam>,
  resolvedDefault: RawParamValue,
): void {
  const input: ParamInput<RawParamValue> | undefined = param.input;
  if (!input) {
    return;
  }
  if (
    isSelectInput(input) &&
    !input.select.options.some((option) => option.value === resolvedDefault)
  ) {
    throw invalidNonInteractiveDefault(param.name, "is not among its options.");
  }
  if (isMultiSelectInput(input)) {
    if (!Array.isArray(resolvedDefault)) {
      throw invalidNonInteractiveDefault(param.name, "must be a list for a multi-select input.");
    }
    if (input.multiSelect.nonEmpty && resolvedDefault.length === 0) {
      throw invalidNonInteractiveDefault(param.name, "is empty, but a value is required.");
    }
    const options = new Set(input.multiSelect.options.map((option) => option.value));
    if (resolvedDefault.some((value) => !options.has(value))) {
      throw invalidNonInteractiveDefault(param.name, "contains an invalid option.");
    }
    return;
  }
  if (!isTextInput(input)) {
    return;
  }
  const text =
    param.type === "list" && Array.isArray(resolvedDefault)
      ? resolvedDefault.join(param.delimiter || ",")
      : String(resolvedDefault);
  const issue = textInputIssue(text, input.text, input.text.nonEmpty);
  if (issue === "empty") {
    throw invalidNonInteractiveDefault(param.name, "is empty, but a value is required.");
  }
  if (issue) {
    const message = input.text.validationErrorMessage || `"${text}" does not match ${issue.source}`;
    const punctuation = message.endsWith(".") ? "" : ".";
    throw invalidNonInteractiveDefault(param.name, `is not valid: ${message}${punctuation}`);
  }
}

function invalidNonInteractiveDefault(name: string, reason: string): FirebaseError {
  return new FirebaseError(
    `In non-interactive mode, the default value for ${name} ${reason} ${PARAM_DEFAULT_REMEDIATION}`,
  );
}

function toParamValue(value: RawParamValue, delimiter?: string): ParamValue {
  if (Array.isArray(value)) {
    return ParamValue.fromList(value, delimiter);
  }
  return new ParamValue(String(value), false, {
    string: typeof value === "string",
    number: typeof value === "number",
    boolean: typeof value === "boolean",
  });
}

function populateDefaultParams(config: FirebaseConfig): Record<string, ParamValue> {
  const defaultParams: Record<string, ParamValue> = {};
  if (config.databaseURL && config.databaseURL !== "") {
    defaultParams["DATABASE_URL"] = new ParamValue(config.databaseURL, true, {
      string: true,
      boolean: false,
      number: false,
    });
  }
  defaultParams["PROJECT_ID"] = new ParamValue(config.projectId, true, {
    string: true,
    boolean: false,
    number: false,
  });
  defaultParams["GCLOUD_PROJECT"] = new ParamValue(config.projectId, true, {
    string: true,
    boolean: false,
    number: false,
  });
  if (config.storageBucket && config.storageBucket !== "") {
    defaultParams["STORAGE_BUCKET"] = new ParamValue(config.storageBucket, true, {
      string: true,
      boolean: false,
      number: false,
    });
  }
  return defaultParams;
}

/**
 * Handles a SecretParam by checking for the presence of a corresponding secret
 * in Cloud Secrets Manager. Assist the user with secret creation if not present.
 * @return a Functions-formatted reference (e.g "foo:latest") to a Secret
 * resource which has been verified to exist/have just been created
 */
async function ensureSecret(
  secretParam: SecretParam,
  projectId: string,
  nonInteractive?: boolean,
): Promise<string> {
  const resourceId = secretParam.resourceId || secretParam.name;
  const version = secretParam.version || "latest";
  let secretAlreadyExisted = false;

  const metadata = await secretManager.getSecretMetadata(projectId, resourceId, version);
  if (!metadata.secret) {
    if (nonInteractive) {
      throw new FirebaseError(
        `In non-interactive mode but have no value for the secret ${secretParam.name}: ${resourceId}\n\n` +
          "Set this secret before deploying:\n" +
          `\tfirebase functions:secrets:set ${resourceId}${secretParam.format === "json" ? " --format=json --data-file <file.json>" : ""}`,
      );
    }
    const label = secretParam.label || secretParam.name;
    const notice = `The value for this secret will be stored in Cloud Secret Manager (https://cloud.google.com/secret-manager/pricing) as ${resourceId}.`;
    const desc = secretParam.description ? `${secretParam.description} ${notice}` : notice;
    logger.info(`\n${clc.bold(label)}: ${(await marked(desc)).trim()}`);
    const promptMessage = `Enter ${secretParam.format === "json" ? "a JSON value" : "a value"} for ${label}:`;
    const secretValue = await password({
      message: promptMessage,
      validate: (val: string) => (val !== "" ? true : "Secrets cannot have an empty value."),
    });

    if (secretParam.format === "json") {
      validateJsonSecret(secretParam.name, secretValue);
    }
    await secretManager.createSecret(projectId, resourceId, secretLabels());
    await secretManager.addVersion(projectId, resourceId, secretValue);
  } else if (!metadata.secretVersion) {
    throw new FirebaseError(
      `Cloud Secret Manager has no latest version of the secret defined by param ${
        secretParam.label || secretParam.name
      }`,
    );
  } else if (
    metadata.secretVersion.state === "DESTROYED" ||
    metadata.secretVersion.state === "DISABLED"
  ) {
    throw new FirebaseError(
      `Cloud Secret Manager's latest version of secret '${
        secretParam.label || secretParam.name
      } is in illegal state ${metadata.secretVersion.state}`,
    );
  } else {
    secretAlreadyExisted = true;
  }

  const secretRefString = typeof version === "undefined" ? resourceId : `${resourceId}:${version}`;
  if (
    experiments.isEnabled("secretEnvParams") &&
    experiments.isEnabled("writeDefaultSecretBindings")
  ) {
    if (!secretParam.inLocalEnvironment && secretAlreadyExisted) {
      logger.info(
        `Onetime (firebase-tools x.y.z+): storing a reference to existing secret ${secretParam.name}=${secretRefString} in .env files.`,
      );
    }
  }

  return secretRefString;
}

/**
 * Returns the resolved value of a user-defined Functions parameter.
 * Functions params are defined by the output of the Functions SDK, but their value is not set until deploy-time.
 *
 * For most param types, we check the contents of the dotenv files first for a matching key, then interactively prompt the user.
 * In non-interactive mode a param with a default isn't prompted for (see resolveParams); it is an error for a param to
 * have neither a dotenv value nor a default.
 */
async function promptParam(
  param: Param,
  projectId: string,
  resolvedDefault?: RawParamValue,
): Promise<ParamValue> {
  const label = param.label || param.name;
  if (param.description) {
    logger.info(`\n${clc.bold(label)}: ${(await marked(param.description)).trim()}`);
  } else {
    // Provide newline spacing between successive parameter prompts when there is no description to display.
    logger.info("");
  }

  if (param.type === "string") {
    const provided = await promptStringParam(
      param,
      projectId,
      resolvedDefault as string | undefined,
    );
    return toParamValue(provided);
  } else if (param.type === "int") {
    const provided = await promptIntParam(param, resolvedDefault as number | undefined);
    return toParamValue(provided);
  } else if (param.type === "boolean") {
    const provided = await promptBooleanParam(param, resolvedDefault as boolean | undefined);
    return toParamValue(provided);
  } else if (param.type === "list") {
    const provided = await promptList(param, projectId, resolvedDefault as string[] | undefined);
    return toParamValue(provided, param.delimiter);
  } else if (param.type === "secret") {
    throw new FirebaseError(
      `Somehow ended up trying to interactively prompt for secret parameter ${param.name}, which should never happen.`,
    );
  }
  assertExhaustive(param);
}

async function promptList(
  param: ListParam,
  projectId: string,
  resolvedDefault?: string[],
): Promise<string[]> {
  if (!param.input) {
    const defaultToText: TextInput<string> = { text: {} };
    param.input = defaultToText;
  }
  const label = param.label || param.name;

  if (isSelectInput(param.input)) {
    throw new FirebaseError("List params cannot have non-list selector inputs");
  } else if (isMultiSelectInput(param.input)) {
    return promptSelectMultiple<string>(
      `Select values for ${label}:`,
      param.input,
      resolvedDefault,
      param.input.multiSelect.nonEmpty,
      (res: string[]) => res,
    );
  } else if (isTextInput(param.input)) {
    const delimiter = param.delimiter ? param.delimiter : ",";
    return promptText<string[]>(
      `Enter a list of strings (delimiter: ${delimiter}) for ${label}:`,
      param.input,
      resolvedDefault,
      param.input.text.nonEmpty,
      (res: string): string[] => {
        return res.split(delimiter);
      },
    );
  } else if (isResourceInput(param.input)) {
    // N.B: The type system in the SDK currently doesn't allow a ResourceInput to be assigned to a ListParam, so this path is unreachable.
    return promptResourceStrings(`Select values for ${label}:`, param.input, projectId, false);
  } else {
    assertExhaustive(param.input);
  }
}

async function promptBooleanParam(
  param: BooleanParam,
  resolvedDefault?: boolean,
): Promise<boolean> {
  if (!param.input) {
    const defaultToText: TextInput<string> = { text: {} };
    param.input = defaultToText;
  }
  const isTruthyInput = (res: string) => ["true", "y", "yes", "1"].includes(res.toLowerCase());
  const label = param.label || param.name;

  if (isSelectInput(param.input)) {
    return promptSelect<boolean>(
      `Select a value for ${label}:`,
      param.input,
      resolvedDefault,
      isTruthyInput,
    );
  } else if (isMultiSelectInput(param.input)) {
    throw new FirebaseError("Non-list params cannot have multi selector inputs");
  } else if (isTextInput(param.input)) {
    return promptText<boolean>(
      `Enter a boolean value for ${label}:`,
      param.input,
      resolvedDefault,
      false, // enforceNonEmpty
      isTruthyInput,
    );
  } else if (isResourceInput(param.input)) {
    throw new FirebaseError("Boolean params cannot have Cloud Resource selector inputs");
  } else {
    assertExhaustive(param.input);
  }
}

async function promptStringParam(
  param: StringParam,
  projectId: string,
  resolvedDefault?: string,
): Promise<string> {
  if (!param.input) {
    const defaultToText: TextInput<string> = { text: {} };
    param.input = defaultToText;
  }
  const label = param.label || param.name;

  if (isResourceInput(param.input)) {
    return promptResourceString(
      `Select a value for ${label}:`,
      param.input,
      projectId,
      resolvedDefault,
    );
  } else if (isMultiSelectInput(param.input)) {
    throw new FirebaseError("Non-list params cannot have multi selector inputs");
  } else if (isSelectInput(param.input)) {
    return promptSelect<string>(
      `Select a value for ${label}:`,
      param.input,
      resolvedDefault,
      (res: string) => res,
    );
  } else if (isTextInput(param.input)) {
    return promptText<string>(
      `Enter a string value for ${label}:`,
      param.input,
      resolvedDefault,
      param.input.text.nonEmpty,
      (res: string) => res,
    );
  } else {
    assertExhaustive(param.input);
  }
}

async function promptIntParam(param: IntParam, resolvedDefault?: number): Promise<number> {
  if (!param.input) {
    const defaultToText: TextInput<number> = { text: {} };
    param.input = defaultToText;
  }
  const label = param.label || param.name;

  if (isSelectInput(param.input)) {
    return promptSelect(
      `Select a value for ${label}:`,
      param.input,
      resolvedDefault,
      (res: string) => {
        if (isNaN(+res)) {
          return { message: `"${res}" could not be converted to a number.` };
        }
        if (res.includes(".")) {
          return { message: `${res} is not an integer value.` };
        }
        return +res;
      },
    );
  } else if (isMultiSelectInput(param.input)) {
    throw new FirebaseError("Non-list params cannot have multi selector inputs");
  } else if (isTextInput(param.input)) {
    return promptText<number>(
      `Enter an integer value for ${label}:`,
      param.input,
      resolvedDefault,
      param.input.text.nonEmpty,
      (res: string) => {
        if (isNaN(+res)) {
          return { message: `"${res}" could not be converted to a number.` };
        }
        if (res.includes(".")) {
          return { message: `${res} is not an integer value.` };
        }
        return +res;
      },
    );
  } else if (isResourceInput(param.input)) {
    throw new FirebaseError("Numeric params cannot have Cloud Resource selector inputs");
  } else {
    assertExhaustive(param.input);
  }
}

async function promptResourceString(
  prompt: string,
  input: ResourceInput,
  projectId: string,
  resolvedDefault?: string,
): Promise<string> {
  const notFound = new FirebaseError(`No instances of ${input.resource.type} found.`);
  switch (input.resource.type) {
    case "storage.googleapis.com/Bucket": {
      const buckets = (await listBuckets(projectId)).map((b) => b.name);
      if (buckets.length === 0) {
        throw notFound;
      }
      const forgedInput: SelectInput<string> = {
        select: {
          options: buckets.map((bucketName: string): SelectOptions<string> => {
            return { label: bucketName, value: bucketName };
          }),
        },
      };
      return promptSelect<string>(prompt, forgedInput, resolvedDefault, (res: string) => res);
    }
    default:
      logger.warn(
        `Warning: unknown resource type ${input.resource.type}; defaulting to raw text input...`,
      );
      return promptText<string>(
        prompt,
        { text: {} },
        resolvedDefault,
        true, // enforceNonEmpty
        (res: string) => res,
      );
  }
}

async function promptResourceStrings(
  prompt: string,
  input: ResourceInput,
  projectId: string,
  enforceNonEmpty?: boolean,
): Promise<string[]> {
  const notFound = new FirebaseError(`No instances of ${input.resource.type} found.`);
  switch (input.resource.type) {
    case "storage.googleapis.com/Bucket": {
      const buckets = (await listBuckets(projectId)).map((b) => b.name);
      if (buckets.length === 0) {
        throw notFound;
      }
      const forgedInput: MultiSelectInput = {
        multiSelect: {
          options: buckets.map((bucketName: string): SelectOptions<string> => {
            return { label: bucketName, value: bucketName };
          }),
        },
      };
      return promptSelectMultiple<string>(
        prompt,
        forgedInput,
        undefined, // resolvedDefault
        enforceNonEmpty,
        (res: string[]) => res,
      );
    }
    default:
      logger.warn(
        `Warning: unknown resource type ${input.resource.type}; defaulting to raw text input...`,
      );
      return promptText<string[]>(
        prompt,
        { text: {} }, // textInput
        undefined, // resolvedDefault
        enforceNonEmpty,
        (res: string) => res.split(","),
      );
  }
}

type retryInput = { message: string };
function shouldRetry(obj: any): obj is retryInput {
  return typeof obj === "object" && (obj as retryInput).message !== undefined;
}

function textInputIssue(
  value: string,
  text: TextInput<RawParamValue>["text"],
  enforceNonEmpty = false,
): RegExp | "empty" | undefined {
  if (text.validationRegex) {
    const pattern = new RegExp(text.validationRegex);
    if (!pattern.test(value)) {
      return pattern;
    }
  }
  if (enforceNonEmpty && value === "") {
    return "empty";
  }
}

async function promptText<T extends RawParamValue>(
  prompt: string,
  textInput: TextInput<T>,
  resolvedDefault: T | undefined,
  enforceNonEmpty = false,
  converter: (res: string) => T | retryInput,
): Promise<T> {
  const res = await input({
    default: resolvedDefault as string,
    message: prompt,
  });
  const issue = textInputIssue(res, textInput.text, enforceNonEmpty);
  if (issue === "empty") {
    logger.error(`A non-empty value is required, retrying......`);
    return promptText<T>(prompt, textInput, resolvedDefault, enforceNonEmpty, converter);
  }
  if (issue) {
    logger.error(
      textInput.text.validationErrorMessage ||
        `Input did not match provided validator ${issue.toString()}, retrying...`,
    );
    return promptText<T>(prompt, textInput, resolvedDefault, enforceNonEmpty, converter);
  }
  // TODO(vsfan): the toString() is because PromptOnce()'s return type of string
  // is wrong--it will return the type of the default if selected. Remove this
  // hack once we fix the prompt.ts metaprogramming.
  const converted = converter(res.toString());
  if (shouldRetry(converted)) {
    logger.error(converted.message);
    return promptText<T>(prompt, textInput, resolvedDefault, enforceNonEmpty, converter);
  }
  return converted;
}

async function promptSelect<T extends RawParamValue>(
  prompt: string,
  input: SelectInput<T>,
  resolvedDefault: T | undefined,
  converter: (res: string) => T | retryInput,
): Promise<T> {
  const response = await select<string>({
    // Choice values are stringified below, so the default must be too or a
    // boolean/number default never matches and the first option is preselected.
    default: resolvedDefault?.toString(),
    message: prompt,
    instructions: "(Use arrow keys to navigate, and Enter to confirm your choice)",
    choices: input.select.options.map((option: SelectOptions<T>): ListItem => {
      return {
        checked: false,
        name: option.label,
        value: option.value.toString(),
      };
    }),
  });
  const converted = converter(response);
  if (shouldRetry(converted)) {
    logger.error(converted.message);
    return promptSelect<T>(prompt, input, resolvedDefault, converter);
  }
  return converted;
}

async function promptSelectMultiple<T extends string>(
  prompt: string,
  input: MultiSelectInput,
  resolvedDefault: T[] | undefined,
  enforceNonEmpty = false,
  converter: (res: string[]) => T[] | retryInput,
): Promise<T[]> {
  const preselected = new Set((resolvedDefault ?? []).map(String));
  const response = await checkbox({
    // `default` only serves non-interactive mode; the checkbox prompt itself
    // preselects through `checked` on each choice.
    default: resolvedDefault,
    message: prompt,
    instructions: "(Press Space to select, and Enter to confirm your choices)",
    choices: input.multiSelect.options.map((option: SelectOptions<string>): ListItem => {
      return {
        checked: preselected.has(option.value.toString()),
        name: option.label,
        value: option.value.toString(),
      };
    }),
  });
  const converted = converter(response);
  if (shouldRetry(converted)) {
    logger.error(converted.message);
    return promptSelectMultiple<T>(prompt, input, resolvedDefault, enforceNonEmpty, converter);
  }
  if (enforceNonEmpty && Array.isArray(converted) && converted.length === 0) {
    logger.error(`A non-empty value is required, retrying...`);
    return promptSelectMultiple<T>(prompt, input, resolvedDefault, enforceNonEmpty, converter);
  }
  return converted;
}
