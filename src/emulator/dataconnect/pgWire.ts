/** PostgreSQL v3 wire-protocol framing and codecs. */

export const MAX_STARTUP_PACKET_BYTES = 10_000;
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;
export const SSL_REQUEST_CODE = 80877103;
export const GSSENC_REQUEST_CODE = 80877104;
export const CANCEL_REQUEST_CODE = 80877102;
export const PROTOCOL_V3_MAJOR = 3;
export const SERVER_VERSION = "17.5 (PGlite 0.4.6)";

export const FrontendMessage = {
  Query: 0x51,
  Parse: 0x50,
  Bind: 0x42,
  Describe: 0x44,
  Execute: 0x45,
  Close: 0x43,
  CopyData: 0x64,
  CopyDone: 0x63,
  CopyFail: 0x66,
  Sync: 0x53,
  Flush: 0x48,
  Terminate: 0x58,
} as const;

export const BackendMessage = {
  Authentication: 0x52,
  ParameterStatus: 0x53,
  BackendKeyData: 0x4b,
  CommandComplete: 0x43,
  CopyInResponse: 0x47,
  EmptyQueryResponse: 0x49,
  ReadyForQuery: 0x5a,
  ErrorResponse: 0x45,
} as const;

export type TxStatus = "I" | "T" | "E";
export interface WireFrame {
  type: number;
  raw: Buffer;
}

export type StartupPacket =
  | { kind: "ssl" }
  | { kind: "gss" }
  | { kind: "cancel" }
  | { kind: "startup"; params: Record<string, string> };

/** Protocol framing error carrying a PostgreSQL SQLSTATE code. */
export class FrameError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FrameError";
  }
}

/** O(n) streaming reassembler for PostgreSQL v3 wire frames. */
export class FrameBuffer {
  private chunks: Buffer[] = [];
  private headOffset = 0;
  private totalBytes = 0;

  public push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  public readStartupPacket(): StartupPacket | undefined {
    if (this.totalBytes < 4) return undefined;
    const len = this.peekInt32BE(0);
    if (len < 8 || len > MAX_STARTUP_PACKET_BYTES) {
      throw new FrameError("08P01", `invalid startup packet length: ${len}`);
    }
    if (this.totalBytes < len) return undefined;
    const buf = this.consume(len);
    const code = buf.readInt32BE(4);
    if (code === SSL_REQUEST_CODE || code === GSSENC_REQUEST_CODE) {
      if (len !== 8) throw new FrameError("08P01", "invalid negotiation packet length");
      return { kind: code === SSL_REQUEST_CODE ? "ssl" : "gss" };
    }
    if (code === CANCEL_REQUEST_CODE) {
      if (len !== 16) throw new FrameError("08P01", "invalid CancelRequest length");
      return { kind: "cancel" };
    }
    const major = code >>> 16;
    if (major !== PROTOCOL_V3_MAJOR) {
      throw new FrameError("0A000", `unsupported frontend protocol ${major}.${code & 0xffff}`);
    }
    const params: Record<string, string> = {};
    for (let pos = 8; pos < len && buf[pos] !== 0; ) {
      const keyEnd = buf.indexOf(0, pos);
      if (keyEnd === -1) throw new FrameError("08P01", "unterminated startup parameter key");
      const valEnd = buf.indexOf(0, keyEnd + 1);
      if (valEnd === -1) throw new FrameError("08P01", "unterminated startup parameter value");
      params[buf.toString("utf8", pos, keyEnd)] = buf.toString("utf8", keyEnd + 1, valEnd);
      pos = valEnd + 1;
    }
    return { kind: "startup", params };
  }

  public readMessage(): WireFrame | undefined {
    if (this.totalBytes < 5) return undefined;
    const len = this.peekInt32BE(1);
    if (len < 4 || len > MAX_FRAME_BYTES) {
      throw new FrameError("08P01", `invalid message length: ${len}`);
    }
    if (this.totalBytes < 1 + len) return undefined;
    const raw = this.consume(1 + len);
    return { type: raw[0], raw };
  }

  private peekInt32BE(offset: number): number {
    let val = 0;
    for (let b = 0; b < 4; b++) {
      let rem = offset + b;
      for (let i = 0; i < this.chunks.length; i++) {
        const start = i === 0 ? this.headOffset : 0;
        const avail = this.chunks[i].length - start;
        if (rem < avail) {
          val = (val << 8) | this.chunks[i][start + rem];
          break;
        }
        rem -= avail;
      }
    }
    return val;
  }

  private consume(byteCount: number): Buffer {
    this.totalBytes -= byteCount;
    const first = this.chunks[0];
    if (first.length - this.headOffset >= byteCount) {
      const out = first.subarray(this.headOffset, this.headOffset + byteCount);
      this.headOffset += byteCount;
      if (this.headOffset === first.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      return out;
    }
    const out = Buffer.allocUnsafe(byteCount);
    for (let written = 0; written < byteCount; ) {
      const chunk = this.chunks[0];
      const take = Math.min(byteCount - written, chunk.length - this.headOffset);
      chunk.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.headOffset += take;
      if (this.headOffset === chunk.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }
}

function encodeFrame(type: number, ...parts: Buffer[]): Buffer {
  const body = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  const header = Buffer.allocUnsafe(5);
  header[0] = type;
  header.writeInt32BE(4 + body.length, 1);
  return body.length === 0 ? header : Buffer.concat([header, body]);
}

const cstr = (value: string): Buffer => Buffer.from(`${value}\0`, "utf8");

function replaceSlice(frame: Buffer, start: number, end: number, replacement: string): Buffer {
  return encodeFrame(
    frame[0],
    frame.subarray(5, start),
    Buffer.from(replacement, "utf8"),
    frame.subarray(end),
  );
}

export const encodeAuthOk = (): Buffer =>
  encodeFrame(BackendMessage.Authentication, Buffer.alloc(4));
export const encodeParameterStatus = (name: string, value: string): Buffer =>
  encodeFrame(BackendMessage.ParameterStatus, cstr(name), cstr(value));
export const encodeCommandComplete = (tag: string): Buffer =>
  encodeFrame(BackendMessage.CommandComplete, cstr(tag));
export const encodeEmptyQueryResponse = (): Buffer =>
  encodeFrame(BackendMessage.EmptyQueryResponse);
export const encodeReadyForQuery = (status: TxStatus): Buffer =>
  encodeFrame(BackendMessage.ReadyForQuery, Buffer.from(status, "ascii"));
export const encodeQuery = (sql: string): Buffer => encodeFrame(FrontendMessage.Query, cstr(sql));
export const encodeParse = (stmtName: string, sql: string): Buffer =>
  encodeFrame(FrontendMessage.Parse, cstr(stmtName), cstr(sql), Buffer.from([0, 0]));
export const encodeClose = (target: "S" | "P", stmtName: string): Buffer =>
  encodeFrame(FrontendMessage.Close, Buffer.from(target, "ascii"), cstr(stmtName));
export const encodeCopyFail = (message: string): Buffer =>
  encodeFrame(FrontendMessage.CopyFail, cstr(message));
export const encodeSync = (): Buffer => encodeFrame(FrontendMessage.Sync);

/** Encodes BackendKeyData ('K'). */
export function encodeBackendKeyData(pid: number): Buffer {
  const body = Buffer.alloc(8);
  body.writeInt32BE(pid | 0, 0);
  return encodeFrame(BackendMessage.BackendKeyData, body);
}

/** Encodes ErrorResponse ('E'). */
export function encodeErrorResponse(
  severity: "ERROR" | "FATAL",
  code: string,
  message: string,
): Buffer {
  return encodeFrame(
    BackendMessage.ErrorResponse,
    Buffer.from(`S${severity}\0V${severity}\0C${code}\0M${message}\0\0`, "utf8"),
  );
}

/** Decodes SQL text from a frontend Query ('Q') frame. */
export function decodeQuerySql(frame: Buffer): string {
  const end = frame.indexOf(0, 5);
  return frame.toString("utf8", 5, end === -1 ? frame.length : end);
}

/** Rewrites only the statement name in a Parse ('P') frame, preserving raw SQL bytes. */
export function rewriteParseFrame(
  frame: Buffer,
  mapName: (origName: string) => string,
): { rewritten: Buffer; origName: string; wireName: string } {
  const nameEnd = frame.indexOf(0, 5);
  if (nameEnd === -1) throw new FrameError("08P01", "malformed Parse: missing name terminator");
  const queryEnd = frame.indexOf(0, nameEnd + 1);
  if (queryEnd === -1) throw new FrameError("08P01", "malformed Parse: missing query terminator");
  const origName = frame.toString("utf8", 5, nameEnd);
  const wireName = mapName(origName);
  return {
    rewritten: replaceSlice(frame, 5, nameEnd, wireName),
    origName,
    wireName,
  };
}

/** Rewrites the statement name in a Bind ('B') frame while keeping portal and params intact. */
export function rewriteBindFrame(frame: Buffer, mapName: (origName: string) => string): Buffer {
  const portalEnd = frame.indexOf(0, 5);
  if (portalEnd === -1) throw new FrameError("08P01", "malformed Bind: missing portal terminator");
  const stmtStart = portalEnd + 1;
  const stmtEnd = frame.indexOf(0, stmtStart);
  if (stmtEnd === -1) throw new FrameError("08P01", "malformed Bind: missing statement terminator");
  const origName = frame.toString("utf8", stmtStart, stmtEnd);
  return replaceSlice(frame, stmtStart, stmtEnd, mapName(origName));
}

/** Decodes a Describe ('D') or Close ('C') frame. */
export function decodeDescribeOrClose(frame: Buffer): { target: "S" | "P"; name: string } {
  if (frame.length < 7) throw new FrameError("08P01", "malformed Describe/Close message");
  const target = String.fromCharCode(frame[5]);
  if (target !== "S" && target !== "P") {
    throw new FrameError("08P01", `invalid Describe/Close target: ${target}`);
  }
  const nameEnd = frame.indexOf(0, 6);
  if (nameEnd === -1) throw new FrameError("08P01", "malformed Describe/Close: missing terminator");
  return { target, name: frame.toString("utf8", 6, nameEnd) };
}

/** Rewrites the target name in a Describe ('D') or Close ('C') frame. */
export function rewriteDescribeOrClose(frame: Buffer, newName: string): Buffer {
  return encodeFrame(frame[0], frame.subarray(5, 6), cstr(newName));
}

export interface BackendScanResult {
  sawError: boolean;
  sawReadyForQuery: boolean;
  txStatus?: TxStatus;
  payload: Buffer;
}

/** Scans a raw PGlite response buffer, stripping CopyInResponse (and optionally ReadyForQuery). */
export function scanBackendResponse(buf: Buffer, stripRfq: boolean): BackendScanResult {
  let sawError = false;
  let sawReadyForQuery = false;
  let txStatus: TxStatus | undefined;
  let kept: Buffer[] | undefined;
  for (let off = 0; off + 5 <= buf.length; ) {
    const type = buf[off];
    const len = buf.readInt32BE(off + 1);
    const end = off + 1 + len;
    if (len < 4 || end > buf.length) break;
    let strip = false;
    if (type === BackendMessage.ErrorResponse) {
      sawError = true;
    } else if (type === BackendMessage.CopyInResponse) {
      strip = true;
    } else if (type === BackendMessage.ReadyForQuery && len === 5) {
      sawReadyForQuery = true;
      const st = String.fromCharCode(buf[off + 5]);
      if (st === "I" || st === "T" || st === "E") txStatus = st;
      if (stripRfq) strip = true;
    }
    if (strip) {
      if (kept === undefined) kept = off > 0 ? [buf.subarray(0, off)] : [];
    } else if (kept !== undefined) {
      kept.push(buf.subarray(off, end));
    }
    off = end;
  }
  return {
    sawError,
    sawReadyForQuery,
    txStatus,
    payload: kept === undefined ? buf : Buffer.concat(kept),
  };
}

const EMPTY_QUERY_RE = /^(?:[\s;]|--[^\r\n]*(?=[\r\n]|$))*$/;
const LEADING_SQL_TRIVIA = /^(?:\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)+/;
const SESSION_RESET_RE = /^(deallocate(?:\s+prepare)?|discard)\s+all\s*;?$/i;

/** Matches empty simple queries (only whitespace, semicolons, and `--` comments). */
export function isEmptyQuery(sql: string): boolean {
  return EMPTY_QUERY_RE.test(sql);
}

/** Matches standalone DEALLOCATE [PREPARE] ALL or DISCARD ALL queries. */
export function matchSessionResetCommand(
  sql: string,
): "DEALLOCATE ALL" | "DISCARD ALL" | undefined {
  const match = SESSION_RESET_RE.exec(sql.replace(LEADING_SQL_TRIVIA, "").trim());
  if (!match) return undefined;
  return match[1].toLowerCase().startsWith("discard") ? "DISCARD ALL" : "DEALLOCATE ALL";
}
