import * as childProcess from "child_process";
import * as pg from "pg";
import { EventEmitter } from "events";
import * as clc from "colorette";
import * as path from "path";

import { dataConnectLocalConnString, vertexAIOrigin } from "../api";
import { Constants } from "./constants";
import {
  getPID,
  start,
  stop,
  downloadIfNecessary,
  isIncomaptibleArchError,
  getDownloadDetails,
} from "./downloadableEmulators";
import { EmulatorInfo, EmulatorInstance, Emulators, ListenSpec } from "./types";
import { FirebaseError } from "../error";
import { getErrMsg, getErrStatus } from "../error";
import { EmulatorLogger } from "./emulatorLogger";
import { BuildResult, mainSchemaYaml, requiresVector } from "../dataconnect/types";
import { listenSpecsToString } from "./portUtils";
import { Client, ClientResponse } from "../apiv2";
import { EmulatorRegistry } from "./registry";
import { load } from "../dataconnect/load";
import { Config } from "../config";
import { PostgresServer, TRUNCATE_TABLES_SQL } from "./dataconnect/pgliteServer";
import { cleanShutdown } from "./controller";
import { connectableHostname } from "../utils";
import { Account } from "../types/auth";
import { ensure } from "../ensureApiEnabled";
import { getCredentialPathAsync } from "../defaultCredentials";
import { isEnabled } from "../experiments";

export interface DataConnectEmulatorArgs {
  projectId: string;
  listen: ListenSpec[];
  configDir: string;
  auto_download?: boolean;
  config: Config;
  autoconnectToPostgres: boolean;
  postgresListen?: ListenSpec[];
  enable_output_schema_extensions: boolean;
  enable_output_generated_sdk: boolean;
  importPath?: string;
  debug?: boolean;
  extraEnv?: Record<string, string>;
  account?: Account;
}

export interface DataConnectGenerateArgs {
  configDir: string;
  watch?: boolean;
  account?: Account;
}

export interface DataConnectBuildArgs {
  configDir: string;
  projectId?: string;
  account?: Account;
}

// TODO: More concrete typing for events. Can we use string unions?
export const dataConnectEmulatorEvents = new EventEmitter();

export class DataConnectEmulator implements EmulatorInstance {
  private emulatorClient: DataConnectEmulatorClient;
  private usingExistingEmulator = false;
  private postgresServer: PostgresServer | undefined;
  // The Postgres database that the emulator was configured with in connectToPostgres().
  private postgresConnection: { connectionString: URL; database?: string } | undefined;

  constructor(private args: DataConnectEmulatorArgs) {
    this.emulatorClient = new DataConnectEmulatorClient();
  }
  private logger = EmulatorLogger.forEmulator(Emulators.DATACONNECT);

  async start(): Promise<void> {
    let resolvedConfigDir;
    try {
      resolvedConfigDir = this.args.config.path(this.args.configDir);
      const info = await DataConnectEmulator.build({
        configDir: resolvedConfigDir,
        account: this.args.account,
      });
      if (requiresVector(info.metadata)) {
        if (Constants.isDemoProject(this.args.projectId)) {
          this.logger.logLabeled(
            "WARN",
            "dataconnect",
            "Detected a 'demo-' project, but vector embeddings require a real project. Operations that use vector_embed will fail.",
          );
        } else {
          await ensure(this.args.projectId, vertexAIOrigin(), "dataconnect", /* silent=*/ true);
          this.logger.logLabeled(
            "WARN",
            "dataconnect",
            "Operations that use vector_embed will make calls to production Vertex AI",
          );
        }
      }
    } catch (err: unknown) {
      this.logger.log("DEBUG", `'fdc build' failed with error: ${getErrMsg(err)}`);
    }
    const env = await DataConnectEmulator.getEnv(this.args.account, this.args.extraEnv);
    const eventarcEmulator = getEventarcEmulatorAddress();
    await start(
      Emulators.DATACONNECT,
      {
        auto_download: this.args.auto_download,
        listen: listenSpecsToString(this.args.listen),
        config_dir: resolvedConfigDir,
        enable_output_schema_extensions: this.args.enable_output_schema_extensions,
        enable_output_generated_sdk: this.args.enable_output_generated_sdk,
        ...(eventarcEmulator && { eventarc_emulator: eventarcEmulator }),
      },
      env,
    );

    this.usingExistingEmulator = false;
    if (this.args.autoconnectToPostgres) {
      const info = await load(this.args.projectId, this.args.config, this.args.configDir);
      const dbId =
        mainSchemaYaml(info.dataConnectYaml).datasource.postgresql?.database || "postgres";
      const serviceId = info.dataConnectYaml.serviceId;
      const pgPort = this.args.postgresListen?.[0].port;
      const pgHost = this.args.postgresListen?.[0].address;
      let connStr = dataConnectLocalConnString();
      if (connStr) {
        this.logger.logLabeled(
          "INFO",
          "dataconnect",
          `FIREBASE_DATACONNECT_POSTGRESQL_STRING is set to ${clc.bold(connStr)} - using that instead of starting a new database`,
        );
      } else if (pgHost && pgPort) {
        let dataDirectory = this.args.config.get("emulators.dataconnect.dataDir");
        if (dataDirectory) {
          dataDirectory = this.args.config.path(dataDirectory);
        }
        const postgresDumpPath = this.args.importPath
          ? path.join(this.args.importPath, "postgres.tar.gz")
          : undefined;
        this.postgresServer = new PostgresServer({
          dataDirectory,
          importPath: postgresDumpPath,
          debug: this.args.debug,
        });
        const server = await this.postgresServer.createPGServer(pgHost, pgPort);
        const connectableHost = connectableHostname(pgHost);
        connStr = `postgres://${connectableHost}:${pgPort}/${dbId}?sslmode=disable`;
        server.on("error", (err: any) => {
          if (err instanceof FirebaseError) {
            this.logger.logLabeled("ERROR", "SQL Connect", `${err}`);
          } else {
            this.logger.logLabeled(
              "ERROR",
              "dataconnect",
              `Postgres threw an unexpected error, shutting down the SQL Connect emulator: ${err}`,
            );
          }
          void cleanShutdown();
        });
        this.logger.logLabeled(
          "INFO",
          "dataconnect",
          `Started up Postgres server, listening on ${JSON.stringify(server.address())}`,
        );
      }
      await this.connectToPostgres(new URL(connStr), dbId, serviceId);
    }
    return;
  }

  async connect(): Promise<void> {
    // TODO: Wait for 'Listening on address (HTTP + gRPC)' message to ensure that emulator binary is fully started.
    const emuInfo = await this.emulatorClient.getInfo();
    if (!emuInfo) {
      this.logger.logLabeled(
        "ERROR",
        "dataconnect",
        "Could not connect to SQL Connect emulator. Check dataconnect-debug.log for more details.",
      );
      return Promise.reject(
        new FirebaseError(
          "Could not connect to SQL Connect emulator. Check dataconnect-debug.log for more details.",
        ),
      );
    }
    return Promise.resolve();
  }

  async stop(): Promise<void> {
    if (this.usingExistingEmulator) {
      this.logger.logLabeled(
        "INFO",
        "dataconnect",
        "Skipping cleanup of SQL Connect emulator, as it was not started by this process.",
      );
      return;
    }
    if (this.postgresServer) {
      await this.postgresServer.stop();
    }
    return stop(Emulators.DATACONNECT);
  }

  getInfo(): EmulatorInfo {
    return {
      name: this.getName(),
      listen: this.args.listen,
      host: this.args.listen[0].address,
      port: this.args.listen[0].port,
      pid: getPID(Emulators.DATACONNECT),
      timeout: 10_000,
    };
  }

  getName(): Emulators {
    return Emulators.DATACONNECT;
  }

  getVersion(): string {
    return getDownloadDetails(Emulators.DATACONNECT).version;
  }

  async clearData(): Promise<void> {
    if (this.postgresServer) {
      await this.postgresServer.clearDb();
    } else {
      if (!this.postgresConnection) {
        throw new FirebaseError(
          "Cannot clear SQL Connect emulator data: the emulator is not connected to a Postgres database.",
        );
      }
      // start() configures the emulator with the database from dataconnect.yaml next to
      // the connection string, so use that database rather than the one in the URL path.
      const url = new URL(this.postgresConnection.connectionString.toString());
      if (this.postgresConnection.database) {
        url.pathname = `/${this.postgresConnection.database}`;
      }
      const conn = new pg.Client(url.toString());
      // Without a listener, an 'error' event (for example the server closing the
      // connection) would be an uncaught exception that stops the CLI.
      conn.on("error", (err) => {
        this.logger.logLabeled("DEBUG", "SQL Connect", `Postgres client error: ${getErrMsg(err)}`);
      });
      await conn.connect();
      try {
        await conn.query(TRUNCATE_TABLES_SQL);
      } finally {
        await conn.end();
      }
    }
  }

  async exportData(exportPath: string): Promise<void> {
    if (this.postgresServer) {
      await this.postgresServer.exportData(
        path.join(this.args.config.path(exportPath), "postgres.tar.gz"),
      );
    } else {
      throw new FirebaseError(
        "The SQL Connect emulator is currently connected to a separate Postgres instance. Export is not supported.",
      );
    }
  }

  static async generate(args: DataConnectGenerateArgs): Promise<void> {
    const commandInfo = await downloadIfNecessary(Emulators.DATACONNECT);
    const cmd = ["--logtostderr", "-v=2", "sdk", "generate", `--config_dir=${args.configDir}`];
    if (args.watch) {
      cmd.push("--watch");
    }
    const env = await DataConnectEmulator.getEnv(args.account);
    return new Promise((resolve, reject) => {
      try {
        const proc = childProcess.spawn(commandInfo.binary, cmd, { stdio: "inherit", env });
        proc.on("close", (code) => {
          if (code === 0) {
            // Command executed successfully
            resolve();
          } else {
            // Command failed
            reject(new Error(`Command failed with exit code ${code}`));
          }
        });

        proc.on("error", (err) => {
          // Handle errors like command not found
          reject(err);
        });
      } catch (e: unknown) {
        if (isIncomaptibleArchError(e as Error)) {
          reject(
            new FirebaseError(
              `Unknown system error when running the SQL Connect toolkit. ` +
                `You may be able to fix this by installing Rosetta: ` +
                `softwareupdate --install-rosetta`,
            ),
          );
        } else {
          reject(e);
        }
      }
    });
  }

  static async build(args: DataConnectBuildArgs): Promise<BuildResult> {
    const commandInfo = await downloadIfNecessary(Emulators.DATACONNECT);
    const cmd = ["--logtostderr", "-v=2", "build", `--config_dir=${args.configDir}`];
    if (args.projectId) {
      cmd.push(`--project_id=${args.projectId}`);
    }
    const env = await DataConnectEmulator.getEnv(args.account);
    const res = childProcess.spawnSync(commandInfo.binary, cmd, { encoding: "utf-8", env });
    if (isIncomaptibleArchError(res.error)) {
      throw new FirebaseError(
        `Unkown system error when running the SQL Connect toolkit. ` +
          `You may be able to fix this by installing Rosetta: ` +
          `softwareupdate --install-rosetta`,
      );
    }
    if (res.error) {
      throw new FirebaseError(`Error starting up SQL Connect build: ${res.error.message}`, {
        original: res.error,
      });
    }
    if (res.status !== 0) {
      throw new FirebaseError(
        `Unable to build your SQL Connect schema and connectors (exit code ${res.status}): ${res.stderr}`,
      );
    }

    if (res.stderr) {
      EmulatorLogger.forEmulator(Emulators.DATACONNECT).log("DEBUG", res.stderr);
    }

    try {
      return JSON.parse(res.stdout) as BuildResult;
    } catch (err) {
      // JSON parse errors are unreadable.
      throw new FirebaseError(`Unable to parse 'fdc build' output: ${res.stdout ?? res.stderr}`);
    }
  }

  public async connectToPostgres(
    connectionString: URL,
    database?: string,
    serviceId?: string,
  ): Promise<boolean> {
    if (!connectionString) {
      const msg = `No Postgres connection found. The SQL Connect emulator will not be able to execute operations.`;
      throw new FirebaseError(msg);
    }
    // The SQL Connect emulator does not immediately start listening after started
    // so we retry this call until it does (up to ~60s: the emulator generates SDKs
    // before it listens, which can take a while on slow machines).
    // Once the emulator has answered (e.g. HTTP 500 for a bad Postgres connection),
    // the failure is a real error rather than "not listening yet", so only retry briefly.
    const MAX_RETRIES = 120;
    const MAX_RETRIES_AFTER_RESPONSE = 3;
    const RETRY_DELAY_MS = 500;
    let responded = 0;
    for (let i = 1; i <= MAX_RETRIES; i++) {
      try {
        this.logger.logLabeled("DEBUG", "SQL Connect", `Connecting to ${connectionString}}...`);
        connectionString.toString();
        await this.emulatorClient.configureEmulator({
          connectionString: connectionString.toString(),
          database,
          serviceId,
          // NOTE: Previously, we set `maxOpenConnections: 1` to get around PGlite's limitation with prepared statements.
          // Since we switched emulator to avoid prepared statement, multiple connections are OK.
          // Transactional operations (`mutation @transaction`) actually requires multiple connections.
        });
        this.logger.logLabeled(
          "DEBUG",
          "SQL Connect",
          `Successfully connected to ${connectionString}}`,
        );
        this.postgresConnection = { connectionString, database };
        return true;
      } catch (err: unknown) {
        if ((err as any)?.context?.emulatorResponded) {
          responded++;
        }
        if (i === MAX_RETRIES || responded >= MAX_RETRIES_AFTER_RESPONSE) {
          throw err;
        }
        this.logger.logLabeled(
          "DEBUG",
          "SQL Connect",
          `Retrying connectToPostgress call (${i} of ${MAX_RETRIES} attempts): ${getErrMsg(err)}`,
        );
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
    return false;
  }

  static async getEnv(
    account?: Account,
    extraEnv: Record<string, string> = {},
  ): Promise<NodeJS.ProcessEnv> {
    const credsEnv: Record<string, string> = {};
    if (account) {
      // If Firebase CLI is logged in, always pass in the credentials to FDC emulator.
      const defaultCredPath = await getCredentialPathAsync(account);
      if (defaultCredPath) {
        credsEnv.GOOGLE_APPLICATION_CREDENTIALS = defaultCredPath;
      }
    }
    return { ...process.env, ...extraEnv, ...credsEnv };
  }
}

type ConfigureEmulatorRequest = {
  // Defaults to the local service in dataconnect.yaml if not provided
  serviceId?: string;
  // The Postgres connection string to connect the new service to. This is
  // required in order to configure the emulator service.
  connectionString: string;
  // The Postgres database to connect the new service to. If this field is
  // populated, then any database specified in the connection_string will be
  // overwritten.
  database?: string;
  // The max number of simultaneous Postgres connections the emulator may open
  maxOpenConnections?: number;
};

type GetInfoResponse = {
  // Version number of the emulator.
  version: string;
  // List of services currently running on the emulator.
  services: {
    // ID of this service.
    serviceId: string;
    // The Postgres connection string that this service uses.
    connectionString: string;
  }[];
};

export class DataConnectEmulatorClient {
  private client: Client | undefined = undefined;

  public async configureEmulator(body: ConfigureEmulatorRequest): Promise<ClientResponse<void>> {
    if (!this.client) {
      this.client = EmulatorRegistry.client(Emulators.DATACONNECT);
    }
    try {
      const res = await this.client.post<ConfigureEmulatorRequest, void>(
        "emulator/configure",
        body,
      );
      return res;
    } catch (err: unknown) {
      const status = getErrStatus(err);
      if (status === 500) {
        const message = (err as any)?.context?.body?.message;
        throw new FirebaseError(`SQL Connect emulator: ${message || String(err)}`, {
          // Marks that the emulator is listening and replied (as opposed to a connection failure).
          context: { emulatorResponded: !!(err as any)?.context?.body },
        });
      }
      throw err;
    }
  }

  public async getInfo(): Promise<GetInfoResponse | void> {
    if (!this.client) {
      this.client = EmulatorRegistry.client(Emulators.DATACONNECT);
    }
    return getInfo(this.client);
  }
}

async function getInfo(client: Client): Promise<GetInfoResponse | void> {
  try {
    const res = await client.get<GetInfoResponse>("emulator/info");
    return res.body;
  } catch (err) {
    return;
  }
}

/**
 * Returns the host:port address of the running Eventarc emulator when the
 * fsceventtriggers experiment is enabled and both the Eventarc and Functions
 * emulators are running, or undefined otherwise.
 */
export function getEventarcEmulatorAddress(): string | undefined {
  if (!isEnabled("fsceventtriggers")) {
    return undefined;
  }
  if (!EmulatorRegistry.isRunning(Emulators.FUNCTIONS)) {
    return undefined;
  }
  if (!EmulatorRegistry.isRunning(Emulators.EVENTARC)) {
    return undefined;
  }
  return EmulatorRegistry.url(Emulators.EVENTARC).host;
}
