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
    let deleteProtectionState: types.DatabaseDeleteProtectionState | undefined;
    if (options.deleteProtection === types.EnablementOption.ENABLED) {
      deleteProtectionState = types.DatabaseDeleteProtectionState.ENABLED;
    } else if (options.deleteProtection === types.EnablementOption.DISABLED) {
      deleteProtectionState = types.DatabaseDeleteProtectionState.DISABLED;
    }

    types.validateEnablementOption(
      options.pointInTimeRecovery,
      "point-in-time-recovery",
      helpCommandText,
    );
    let pointInTimeRecoveryEnablement: types.PointInTimeRecoveryEnablement | undefined;
    if (options.pointInTimeRecovery === types.EnablementOption.ENABLED) {
      pointInTimeRecoveryEnablement = types.PointInTimeRecoveryEnablement.ENABLED;
    } else if (options.pointInTimeRecovery === types.EnablementOption.DISABLED) {
      pointInTimeRecoveryEnablement = types.PointInTimeRecoveryEnablement.DISABLED;
    }

    types.validateEnablementOption(options.realtimeUpdates, "realtime-updates", helpCommandText);
    let realtimeUpdatesMode: types.RealtimeUpdatesMode | undefined;
    if (options.realtimeUpdates === types.EnablementOption.ENABLED) {
      realtimeUpdatesMode = types.RealtimeUpdatesMode.ENABLED;
    } else if (options.realtimeUpdates === types.EnablementOption.DISABLED) {
      realtimeUpdatesMode = types.RealtimeUpdatesMode.DISABLED;
    }

    types.validateEnablementOption(
      options.firestoreDataAccess,
      "firestore-data-access",
      helpCommandText,
    );
    let firestoreDataAccessMode: types.DataAccessMode | undefined;
    if (options.firestoreDataAccess === types.EnablementOption.ENABLED) {
      firestoreDataAccessMode = types.DataAccessMode.ENABLED;
    } else if (options.firestoreDataAccess === types.EnablementOption.DISABLED) {
      firestoreDataAccessMode = types.DataAccessMode.DISABLED;
    }

    types.validateEnablementOption(
      options.mongodbCompatibleDataAccess,
      "mongodb-compatible-data-access",
      helpCommandText,
    );
    let mongodbCompatibleDataAccessMode: types.DataAccessMode | undefined;
    if (options.mongodbCompatibleDataAccess === types.EnablementOption.ENABLED) {
      mongodbCompatibleDataAccessMode = types.DataAccessMode.ENABLED;
    } else if (options.mongodbCompatibleDataAccess === types.EnablementOption.DISABLED) {
      mongodbCompatibleDataAccessMode = types.DataAccessMode.DISABLED;
    }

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

function logUpdateInProgress(database: string, operation: types.Operation): void {
  logger.info(clc.bold(`Successfully initiated update of database ${database}.`));
  logger.info();
  logger.info("You can monitor the progress of this update by executing this command:");
  logger.info();
  logger.info(`firebase firestore:operations:describe --database="${database}" ${operation.name}`);
}
