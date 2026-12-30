import { Command } from "../command";
import { Options } from "../options";
import { needProjectId } from "../projectUtils";
import { FirebaseError, getErrStatus } from "../error";
import { cloudSqlInstanceNotFoundError } from "../dataconnect/errors";
import { requireAuth } from "../requireAuth";
import { requirePermissions } from "../requirePermissions";
import { ensureApis } from "../dataconnect/ensureApis";
import { setupSQLPermissions, getSchemaMetadata } from "../gcp/cloudsql/permissionsSetup";
import { getIdentifiers, ensureServiceIsConnectedToCloudSql } from "../dataconnect/schemaMigration";
import { setupIAMUsers } from "../gcp/cloudsql/connect";
import { pickOneService } from "../dataconnect/load";
import { mainSchema, mainSchemaYaml } from "../dataconnect/types";

type SetupOptions = Options & { service?: string; location?: string };

export const command = new Command("dataconnect:sql:setup")
  .description("set up your CloudSQL database")
  .option("--service <serviceId>", "the serviceId of the SQL Connect service")
  .option(
    "--location <location>",
    "the location of the SQL Connect service. Only needed if service ID is used in multiple locations.",
  )
  .before(requirePermissions, [
    "firebasedataconnect.services.list",
    "firebasedataconnect.schemas.list",
    "firebasedataconnect.schemas.update",
    "cloudsql.instances.connect",
  ])
  .before(requireAuth)
  .action(async (options: SetupOptions) => {
    const projectId = needProjectId(options);
    await ensureApis(projectId);
    const serviceInfo = await pickOneService(
      projectId,
      options.config,
      options.service,
      options.location,
    );
    const instanceId = mainSchemaYaml(serviceInfo.dataConnectYaml).datasource.postgresql?.cloudSql
      .instanceId;
    if (!instanceId) {
      throw new FirebaseError(
        "dataconnect.yaml is missing field schema.datasource.postgresql.cloudsql.instanceId",
      );
    }

    const { serviceName, instanceName, databaseId, schemaName } = getIdentifiers(
      mainSchema(serviceInfo.schemas),
    );
    await ensureServiceIsConnectedToCloudSql(
      serviceName,
      instanceName,
      databaseId,
      /* linkIfNotConnected=*/ true,
      schemaName,
    );

    // Setup the IAM user for the current identity.
    try {
      await setupIAMUsers(instanceId, options);

      const schemaInfo = await getSchemaMetadata(instanceId, databaseId, schemaName, options);
      await setupSQLPermissions(instanceId, databaseId, schemaInfo, options);
    } catch (err: unknown) {
      if (getErrStatus(err) === 404) {
        throw cloudSqlInstanceNotFoundError({
          instanceId,
          projectId,
          serviceName,
          original: err,
        });
      }
      throw err;
    }
  });
