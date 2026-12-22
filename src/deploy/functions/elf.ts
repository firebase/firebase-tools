import * as fs from "fs";
import * as path from "path";

import { FirebaseError } from "../../error";
import { logger } from "../../logger";

/** Program loaders present on the Cloud Run x86-64 base image. */
export const CLOUD_RUN_LOADERS: readonly string[] = [
  "/lib64/ld-linux-x86-64.so.2",
  "/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2",
];

const ELF_HEADER_SIZE = 64;
const ELFCLASS64 = 2;
const ELFDATA2LSB = 1;
const EM_X86_64 = 62;
const PT_INTERP = 3;
const PROGRAM_HEADER_SIZE = 56;
const MAX_INTERP_SIZE = 4096;
// fs read lengths above 2^31 abort the Node process instead of throwing.
const MAX_PROGRAM_HEADERS_SIZE = 64 * 1024;

/**
 * Result of inspecting a file's ELF program headers. `undefined` means the file is not a
 * readable ELF64 x86-64 binary, so nothing can be said about it.
 */
export type ElfInterpreter = { interpreter: string | undefined } | undefined;

/** Reads the PT_INTERP path of an ELF64 little-endian x86-64 file. */
export async function readElfInterpreter(filePath: string): Promise<ElfInterpreter> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const { size } = await handle.stat();
    const header = await readAt(handle, 0, ELF_HEADER_SIZE, size);
    if (
      !header ||
      header.readUInt32BE(0) !== 0x7f454c46 ||
      header[4] !== ELFCLASS64 ||
      header[5] !== ELFDATA2LSB ||
      header.readUInt16LE(0x12) !== EM_X86_64
    ) {
      return undefined;
    }
    const phoff = Number(header.readBigUInt64LE(0x20));
    const phentsize = header.readUInt16LE(0x36);
    const phnum = header.readUInt16LE(0x38);
    if (phentsize < PROGRAM_HEADER_SIZE || phentsize * phnum > MAX_PROGRAM_HEADERS_SIZE) {
      return undefined;
    }
    const programHeaders = await readAt(handle, phoff, phentsize * phnum, size);
    if (!programHeaders) {
      return undefined;
    }
    for (let i = 0; i < phnum; i++) {
      const ph = programHeaders.subarray(i * phentsize);
      if (ph.readUInt32LE(0) !== PT_INTERP) {
        continue;
      }
      const offset = Number(ph.readBigUInt64LE(8));
      const filesz = Number(ph.readBigUInt64LE(32));
      if (filesz > MAX_INTERP_SIZE) {
        return undefined;
      }
      const interp = await readAt(handle, offset, filesz, size);
      if (!interp) {
        return undefined;
      }
      const nul = interp.indexOf(0);
      return { interpreter: interp.subarray(0, nul === -1 ? interp.length : nul).toString() };
    }
    return { interpreter: undefined };
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

async function readAt(
  handle: fs.promises.FileHandle,
  offset: number,
  length: number,
  fileSize: number,
): Promise<Buffer | undefined> {
  if (offset + length > fileSize) {
    return undefined;
  }
  const buf = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buf, 0, length, offset);
  return bytesRead === length ? buf : undefined;
}

/**
 * Throws if the executable at `relPath` under `sourceDir` names a program loader that does not
 * exist on Cloud Run, since such a container exits with ENOENT before the function starts.
 */
export async function assertExecutableCanRunOnCloudRun(
  sourceDir: string,
  relPath: string,
): Promise<void> {
  const result = await readElfInterpreter(path.join(sourceDir, relPath));
  if (!result) {
    logger.debug(`Skipping program loader check for ${relPath}: not a readable ELF64 x86-64 file.`);
    return;
  }
  if (result.interpreter === undefined || CLOUD_RUN_LOADERS.includes(result.interpreter)) {
    return;
  }
  throw new FirebaseError(
    `The Dart executable ${relPath} cannot run on Cloud Run. It requires the program loader ` +
      `${result.interpreter}, which does not exist there. Make sure "dart" on your PATH is the official ` +
      `Dart SDK, then deploy again. On NixOS, enable programs.nix-ld so the official SDK can run locally.`,
  );
}
