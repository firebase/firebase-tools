import * as net from "node:net";
import { PGlite } from "@electric-sql/pglite";

import * as wire from "./pgWire";

const DEFAULT_IDLE_TX_TIMEOUT_MS = 30_000;
// PGlite boots with a single superuser role ("postgres"); client startup `user` is ignored.
const BOOT_USER = "postgres";
const MISSING_STMT_NAME = "__mux_0";
const COPY_FAIL_FRAME = wire.encodeCopyFail(
  "COPY FROM STDIN is not supported by the local PGlite emulator",
);
const EMPTY_QUERY_REPLY = Buffer.concat([
  wire.encodeEmptyQueryResponse(),
  wire.encodeReadyForQuery("I"),
]);
const DEAD_SESSION_MSG = "Database session terminated unexpectedly; restart the emulator.";

const STARTUP_PARAM_ALLOWLIST: ReadonlyMap<string, string> = new Map([
  ["timezone", "TimeZone"],
  ["datestyle", "DateStyle"],
  ["search_path", "search_path"],
]);

const BASE_STARTUP_PARAMS: ReadonlyArray<readonly [string, string]> = [
  ["server_version", wire.SERVER_VERSION],
  ["server_encoding", "UTF8"],
  ["client_encoding", "UTF8"],
  ["standard_conforming_strings", "on"],
  ["integer_datetimes", "on"],
  ["DateStyle", "ISO, MDY"],
];

const SAVE_SESSION_SQL = `
SELECT
  session_user AS session_user,
  current_user AS current_user,
  COALESCE(
    (SELECT pg_catalog.json_agg(pg_catalog.json_build_object('name', name, 'setting', setting))
     FROM pg_catalog.pg_settings
     WHERE source = 'session'
       AND name NOT IN ('role', 'session_authorization', 'is_superuser')),
    '[]'::json
  ) AS settings`;

const RESTORE_SETTINGS_SQL =
  "SELECT pg_catalog.set_config(k, v, false) FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[])) AS t(k, v)";

interface SavedSetting {
  name: string;
  setting: string;
}

/** Optional logger hook for multiplexer warnings. */
export interface MuxLogger {
  warn(message: string): void;
}

/** Configuration options for {@link PGliteMux}. */
export interface PGliteMuxOptions {
  /** Eviction timeout (ms) for an idle tx/batch with waiting callers (0 disables). Defaults to 30000. */
  idleTransactionTimeoutMs?: number;
  logger?: MuxLogger;
}

const quoteIdent = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;

function getErrMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const rec = err as { message?: unknown; name?: unknown; status?: unknown };
    if (typeof rec.message === "string" && rec.message.length > 0) return rec.message;
    if (typeof rec.name === "string") {
      return typeof rec.status === "number" ? `${rec.name}(${rec.status})` : rec.name;
    }
  }
  return String(err);
}

function getPgErrorCode(err: unknown): string | undefined {
  const code =
    typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" && code.length === 5 ? code : undefined;
}

function isWasmCrash(err: unknown): boolean {
  return (
    err instanceof WebAssembly.RuntimeError ||
    (err instanceof TypeError && getPgErrorCode(err) === undefined) ||
    (typeof err === "object" && err !== null && (err as { name?: unknown }).name === "ExitStatus")
  );
}

class MuxClient {
  public readonly frameBuffer = new wire.FrameBuffer();
  public readonly inbox: wire.WireFrame[] = [];
  public readonly stmts = new Map<string, string>();
  public authenticated = false;
  public closed = false;
  public queued = false;
  public processing = false;
  public needsCleanup = false;
  public inExtendedBatch = false;
  public batchAborted = false;
  public savedSessionUser: string | undefined;
  public savedRole: string | undefined;
  public savedSettings: SavedSetting[] = [];

  constructor(
    public readonly id: number,
    public readonly socket: net.Socket,
    private readonly onAuth: (c: MuxClient, params: Record<string, string>) => void,
    private readonly onWork: (c: MuxClient) => void,
    private readonly onClose: (c: MuxClient) => void,
  ) {
    socket.on("data", (chunk: Buffer | string) =>
      this.handleData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
    );
    socket.on("close", () => this.markClosed());
    socket.on("error", () => {
      this.socket.destroy();
      this.markClosed();
    });
  }

  public write(buf: Buffer): void {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return;
    try {
      this.socket.write(buf);
    } catch {
      // Ignore write failures on half-closed sockets; close listener handles cleanup.
    }
  }

  public failAndClose(code: string, message: string): void {
    if (this.closed) return;
    this.write(wire.encodeErrorResponse("FATAL", code, message));
    this.closed = true;
    try {
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
    this.onClose(this);
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose(this);
  }

  private handleData(chunk: Buffer): void {
    if (this.closed) return;
    this.frameBuffer.push(chunk);
    try {
      while (!this.authenticated && !this.closed) {
        const pkt = this.frameBuffer.readStartupPacket();
        if (!pkt) return;
        if (pkt.kind === "ssl" || pkt.kind === "gss") {
          this.write(Buffer.from("N", "ascii"));
          continue;
        }
        if (pkt.kind === "cancel") {
          this.socket.end();
          this.markClosed();
          return;
        }
        this.onAuth(this, pkt.params);
        if (this.closed) return;
      }
      let added = false;
      for (let frame = this.frameBuffer.readMessage(); frame && !this.closed; ) {
        this.inbox.push(frame);
        added = true;
        frame = this.frameBuffer.readMessage();
      }
      if (added && !this.closed) this.onWork(this);
    } catch (err: unknown) {
      this.failAndClose(err instanceof wire.FrameError ? err.code : "08P01", getErrMessage(err));
    }
  }
}

/**
 * Serializes concurrent PostgreSQL v3 clients over a single PGlite session. Client startup `user`
 * is ignored (connections start as `postgres`), custom placeholder GUCs (`SET app.x = ...`) require
 * `SET LOCAL` / `set_config(..., true)`, and `LISTEN`/`NOTIFY` or SQL `PREPARE` are single-session
 * limitations.
 */
export class PGliteMux {
  private readonly idleTimeoutMs: number;
  private readonly logger?: MuxLogger;
  private readonly clients = new Set<MuxClient>();
  private readonly pendingSockets = new Set<net.Socket>();
  private readonly queue: MuxClient[] = [];
  private readonly stopWaiters: Array<() => void> = [];

  private nextClientId = 1;
  private stmtSeq = 0;
  private owner?: MuxClient;
  private lastSessionClient?: MuxClient;
  private backendTxStatus: wire.TxStatus = "I";
  private idleTimer?: NodeJS.Timeout;
  private draining = false;
  private stopped = false;
  private dead = false;
  private stopPromise?: Promise<void>;

  constructor(
    private readonly db: PGlite,
    options: PGliteMuxOptions = {},
  ) {
    const raw = options.idleTransactionTimeoutMs ?? DEFAULT_IDLE_TX_TIMEOUT_MS;
    this.idleTimeoutMs = raw > 0 ? Math.floor(raw) : 0;
    this.logger = options.logger;
  }

  private get unavailable(): boolean {
    return this.stopped || this.dead;
  }

  /** Attaches an incoming TCP socket to the multiplexer. */
  public attach(socket: net.Socket): void {
    // Disable Nagle's algorithm to avoid 40ms delayed-ACK stalls on per-frame extended-query replies.
    socket.setNoDelay(true);
    if (this.stopped) {
      socket.destroy();
      return;
    }
    if (this.dead) {
      this.pendingSockets.add(socket);
      socket.once("close", () => this.pendingSockets.delete(socket));
      socket.on("error", () => undefined);
      socket.end(wire.encodeErrorResponse("FATAL", "57P01", DEAD_SESSION_MSG), () =>
        socket.destroy(),
      );
      return;
    }
    this.pendingSockets.add(socket);
    socket.once("close", () => this.pendingSockets.delete(socket));
    new MuxClient(
      this.nextClientId++,
      socket,
      (c, params) => this.handleAuthenticate(c, params),
      (c) => this.handleClientHasWork(c),
      (c) => this.handleClientDisconnect(c),
    );
  }

  /** Stops accepting work, aborts queued waiters and active clients, and drains in-flight work. */
  public stop(): Promise<void> {
    if (!this.stopPromise) this.stopPromise = this.stopImpl();
    return this.stopPromise;
  }

  private async stopImpl(): Promise<void> {
    this.stopped = true;
    this.abortAll("57P01", "terminating connection due to server shutdown");
    if (this.owner && !this.owner.processing) this.owner = undefined;
    if (this.owner !== undefined) {
      await new Promise<void>((resolve) => this.stopWaiters.push(resolve));
    }
  }

  private markDead(err: unknown): void {
    if (this.dead) return;
    this.dead = true;
    this.logger?.warn(`PGliteMux fatal WASM error: ${getErrMessage(err)}`);
    this.abortAll("57P01", DEAD_SESSION_MSG);
  }

  private abortAll(code: string, clientMessage: string): void {
    this.clearIdleTimer();
    for (const client of this.queue.splice(0)) {
      client.queued = false;
    }
    const fatalFrame = wire.encodeErrorResponse("FATAL", code, clientMessage);
    for (const client of Array.from(this.clients)) {
      client.write(fatalFrame);
      client.closed = true;
      client.socket.destroy();
    }
    this.clients.clear();
    for (const socket of Array.from(this.pendingSockets)) socket.destroy();
    this.pendingSockets.clear();
  }

  private enqueueClient(client: MuxClient): void {
    if (client.queued) return;
    client.queued = true;
    this.queue.push(client);
    this.maybeArmIdleTimer();
    this.pump();
  }

  private handleAuthenticate(client: MuxClient, params: Record<string, string>): void {
    if (this.unavailable) return client.failAndClose("57P01", "server is shutting down");
    const advertised = new Map<string, string>(BASE_STARTUP_PARAMS);
    for (const [key, value] of Object.entries(params)) {
      const canonical = STARTUP_PARAM_ALLOWLIST.get(key.toLowerCase());
      if (!canonical) continue;
      client.savedSettings.push({ name: canonical, setting: value });
      if (canonical === "DateStyle" || canonical === "TimeZone") advertised.set(canonical, value);
    }
    client.authenticated = true;
    this.clients.add(client);
    client.write(
      Buffer.concat([
        wire.encodeAuthOk(),
        ...Array.from(advertised, ([k, v]) => wire.encodeParameterStatus(k, v)),
        wire.encodeBackendKeyData(client.id),
        wire.encodeReadyForQuery("I"),
      ]),
    );
  }

  private handleClientHasWork(client: MuxClient): void {
    if (this.unavailable) return;
    if (this.owner === client) {
      this.clearIdleTimer();
      if (!client.processing) void this.processClientLoop(client);
      return;
    }
    if (
      this.owner !== undefined &&
      !client.queued &&
      !client.closed &&
      !client.inExtendedBatch &&
      !client.batchAborted &&
      !client.needsCleanup
    ) {
      while (
        client.inbox.length > 0 &&
        client.inbox[0].type === wire.FrontendMessage.Query &&
        wire.isEmptyQuery(wire.decodeQuerySql(client.inbox[0].raw))
      ) {
        client.inbox.shift();
        client.write(EMPTY_QUERY_REPLY);
      }
      if (client.inbox.length === 0) return;
    }
    this.enqueueClient(client);
  }

  private handleClientDisconnect(client: MuxClient): void {
    const wasAuthenticated = this.clients.delete(client);
    if (this.unavailable) return;
    if (this.owner === client) {
      this.clearIdleTimer();
      client.needsCleanup = true;
      if (!client.processing) void this.processClientLoop(client);
      return;
    }
    if (!wasAuthenticated) return;
    if (client.stmts.size > 0 || this.lastSessionClient === client || this.clients.size === 0) {
      client.needsCleanup = true;
      this.enqueueClient(client);
    }
    if (this.owner !== undefined && !this.hasLiveWaiters()) {
      this.clearIdleTimer();
    }
  }

  private releaseLock(): void {
    this.clearIdleTimer();
    this.owner = undefined;
    this.pump();
  }

  private pump(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.owner === undefined && !this.unavailable) {
        const next = this.queue.shift();
        if (!next) break;
        next.queued = false;
        if (next.closed && !next.needsCleanup) continue;
        this.owner = next;
        void this.processClientLoop(next);
        break;
      }
      if (this.owner === undefined && this.unavailable) {
        for (const resolve of this.stopWaiters.splice(0)) resolve();
      }
    } finally {
      this.draining = false;
    }
  }

  private hasLiveWaiters(): boolean {
    return this.queue.some((c) => !c.closed);
  }

  private maybeArmIdleTimer(): void {
    if (this.idleTimeoutMs <= 0 || this.idleTimer !== undefined || this.unavailable) return;
    if (!this.owner || this.owner.processing || !this.hasLiveWaiters()) {
      return;
    }
    if (this.backendTxStatus === "I" && !this.owner.inExtendedBatch) return;
    const target = this.owner;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (
        this.unavailable ||
        this.owner !== target ||
        target.processing ||
        !this.hasLiveWaiters()
      ) {
        return;
      }
      if (this.backendTxStatus !== "I" || target.inExtendedBatch) {
        target.failAndClose(
          "25P03",
          "terminating connection due to idle transaction or stalled batch while other connections are waiting",
        );
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private async execRawCopy(payload: Buffer, requireNonEmpty = false): Promise<Buffer> {
    if (this.dead) throw new Error("PGlite WASM runtime is dead");
    try {
      // Copy out of Emscripten HEAPU8 so subsequent WASM calls cannot overwrite the buffer.
      const copy = Buffer.from(await this.db.execProtocolRaw(payload));
      if (requireNonEmpty && copy.length === 0) {
        throw new Error("PGlite returned an empty wire response");
      }
      return copy;
    } catch (err: unknown) {
      this.markDead(err);
      throw err;
    }
  }

  private scanReply(buf: Buffer, stripRfq: boolean): wire.BackendScanResult {
    const scan = wire.scanBackendResponse(buf, stripRfq);
    if (scan.txStatus) this.backendTxStatus = scan.txStatus;
    return scan;
  }

  private async processClientLoop(client: MuxClient): Promise<void> {
    if (client.processing) return;
    client.processing = true;
    try {
      if (!client.closed && !this.unavailable && this.lastSessionClient !== client) {
        if (!(await this.handoffSessionTo(client))) {
          await this.cleanupClient(client, false);
          this.releaseLock();
          return;
        }
      }
      while (!client.closed && !this.unavailable) {
        const frame = client.inbox.shift();
        if (!frame || (await this.handleFrame(client, frame))) break;
      }
      if (client.closed) {
        await this.cleanupClient(client, false);
        this.releaseLock();
        return;
      }
      if (this.unavailable) {
        this.releaseLock();
        return;
      }
      if (this.backendTxStatus !== "I" || client.inExtendedBatch) return;
      if (client.inbox.length > 0 && !client.queued) {
        client.queued = true;
        this.queue.push(client);
      }
      this.releaseLock();
    } catch (err: unknown) {
      if (err instanceof wire.FrameError) {
        client.failAndClose(err.code, err.message);
        await this.cleanupClient(client, true);
      } else {
        if (isWasmCrash(err)) this.markDead(err);
        if (!this.dead) {
          this.logger?.warn(`PGliteMux client #${client.id} error: ${getErrMessage(err)}`);
          client.failAndClose("XX000", `internal multiplexer error: ${getErrMessage(err)}`);
          await this.cleanupClient(client, true);
        }
      }
      this.releaseLock();
    } finally {
      client.processing = false;
      if (this.owner === client && !this.unavailable) {
        if (client.closed || client.inbox.length > 0) {
          queueMicrotask(() => void this.processClientLoop(client));
        } else {
          this.maybeArmIdleTimer();
        }
      }
    }
  }

  private async handleFrame(client: MuxClient, frame: wire.WireFrame): Promise<boolean> {
    switch (frame.type) {
      case wire.FrontendMessage.Terminate:
        client.closed = true;
        client.socket.end();
        this.clients.delete(client);
        return true;

      case wire.FrontendMessage.Query: {
        const sql = wire.decodeQuerySql(frame.raw);
        const resetCmd = !client.inExtendedBatch ? wire.matchSessionResetCommand(sql) : undefined;
        if (resetCmd === "DEALLOCATE ALL" && this.backendTxStatus !== "E") {
          if (this.clients.size === 1) {
            const reply = await this.execRawCopy(frame.raw, true);
            const scan = this.scanReply(reply, false);
            if (!scan.sawError) client.stmts.clear();
            client.write(scan.payload);
          } else {
            await this.deallocateClientStatements(client);
            client.write(
              Buffer.concat([
                wire.encodeCommandComplete("DEALLOCATE ALL"),
                wire.encodeReadyForQuery(this.backendTxStatus),
              ]),
            );
          }
          return this.backendTxStatus === "I" && this.queue.length > 0;
        }
        if (resetCmd === "DISCARD ALL" && this.backendTxStatus === "I") {
          if (this.clients.size === 1) {
            const reply = await this.execRawCopy(frame.raw, true);
            const scan = this.scanReply(reply, false);
            if (!scan.sawError) {
              client.stmts.clear();
              client.savedSessionUser = undefined;
              client.savedRole = undefined;
              client.savedSettings = [];
              this.lastSessionClient = undefined;
              // PGlite 0.4.6 treats RESET SESSION AUTHORIZATION (part of DISCARD ALL) as a no-op.
              await this.execRawCopy(
                wire.encodeQuery(`SET SESSION AUTHORIZATION ${quoteIdent(BOOT_USER)}`),
                true,
              );
            }
            client.write(scan.payload);
          } else {
            await this.deallocateClientStatements(client);
            client.savedSessionUser = undefined;
            client.savedRole = undefined;
            client.savedSettings = [];
            await this.resetBackendSession();
            client.write(
              Buffer.concat([
                wire.encodeCommandComplete("DISCARD ALL"),
                wire.encodeReadyForQuery("I"),
              ]),
            );
          }
          return this.queue.length > 0;
        }
        const payload = client.batchAborted
          ? frame.raw
          : Buffer.concat([frame.raw, COPY_FAIL_FRAME]);
        const reply = await this.execRawCopy(payload, !client.batchAborted);
        const scan = this.scanReply(reply, false);
        if (scan.sawReadyForQuery) {
          client.inExtendedBatch = false;
          client.batchAborted = false;
        }
        if (scan.payload.length > 0) client.write(scan.payload);
        return this.backendTxStatus === "I" && !client.inExtendedBatch && this.queue.length > 0;
      }

      case wire.FrontendMessage.Sync: {
        const reply = await this.execRawCopy(frame.raw, true);
        const scan = this.scanReply(reply, false);
        client.write(scan.payload);
        if (scan.sawReadyForQuery || !scan.sawError) {
          client.inExtendedBatch = false;
          client.batchAborted = false;
        }
        return this.backendTxStatus === "I" && this.queue.length > 0;
      }

      case wire.FrontendMessage.Flush:
        await this.handleExtendedMessage(client, frame);
        return this.backendTxStatus === "I" && !client.inExtendedBatch && this.queue.length > 0;

      case wire.FrontendMessage.Parse:
      case wire.FrontendMessage.Bind:
      case wire.FrontendMessage.Describe:
      case wire.FrontendMessage.Execute:
      case wire.FrontendMessage.Close:
        await this.handleExtendedMessage(client, frame);
        return false;

      case wire.FrontendMessage.CopyData:
      case wire.FrontendMessage.CopyDone:
      case wire.FrontendMessage.CopyFail:
        return false;

      default:
        client.failAndClose("08P01", `unsupported wire message type: 0x${frame.type.toString(16)}`);
        return true;
    }
  }

  private async handleExtendedMessage(client: MuxClient, frame: wire.WireFrame): Promise<void> {
    if (frame.type !== wire.FrontendMessage.Flush) client.inExtendedBatch = true;
    if (client.batchAborted) return;

    let wireToSend = frame.raw;
    let parsedStmt: { origName: string; wireName: string } | undefined;
    let closedOrigName: string | undefined;

    if (frame.type === wire.FrontendMessage.Parse) {
      const parsed = wire.rewriteParseFrame(frame.raw, (orig) =>
        orig === ""
          ? `__mux_${++this.stmtSeq}`
          : client.stmts.get(orig) ?? `__mux_${++this.stmtSeq}`,
      );
      // Unnamed statements overwrite in PG, but namespaced names are named in PGlite and raise 42P05 unless closed first.
      const prevUnnamed = parsed.origName === "" ? client.stmts.get("") : undefined;
      if (prevUnnamed !== undefined) {
        await this.execRawCopy(wire.encodeClose("S", prevUnnamed));
        client.stmts.delete("");
      }
      wireToSend = parsed.rewritten;
      parsedStmt = { origName: parsed.origName, wireName: parsed.wireName };
    } else if (frame.type === wire.FrontendMessage.Bind) {
      wireToSend = wire.rewriteBindFrame(
        frame.raw,
        (orig) => client.stmts.get(orig) ?? MISSING_STMT_NAME,
      );
    } else if (
      frame.type === wire.FrontendMessage.Describe ||
      frame.type === wire.FrontendMessage.Close
    ) {
      const decoded = wire.decodeDescribeOrClose(frame.raw);
      if (decoded.target === "S") {
        wireToSend = wire.rewriteDescribeOrClose(
          frame.raw,
          client.stmts.get(decoded.name) ?? MISSING_STMT_NAME,
        );
        if (frame.type === wire.FrontendMessage.Close) closedOrigName = decoded.name;
      }
    } else if (frame.type === wire.FrontendMessage.Execute) {
      wireToSend = Buffer.concat([frame.raw, COPY_FAIL_FRAME]);
    }

    const scan = this.scanReply(await this.execRawCopy(wireToSend), true);
    if (scan.payload.length > 0) client.write(scan.payload);
    if (scan.sawError) {
      client.batchAborted = true;
    } else {
      if (parsedStmt !== undefined) client.stmts.set(parsedStmt.origName, parsedStmt.wireName);
      if (closedOrigName !== undefined) client.stmts.delete(closedOrigName);
    }
  }

  private async handoffSessionTo(incoming: MuxClient): Promise<boolean> {
    if (!(await this.saveAndResetOutgoingSession())) return false;
    const hasSavedState =
      incoming.savedSettings.length > 0 ||
      incoming.savedSessionUser !== undefined ||
      incoming.savedRole !== undefined;
    if (hasSavedState) {
      try {
        if (incoming.savedSettings.length > 0) {
          const res = await this.db.query(RESTORE_SETTINGS_SQL, [
            incoming.savedSettings.map((s) => s.name),
            incoming.savedSettings.map((s) => s.setting),
          ]);
          if (res.rows.length === 0) {
            this.markDead(new Error("PGlite returned an empty response while restoring settings"));
            return false;
          }
        }
        if (incoming.savedSessionUser) {
          await this.db.exec(`SET SESSION AUTHORIZATION ${quoteIdent(incoming.savedSessionUser)};`);
        }
        if (incoming.savedRole) {
          await this.db.exec(`SET ROLE ${quoteIdent(incoming.savedRole)};`);
        }
      } catch (err: unknown) {
        if (isWasmCrash(err)) {
          this.markDead(err);
          return false;
        }
        // Security invariant: never allow a client to fall back to superuser on failed restore.
        await this.resetBackendSession().catch(() => undefined);
        this.lastSessionClient = undefined;
        incoming.failAndClose(
          getPgErrorCode(err) ?? "28000",
          `failed to restore session state: ${getErrMessage(err)}`,
        );
        return false;
      }
    }
    this.lastSessionClient = incoming;
    return true;
  }

  private async saveAndResetOutgoingSession(): Promise<boolean> {
    if (this.lastSessionClient === undefined) return true;
    const outgoing = this.lastSessionClient;
    if (!outgoing.closed) {
      try {
        const res = await this.db.query<{
          session_user: string;
          current_user: string;
          settings: SavedSetting[];
        }>(SAVE_SESSION_SQL);
        if (res.rows.length === 0) {
          this.markDead(new Error("PGlite returned an empty response while saving session"));
          return false;
        }
        const row = res.rows[0];
        const sessionUser = row?.session_user || BOOT_USER;
        const currentUser = row?.current_user || sessionUser;
        outgoing.savedSessionUser = sessionUser !== BOOT_USER ? sessionUser : undefined;
        outgoing.savedRole = currentUser !== sessionUser ? currentUser : undefined;
        outgoing.savedSettings = Array.isArray(row?.settings) ? row.settings : [];
      } catch (err: unknown) {
        if (isWasmCrash(err)) {
          this.markDead(err);
          return false;
        }
        this.lastSessionClient = undefined;
        this.logger?.warn(
          `PGliteMux failed to save session for client #${outgoing.id}: ${getErrMessage(err)}`,
        );
        outgoing.failAndClose(
          getPgErrorCode(err) ?? "XX000",
          `failed to save session state: ${getErrMessage(err)}`,
        );
      }
    }
    try {
      await this.resetBackendSession();
    } catch (err: unknown) {
      if (isWasmCrash(err)) {
        this.markDead(err);
        return false;
      }
      throw err;
    }
    this.lastSessionClient = undefined;
    return true;
  }

  private async resetBackendSession(): Promise<void> {
    const reply = await this.execRawCopy(
      wire.encodeQuery(`SET SESSION AUTHORIZATION ${quoteIdent(BOOT_USER)}; RESET ALL;`),
      true,
    );
    if (this.scanReply(reply, false).sawError) {
      throw new Error("failed to reset backend session");
    }
  }

  private async rollbackSafely(): Promise<void> {
    try {
      const rb = await this.execRawCopy(wire.encodeQuery("ROLLBACK"), true);
      this.backendTxStatus = wire.scanBackendResponse(rb, false).txStatus ?? "I";
    } catch {
      this.backendTxStatus = "I";
    }
  }

  private async deallocateClientStatements(client: MuxClient): Promise<void> {
    if (client.stmts.size === 0) return;
    const frames = Array.from(client.stmts.values(), (name) => wire.encodeClose("S", name));
    frames.push(wire.encodeSync());
    client.stmts.clear();
    this.scanReply(await this.execRawCopy(Buffer.concat(frames), true), false);
  }

  private async cleanupClient(client: MuxClient, forceReset: boolean): Promise<void> {
    client.needsCleanup = false;
    if (this.unavailable) return;
    const run = async (op: () => Promise<void>): Promise<void> => {
      if (!forceReset) return op();
      try {
        await op();
      } catch {
        // Bounded single-pass reset ignores secondary errors.
      }
    };

    if (client.inExtendedBatch || forceReset) {
      await run(async () => {
        if (client.inExtendedBatch && !client.batchAborted) {
          // Force uncommitted extended-query writes to roll back at Sync instead of committing.
          await this.execRawCopy(wire.encodeParse("__mux_abort", "ABORT_BATCH"));
        }
        this.scanReply(await this.execRawCopy(wire.encodeSync(), true), false);
      });
      client.inExtendedBatch = false;
      client.batchAborted = false;
    }
    if (this.backendTxStatus !== "I" || forceReset) await this.rollbackSafely();

    if (!forceReset && this.clients.size === 0) {
      client.stmts.clear();
      // Separate statements because DISCARD ALL cannot run inside an implicit multi-statement tx.
      await this.execRawCopy(
        wire.encodeQuery(`SET SESSION AUTHORIZATION ${quoteIdent(BOOT_USER)}`),
        true,
      );
      await this.execRawCopy(wire.encodeQuery("DISCARD ALL"), true);
      this.lastSessionClient = undefined;
      return;
    }

    if (client.stmts.size > 0) {
      await run(() => this.deallocateClientStatements(client));
      client.stmts.clear();
    }
    if (forceReset || this.lastSessionClient === client) {
      await run(() => this.resetBackendSession());
      this.lastSessionClient = undefined;
    }
  }
}
