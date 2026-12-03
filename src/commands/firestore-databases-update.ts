import * as clc from "colorette";

import { Command } from "../command";
import * as fsi from "../firestore/api";
import * as types from "../firestore/api-types";
import { logger } from "../logger";
import { requirePermissions } from "../requirePermissions";
import { Emulators } from "../emulator/types";
import { warnEmulatorNotSupported } from "../emulator/commandUtils";
import { FirestoreOptions } from "../firestore/options";
import { PrettyPrint } from "../firestore/pretty-print";
import { FirebaseError } from "../error";

export const command = new Command("firestore:databases:update <database>")
  .description(
    "update a database in your Firebase project. Must specify at least one property to update",
  )
  .option("--json", "prints raw json response of the update API call if specified")
  .option(
    "--delete-protection <deleteProtectionState>",
    "whether or not to prevent deletion of database, for example 'ENABLED' or 'DISABLED'. Default is 'DISABLED'",
  )
  .option(
    "--point-in-time-recovery <enablement>",
    "whether to enable the PITR feature on this database, for example 'ENABLED' or 'DISABLED'. Default is 'DISABLED'",
  )
  .option(
    "--realtime-updates <enablement>",
    "whether realtime updates are enabled for this database, for example 'ENABLED' or 'DISABLED'",
  )
  .option(
    "--firestore-data-access <enablement>",
    "whether the Firestore API can be used for this database, for example 'ENABLED' or 'DISABLED'. Can only be specified for 'enterprise' edition databases",
  )
  .option(
    "--mongodb-compatible-data-access <enablement>",
    "whether the MongoDB compatible API can be used for this database, for example 'ENABLED' or 'DISABLED'. Can only be specified for 'enterprise' edition databases",
  )
  .before(requirePermissions, ["datastore.databases.update"])
  .before(warnEmulatorNotSupported, Emulators.FIRESTORE)
  .action(async (database: string, options: FirestoreOptions) => {
    const api = new fsi.FirestoreApi();
    const printer = new PrettyPrint();
    const helpCommandText = "See firebase firestore:databases:update --help for more info.";

    if (
      !options.deleteProtection &&
      !options.pointInTimeRecovery &&
      !options.realtimeUpdates &&
      !options.firestoreDataAccess &&
      !options.mongodbCompatibleDataAccess
    ) {
      throw new FirebaseError(`Missing properties to update. ${helpCommandText}`);
    }

    types.validateEnablementOption(options.deleteProtection, "delete-protection", helpCommandText);
    const deleteProtectionState = mapEnablementOption(
      options.deleteProtection,
      types.DatabaseDeleteProtectionState.ENABLED,
      types.DatabaseDeleteProtectionState.DISABLED,
    );

    types.validateEnablementOption(
      options.pointInTimeRecovery,
      "point-in-time-recovery",
      helpCommandText,
    );
    const pointInTimeRecoveryEnablement = mapEnablementOption(
      options.pointInTimeRecovery,
      types.PointInTimeRecoveryEnablement.ENABLED,
      types.PointInTimeRecoveryEnablement.DISABLED,
    );

    types.validateEnablementOption(options.realtimeUpdates, "realtime-updates", helpCommandText);
    const realtimeUpdatesMode = mapEnablementOption(
      options.realtimeUpdates,
      types.RealtimeUpdatesMode.ENABLED,
      types.RealtimeUpdatesMode.DISABLED,
    );

    types.validateEnablementOption(
      options.firestoreDataAccess,
      "firestore-data-access",
      helpCommandText,
    );
    const firestoreDataAccessMode = mapEnablementOption(
      options.firestoreDataAccess,
      types.DataAccessMode.ENABLED,
      types.DataAccessMode.DISABLED,
    );

    types.validateEnablementOption(
      options.mongodbCompatibleDataAccess,
      "mongodb-compatible-data-access",
      helpCommandText,
    );
    const mongodbCompatibleDataAccessMode = mapEnablementOption(
      options.mongodbCompatibleDataAccess,
      types.DataAccessMode.ENABLED,
      types.DataAccessMode.DISABLED,
    );

    const operation: types.Operation = await api.updateDatabase(options.project, database, {
      deleteProtectionState,
      pointInTimeRecoveryEnablement,
      realtimeUpdatesMode,
      firestoreDataAccessMode,
      mongodbCompatibleDataAccessMode,
    });

    if (operation.error) {
      const errorMessage = operation.error.message || "Unknown error";
      throw new FirebaseError(`Failed to update database ${database}: ${errorMessage}`);
    }
    if (!operation.done) {
      logUpdateInProgress(database, operation);
      return operation;
    }
    const databaseResp = operation.response as types.DatabaseResp | undefined;
    if (!databaseResp) {
      throw new FirebaseError("Not found");
    }

    logger.info(clc.bold(`Successfully updated ${printer.prettyDatabaseString(databaseResp)}`));

    return databaseResp;
  });

function mapEnablementOption<T>(
  option: types.EnablementOption | undefined,
  enabledValue: T,
  disabledValue: T,
): T | undefined {
  if (option === types.EnablementOption.ENABLED) {
    return enabledValue;
  }
  if (option === types.EnablementOption.DISABLED) {
    return disabledValue;
  }
  return undefined;
}

function logUpdateInProgress(database: string, operation: types.Operation): void {
  logger.info(clc.bold(`Successfully initiated update of database ${database}.`));
  logger.info();
  logger.info("You can monitor the progress of this update by executing this command:");
  logger.info();
  logger.info(`firebase firestore:operations:describe --database="${database}" ${operation.name}`);
}
