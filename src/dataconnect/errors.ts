import { FirebaseError, getError } from "../error";
import { prettify } from "./graphqlError";
import { parseServiceName } from "./names";
import { IncompatibleSqlSchemaError, GraphqlError } from "./types";

const HTTP_NOT_FOUND = 404;
const INCOMPATIBLE_SCHEMA_ERROR_TYPESTRING = "IncompatibleSqlSchemaError";
const PRECONDITION_ERROR_TYPESTRING = "type.googleapis.com/google.rpc.PreconditionFailure";
const INCOMPATIBLE_CONNECTOR_TYPE = "INCOMPATIBLE_CONNECTOR";

export interface CloudSqlNotFoundOptions {
  instanceId: string;
  projectId: string;
  serviceName?: string;
  original?: unknown;
}

function tryParseServiceName(
  serviceName: string,
): { projectId: string; location: string; serviceId: string } | undefined {
  try {
    return parseServiceName(serviceName);
  } catch {
    return undefined;
  }
}

/** Returns a friendly 404 FirebaseError when a SQL Connect service has not been deployed. */
export function serviceNotFoundError(serviceName: string, original?: unknown): FirebaseError {
  const parsed = tryParseServiceName(serviceName);
  const serviceLabel = parsed
    ? `SQL Connect service '${parsed.serviceId}' (location '${parsed.location}') in project '${parsed.projectId}'`
    : `SQL Connect service '${serviceName}'`;
  const deployCmd = parsed
    ? `firebase deploy --only dataconnect:${parsed.serviceId}`
    : `firebase deploy --only dataconnect`;
  return new FirebaseError(
    `${serviceLabel} was not found.\n` +
      `If you haven't deployed this service yet, run '${deployCmd}' first, ` +
      `or verify the 'serviceId' and 'location' in your dataconnect.yaml.`,
    {
      status: HTTP_NOT_FOUND,
      original: original !== undefined ? getError(original) : undefined,
    },
  );
}

/** Returns a friendly 404 FirebaseError when a Cloud SQL instance cannot be found. */
export function cloudSqlInstanceNotFoundError(opts: CloudSqlNotFoundOptions): FirebaseError {
  const parsed = opts.serviceName ? tryParseServiceName(opts.serviceName) : undefined;
  const deployCmd = parsed
    ? `firebase deploy --only dataconnect:${parsed.serviceId}`
    : `firebase deploy --only dataconnect`;
  return new FirebaseError(
    `Cloud SQL instance '${opts.instanceId}' was not found in project '${opts.projectId}'.\n` +
      `If you haven't provisioned this instance yet, run '${deployCmd}' first, ` +
      `or verify 'schema.datasource.postgresql.cloudSql.instanceId' in your dataconnect.yaml.`,
    {
      status: HTTP_NOT_FOUND,
      original: opts.original !== undefined ? getError(opts.original) : undefined,
    },
  );
}

export function getIncompatibleSchemaError(err: any): IncompatibleSqlSchemaError | undefined {
  const incompatibles = errorDetails(err, INCOMPATIBLE_SCHEMA_ERROR_TYPESTRING);
  if (incompatibles.length === 0) {
    return undefined;
  }
  // Should never get multiple incompatible schema errors
  const incompatible = incompatibles[0];
  // Extract the violation type from the precondition error detail.
  const preconditionErrs = errorDetails(err, PRECONDITION_ERROR_TYPESTRING);
  const violationTypes = (incompatible.violationType = preconditionErrs
    .flatMap((preCondErr) => preCondErr.violations)
    .flatMap((viol) => viol.type)
    .filter((type) => type === "INACCESSIBLE_SCHEMA" || type === "INCOMPATIBLE_SCHEMA"));
  incompatible.violationType = violationTypes[0];
  return incompatible;
}

// Note - the backend just includes file name, not the name of the connector resource in the GQLerror extensions.
// so we don't use this yet. Ideally, we'd just include connector name in the extensions.
export function getInvalidConnectors(err: any): string[] {
  const preconditionErrs = errorDetails(err, PRECONDITION_ERROR_TYPESTRING);
  const invalidConns: string[] = [];
  for (const preconditionErr of preconditionErrs) {
    const incompatibleConnViolation = preconditionErr?.violations?.filter(
      (v: { type: string }) => v.type === INCOMPATIBLE_CONNECTOR_TYPE,
    );
    const newConns = incompatibleConnViolation?.map((i: { subject: string }) => i.subject) ?? [];
    invalidConns.push(...newConns);
  }
  return invalidConns;
}

export function getGQLErrors(err: any): string {
  const gqlErrs: GraphqlError[] = errorDetails(err, "GraphqlError");
  return gqlErrs.map(prettify).join("\n");
}

function errorDetails(err: any, ofType: string): any[] {
  const original = err.context?.body?.error || err?.original;
  const details: any[] = original?.details;
  return details?.filter((d) => d["@type"]?.includes(ofType)) || [];
}
