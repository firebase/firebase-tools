import * as pg from "pg";
import * as clc from "colorette";
import { Connector, IpAddressTypes, AuthTypes } from "@google-cloud/cloud-sql-connector";

import { Command } from "../command";
import { Options } from "../options";
import { needProjectId } from "../projectUtils";
import { ensureApis } from "../dataconnect/ensureApis";
import { requirePermissions } from "../requirePermissions";
import { pickOneService } from "../dataconnect/load";
import { getIdentifiers } from "../dataconnect/schemaMigration";
import { requireAuth } from "../requireAuth";
import { getIAMUser } from "../gcp/cloudsql/connect";
import * as cloudSqlAdminClient from "../gcp/cloudsql/cloudsqladmin";
import { input } from "../prompt";
import { logger } from "../logger";
import { FirebaseError, getErrStatus } from "../error";
import { cloudSqlInstanceNotFoundError } from "../dataconnect/errors";
import { FBToolsAuthClient } from "../gcp/cloudsql/fbToolsAuthClient";
import { confirmDangerousQuery, interactiveExecuteQuery } from "../gcp/cloudsql/interactive";
import { mainSchema } from "../dataconnect/types";

// Not a comprehensive list, used for keyword coloring.
const sqlKeywords = [
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "UPDATE",
  "DELETE",
  "JOIN",
  "GROUP",
  "ORDER",
  "LIMIT",
  "GRANT",
  "CREATE",
  "DROP",
];

async function promptForQuery(): Promise<string> {
  let query = "";
  const line = "";

  do {
    let line = await input({
      message: query ? "> " : "Enter your SQL query (or '.exit'):",
      transformer: (input: string) => {
        // Highlight SQL keywords
        return input
          .split(" ")
          .map((word) => (sqlKeywords.includes(word.toUpperCase()) ? clc.cyan(word) : word))
          .join(" ");
      },
      nonInteractive: false,
    });
    line = line.trimEnd();

    if (line.toLowerCase() === ".exit") {
      return ".exit";
    }

    query += (query ? "\n" : "") + line;
  } while (line !== "" && !query.endsWith(";"));
  return query;
}

async function mainShellLoop(conn: pg.PoolClient) {
  while (true) {
    const query = await promptForQuery();
    if (query.toLowerCase() === ".exit") {
      break;
    }

    if (query === "") {
      continue;
    }

    if (await confirmDangerousQuery(query)) {
      await interactiveExecuteQuery(query, conn);
    } else {
      logger.info(clc.yellow("Query cancelled."));
    }
  }
}

type ShellOptions = Options & { service?: string; location?: string };

export const command = new Command("dataconnect:sql:shell")
  .description(
    "start a shell connected directly to your SQL Connect service's linked CloudSQL instance",
  )
  .option("--service <serviceId>", "the serviceId of the SQL Connect service")
  .option(
    "--location <location>",
    "the location of the SQL Connect service. Only needed if service ID is used in multiple locations.",
  )
  .before(requirePermissions, ["firebasedataconnect.services.list", "cloudsql.instances.connect"])
  .before(requireAuth)
  .action(async (options: ShellOptions) => {
    const projectId = needProjectId(options);
    await ensureApis(projectId);
    const serviceInfo = await pickOneService(
      projectId,
      options.config,
      options.service,
      options.location,
    );
    const { instanceId, databaseId, schemaName } = getIdentifiers(mainSchema(serviceInfo.schemas));
    const { user: username } = await getIAMUser(options);
    let instance;
    try {
      instance = await cloudSqlAdminClient.getInstance(projectId, instanceId);
    } catch (err: unknown) {
      if (getErrStatus(err) === 404) {
        throw cloudSqlInstanceNotFoundError({
          instanceId,
          projectId,
          serviceName: serviceInfo.serviceName,
          original: err,
        });
      }
      throw err;
    }

    // Setup the connection
    const connectionName = instance.connectionName;
    if (!connectionName) {
      throw new FirebaseError(
        `Could not get instance connection string for ${options.instanceId}:${options.databaseId}`,
      );
    }
    const connector: Connector = new Connector({
      auth: new FBToolsAuthClient(),
    });
    const clientOpts = await connector.getOptions({
      instanceConnectionName: connectionName,
      ipType: IpAddressTypes.PUBLIC,
      authType: AuthTypes.IAM,
    });
    const pool: pg.Pool = new pg.Pool({
      ...clientOpts,
      user: username,
      database: databaseId,
    });
    pool.on("error", (err) => {
      logger.debug("PostgreSQL pool error:", err);
    });
    const conn: pg.PoolClient = await pool.connect();

    // Set search_path to the configured PostgreSQL schema so unqualified table names resolve correctly.
    await conn.query(`SET search_path TO "${schemaName}"`);

    logger.info(`Logged in as ${username}`);
    logger.info(clc.cyan("Welcome to SQL Connect Cloud SQL Shell"));
    logger.info(
      clc.gray(
        "Type your your SQL query or '.exit' to quit, queries should end with ';' or add empty line to execute.",
      ),
    );

    // Start accepting queries
    await mainShellLoop(conn);

    // Cleanup after exit
    logger.info(clc.yellow("Exiting shell..."));
    try {
      conn.release();
    } catch (err) {
      logger.debug("Error releasing pg connection:", err);
    }
    try {
      connector.close();
    } catch (err) {
      logger.debug("Error closing Cloud SQL connector:", err);
    }
    try {
      await pool.end();
    } catch (err) {
      logger.debug("Error ending pg pool:", err);
    }

    return { projectId };
  });
