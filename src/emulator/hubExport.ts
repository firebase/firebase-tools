import * as path from "path";
import * as fs from "fs";
import * as fse from "fs-extra";
import * as http from "http";

import { logger } from "../logger";
import { IMPORT_EXPORT_EMULATORS, Emulators, ALL_EMULATORS } from "./types";
import { EmulatorRegistry } from "./registry";
import { FirebaseError } from "../error";
import { EmulatorHub } from "./hub";
import { Tenant } from "./auth/state";
import { getDownloadDetails } from "./downloadableEmulators";
import { DatabaseEmulator } from "./databaseEmulator";
import { DataConnectEmulator } from "./dataconnectEmulator";
import { rmSync } from "node:fs";
import { trackEmulator } from "../track";
import { dataConnectLocalConnString } from "../api";
import { streamToString } from "../streamUtils";

export interface FirestoreExportMetadata {
  version: string;
  path: string;
  metadata_file: string;
  // Named (non-default) databases, each exported to its own folder. Absent in
  // exports that only contain the (default) database.
  databases?: FirestoreDatabaseExportMetadata[];
}

export interface FirestoreDatabaseExportMetadata {
  database: string;
  path: string;
  metadata_file: string;
}

export interface DatabaseExportMetadata {
  version: string;
  path: string;
}

export interface AuthExportMetadata {
  version: string;
  path: string;
}

export interface StorageExportMetadata {
  version: string;
  path: string;
}

export interface DataConnectExportMetadata {
  version: string;
  path: string;
}

export interface ExportMetadata {
  version: string;
  firestore?: FirestoreExportMetadata;
  database?: DatabaseExportMetadata;
  auth?: AuthExportMetadata;
  storage?: StorageExportMetadata;
  dataconnect?: DataConnectExportMetadata;
}

export interface ExportOptions {
  path: string;
  initiatedBy: string;
  targets?: string[];
  // Ids of the Firestore databases to export. The (default) database is always exported.
  firestoreDatabases?: string[];
}

const DEFAULT_DATABASE = "(default)";
const DEFAULT_FIRESTORE_EXPORT_PATH = "firestore_export";

/**
 * Computes the export folder of every Firestore database to export. The (default) database
 * keeps the historical "firestore_export" folder. Named databases get their own folder, because
 * exports with the same name overwrite each other. Folder names are filesystem-safe and unique.
 */
export function getFirestoreExportPaths(
  databaseIds: string[] = [],
): Array<{ database: string; path: string }> {
  const results = [{ database: DEFAULT_DATABASE, path: DEFAULT_FIRESTORE_EXPORT_PATH }];
  const used = new Set(results.map((r) => r.path.toLowerCase()));
  for (const database of new Set(databaseIds)) {
    if (database === DEFAULT_DATABASE) {
      continue;
    }
    const base = `${DEFAULT_FIRESTORE_EXPORT_PATH}_${database.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    // Compare case-insensitively since some filesystems are.
    let candidate = base;
    for (let i = 2; used.has(candidate.toLowerCase()); i++) {
      candidate = `${base}_${i}`;
    }
    used.add(candidate.toLowerCase());
    results.push({ database, path: candidate });
  }
  return results;
}

export class HubExport {
  static METADATA_FILE_NAME = "firebase-export-metadata.json";

  private tmpDir: string;
  private exportPath: string;
  private exportTargets: string[];

  constructor(
    private projectId: string,
    private options: ExportOptions,
  ) {
    this.exportPath = options.path;
    // Only apply targets if it's explicitly defined. Otherwise, export all.
    // This makes sure that the behavior does not change for those who use POST
    // request to export.
    this.exportTargets = options.targets ?? [...IMPORT_EXPORT_EMULATORS];
    this.tmpDir = fs.mkdtempSync(`firebase-export-${new Date().getTime()}`);
  }

  public static readMetadata(exportPath: string): ExportMetadata | undefined {
    const metadataPath = path.join(exportPath, this.METADATA_FILE_NAME);
    if (!fs.existsSync(metadataPath)) {
      return undefined;
    }
    let mdString = "";
    try {
      mdString = fs.readFileSync(metadataPath, "utf8").toString();
      return JSON.parse(mdString) as ExportMetadata;
    } catch (err: unknown) {
      // JSON parse errors are unreadable. Throw the original.
      throw new FirebaseError(`Unable to parse metadata file ${metadataPath}: ${mdString}`);
    }
  }

  public async exportAll(): Promise<void> {
    const toExport = ALL_EMULATORS.filter(shouldExport).filter((e) =>
      this.exportTargets.includes(e),
    );
    if (toExport.length === 0) {
      throw new FirebaseError("No running emulators support import/export.");
    }

    // TODO(samstern): Once we add other emulators, we have to deal with the fact that
    // there may be an existing metadata file and it may only partially overlap with
    // the new one.
    const metadata: ExportMetadata = {
      version: EmulatorHub.CLI_VERSION,
    };

    if (shouldExport(Emulators.FIRESTORE) && toExport.includes(Emulators.FIRESTORE)) {
      metadata.firestore = {
        version: getDownloadDetails(Emulators.FIRESTORE).version,
        path: DEFAULT_FIRESTORE_EXPORT_PATH,
        metadata_file: `${DEFAULT_FIRESTORE_EXPORT_PATH}/${DEFAULT_FIRESTORE_EXPORT_PATH}.overall_export_metadata`,
      };
      const named = getFirestoreExportPaths(this.options.firestoreDatabases).slice(1);
      if (named.length) {
        metadata.firestore.databases = named.map((d) => ({
          database: d.database,
          path: d.path,
          metadata_file: `${d.path}/${d.path}.overall_export_metadata`,
        }));
      }
      await this.exportFirestore(metadata);
    }

    if (shouldExport(Emulators.DATABASE) && toExport.includes(Emulators.DATABASE)) {
      metadata.database = {
        version: getDownloadDetails(Emulators.DATABASE).version,
        path: "database_export",
      };
      await this.exportDatabase(metadata);
    }

    if (shouldExport(Emulators.AUTH) && toExport.includes(Emulators.AUTH)) {
      metadata.auth = {
        version: EmulatorHub.CLI_VERSION,
        path: "auth_export",
      };
      await this.exportAuth(metadata);
    }

    if (shouldExport(Emulators.STORAGE) && toExport.includes(Emulators.STORAGE)) {
      metadata.storage = {
        version: EmulatorHub.CLI_VERSION,
        path: "storage_export",
      };
      await this.exportStorage(metadata);
    }

    if (shouldExport(Emulators.DATACONNECT) && toExport.includes(Emulators.DATACONNECT)) {
      metadata.dataconnect = {
        version: EmulatorHub.CLI_VERSION,
        path: "dataconnect_export",
      };
      await this.exportDataConnect(metadata);
    }

    // Make sure the export directory exists
    if (!fs.existsSync(this.exportPath)) {
      fs.mkdirSync(this.exportPath);
    }

    void trackEmulator("emulator_export", {
      initiated_by: this.options.initiatedBy,
      emulator_name: Emulators.HUB,
    });

    // Write the metadata file after everything else has succeeded
    const metadataPath = path.join(this.tmpDir, HubExport.METADATA_FILE_NAME);
    fs.writeFileSync(metadataPath, JSON.stringify(metadata, undefined, 2));

    // Remove any existing data in the directory and then swap it with the
    // temp directory.
    logger.debug(`hubExport: swapping ${this.tmpDir} with ${this.exportPath}`);
    rmSync(this.exportPath, { recursive: true });
    fse.moveSync(this.tmpDir, this.exportPath);
  }

  private async exportFirestore(metadata: ExportMetadata): Promise<void> {
    void trackEmulator("emulator_export", {
      initiated_by: this.options.initiatedBy,
      emulator_name: Emulators.FIRESTORE,
    });

    const exports = [
      { database: DEFAULT_DATABASE, path: metadata.firestore!.path },
      ...(metadata.firestore!.databases ?? []),
    ];
    for (const { database, path } of exports) {
      await EmulatorRegistry.client(Emulators.FIRESTORE).post(
        `/emulator/v1/projects/${this.projectId}:export`,
        {
          database: `projects/${this.projectId}/databases/${database}`,
          export_directory: this.tmpDir,
          export_name: path,
        },
      );
    }
  }

  private async exportDatabase(metadata: ExportMetadata): Promise<void> {
    const databaseEmulator = EmulatorRegistry.get(Emulators.DATABASE) as DatabaseEmulator;
    const client = EmulatorRegistry.client(Emulators.DATABASE, { auth: true });

    // Get the list of namespaces
    const inspectURL = `/.inspect/databases.json`;
    const inspectRes = await client.get<Array<{ name: string }>>(inspectURL, {
      queryParams: { ns: this.projectId },
    });
    const namespaces = inspectRes.body.map((instance: any) => instance.name);

    // Check each one for actual data
    const namespacesToExport: string[] = [];
    for (const ns of namespaces) {
      const checkDataPath = `/.json`;
      const checkDataRes = await client.get(checkDataPath, {
        queryParams: {
          ns,
          shallow: "true",
          limitToFirst: 1,
        },
      });
      if (checkDataRes.body !== null) {
        namespacesToExport.push(ns);
      } else {
        logger.debug(`Namespace ${ns} contained null data, not exporting`);
      }
    }

    // We always need to export every namespace that was imported
    for (const ns of databaseEmulator.getImportedNamespaces()) {
      if (!namespacesToExport.includes(ns)) {
        logger.debug(`Namespace ${ns} was imported, exporting.`);
        namespacesToExport.push(ns);
      }
    }
    void trackEmulator("emulator_export", {
      initiated_by: this.options.initiatedBy,
      emulator_name: Emulators.DATABASE,
      count: namespacesToExport.length,
    });

    const dbExportPath = path.join(this.tmpDir, metadata.database!.path);
    if (!fs.existsSync(dbExportPath)) {
      fs.mkdirSync(dbExportPath);
    }

    const { host, port } = databaseEmulator.getInfo();
    for (const ns of namespacesToExport) {
      const exportFile = path.join(dbExportPath, `${ns}.json`);

      logger.debug(`Exporting database instance: ${ns} to ${exportFile}`);
      await fetchToFile(
        {
          host,
          port,
          path: `/.json?ns=${ns}&format=export`,
          headers: { Authorization: "Bearer owner" },
        },
        exportFile,
      );
    }
  }

  private async exportAuth(metadata: ExportMetadata): Promise<void> {
    void trackEmulator("emulator_export", {
      initiated_by: this.options.initiatedBy,
      emulator_name: Emulators.AUTH,
    });
    const { host, port } = EmulatorRegistry.get(Emulators.AUTH)!.getInfo();

    const authExportPath = path.join(this.tmpDir, metadata.auth!.path);
    if (!fs.existsSync(authExportPath)) {
      fs.mkdirSync(authExportPath);
    }

    const tenantsRes = await EmulatorRegistry.client(Emulators.AUTH).get<{
      tenants: Array<Tenant>;
    }>(`/identitytoolkit.googleapis.com/v2/projects/${this.projectId}/tenants`, {
      headers: { Authorization: "Bearer owner" },
    });
    const tenants = tenantsRes.body.tenants.map((instance: Tenant) => instance.tenantId);

    // Export accounts from other tenants.
    for (const tenantId of tenants) {
      const accountsFile = path.join(authExportPath, `accounts-${tenantId}.json`);
      logger.debug(
        `Exporting auth users in Project ${this.projectId} ${tenantId} tenant to ${accountsFile}`,
      );
      await fetchToFile(
        {
          host,
          port,
          path: `/identitytoolkit.googleapis.com/v1/projects/${this.projectId}/accounts:batchGet?maxResults=-1&tenantId=${tenantId}`,
          headers: { Authorization: "Bearer owner" },
        },
        accountsFile,
      );
    }

    // TODO: Shall we support exporting other projects too?

    const accountsFile = path.join(authExportPath, "accounts.json");
    logger.debug(
      `Exporting auth users in Project ${this.projectId} default tenant to ${accountsFile}`,
    );
    await fetchToFile(
      {
        host,
        port,
        path: `/identitytoolkit.googleapis.com/v1/projects/${this.projectId}/accounts:batchGet?maxResults=-1`,
        headers: { Authorization: "Bearer owner" },
      },
      accountsFile,
    );

    const configFile = path.join(authExportPath, "config.json");
    logger.debug(`Exporting project config in Project ${this.projectId} to ${accountsFile}`);
    await fetchToFile(
      {
        host,
        port,
        path: `/emulator/v1/projects/${this.projectId}/config`,
        headers: { Authorization: "Bearer owner" },
      },
      configFile,
    );
  }

  private async exportStorage(metadata: ExportMetadata): Promise<void> {
    // Clear the export
    const storageExportPath = path.join(this.tmpDir, metadata.storage!.path);
    if (fs.existsSync(storageExportPath)) {
      fse.removeSync(storageExportPath);
    }
    fs.mkdirSync(storageExportPath, { recursive: true });

    const storageExportBody = {
      path: storageExportPath,
      initiatedBy: this.options.initiatedBy,
    };

    const res = await EmulatorRegistry.client(Emulators.STORAGE).request<
      unknown,
      NodeJS.ReadableStream
    >({
      method: "POST",
      path: "/internal/export",
      headers: { "Content-Type": "application/json" },
      body: storageExportBody,
      responseType: "stream",
      resolveOnHTTPError: true,
    });
    if (res.status >= 400) {
      throw new FirebaseError(`Failed to export storage: ${await streamToString(res.body)}`);
    }
  }

  private async exportDataConnect(metadata: ExportMetadata): Promise<void> {
    void trackEmulator("emulator_export", {
      initiated_by: this.options.initiatedBy,
      emulator_name: Emulators.DATACONNECT,
    });

    const instance = EmulatorRegistry.get(Emulators.DATACONNECT) as DataConnectEmulator;
    if (!instance) {
      throw new FirebaseError(
        "Unable to export SQL Connect emulator data: the SQL Connect emulator is not running.",
      );
    }

    const dataconnectExportPath = path.join(this.tmpDir, metadata.dataconnect!.path);
    if (fs.existsSync(dataconnectExportPath)) {
      fse.removeSync(dataconnectExportPath);
    }
    fs.mkdirSync(dataconnectExportPath);

    await instance.exportData(dataconnectExportPath);
  }
}

function fetchToFile(options: http.RequestOptions, path: fs.PathLike): Promise<void> {
  const writeStream = fs.createWriteStream(path);
  return new Promise((resolve, reject) => {
    http
      .get(options, (response) => {
        response.pipe(writeStream, { end: true }).once("close", resolve);
      })
      .on("error", reject);
  });
}

function shouldExport(e: Emulators): boolean {
  if (e === Emulators.DATACONNECT && dataConnectLocalConnString()) {
    logger.info(
      "Skipping export for SQL Connect because FIREBASE_DATACONNECT_POSTGRESQL_STRING is set.",
    );
    return false;
  }
  return IMPORT_EXPORT_EMULATORS.includes(e) && EmulatorRegistry.isRunning(e);
}
