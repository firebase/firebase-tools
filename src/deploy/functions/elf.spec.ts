import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { FirebaseError } from "../../error";
import { assertExecutableCanRunOnCloudRun, readElfInterpreter } from "./elf";

const NIX_LOADER = "/nix/store/abc123-glibc-2.40-66/lib/ld-linux-x86-64.so.2";

interface ElfOptions {
  interpreter?: string;
  elfClass?: number;
  machine?: number;
}

/** Builds a minimal ELF64 LE file: header, a PT_LOAD entry, and an optional PT_INTERP entry. */
function buildElf(opts: ElfOptions = {}): Buffer {
  const phoff = 64;
  const phentsize = 56;
  const headers = opts.interpreter === undefined ? 1 : 2;
  const interpOffset = phoff + phentsize * headers;
  const interp = Buffer.from(`${opts.interpreter ?? ""}\0`);
  const buf = Buffer.alloc(interpOffset + (opts.interpreter === undefined ? 0 : interp.length));

  buf.writeUInt32BE(0x7f454c46, 0);
  buf[4] = opts.elfClass ?? 2;
  buf[5] = 1;
  buf[6] = 1;
  buf.writeUInt16LE(2, 0x10);
  buf.writeUInt16LE(opts.machine ?? 62, 0x12);
  buf.writeBigUInt64LE(BigInt(phoff), 0x20);
  buf.writeUInt16LE(64, 0x34);
  buf.writeUInt16LE(phentsize, 0x36);
  buf.writeUInt16LE(headers, 0x38);

  buf.writeUInt32LE(1, phoff);
  if (opts.interpreter !== undefined) {
    const ph = phoff + phentsize;
    buf.writeUInt32LE(3, ph);
    buf.writeBigUInt64LE(BigInt(interpOffset), ph + 8);
    buf.writeBigUInt64LE(BigInt(interp.length), ph + 32);
    interp.copy(buf, interpOffset);
  }
  return buf;
}

describe("elf", () => {
  let tmpDir: string;

  function write(contents: Buffer | string, rel = "bin/server"): string {
    const file = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return rel;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "elf-spec-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("readElfInterpreter", () => {
    it("returns the PT_INTERP path", async () => {
      const rel = write(buildElf({ interpreter: NIX_LOADER }));
      expect(await readElfInterpreter(path.join(tmpDir, rel))).to.deep.equal({
        interpreter: NIX_LOADER,
      });
    });

    it("returns no interpreter for a statically linked binary", async () => {
      const rel = write(buildElf());
      expect(await readElfInterpreter(path.join(tmpDir, rel))).to.deep.equal({
        interpreter: undefined,
      });
    });

    it("returns undefined for a missing file", async () => {
      expect(await readElfInterpreter(path.join(tmpDir, "missing"))).to.be.undefined;
    });

    it("returns undefined for a non-ELF file", async () => {
      const rel = write("#!/bin/sh\necho hi\n".padEnd(128, " "));
      expect(await readElfInterpreter(path.join(tmpDir, rel))).to.be.undefined;
    });

    it("returns undefined for a 32-bit ELF", async () => {
      const rel = write(buildElf({ interpreter: NIX_LOADER, elfClass: 1 }));
      expect(await readElfInterpreter(path.join(tmpDir, rel))).to.be.undefined;
    });

    it("returns undefined for a non-x86-64 ELF", async () => {
      const rel = write(buildElf({ interpreter: NIX_LOADER, machine: 183 }));
      expect(await readElfInterpreter(path.join(tmpDir, rel))).to.be.undefined;
    });

    it("returns undefined for a truncated header", async () => {
      const rel = write(buildElf({ interpreter: NIX_LOADER }).subarray(0, 40));
      expect(await readElfInterpreter(path.join(tmpDir, rel))).to.be.undefined;
    });

    it("returns undefined for a directory", async () => {
      fs.mkdirSync(path.join(tmpDir, "bin/server/a"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "bin/server/b"));
      expect(await readElfInterpreter(path.join(tmpDir, "bin/server"))).to.be.undefined;
    });

    it("returns undefined when the program header table is larger than 64 KiB", async () => {
      const elf = buildElf();
      elf.writeUInt16LE(2000, 0x38);
      const rel = write(Buffer.concat([elf, Buffer.alloc(56 * 2000)]));
      expect(await readElfInterpreter(path.join(tmpDir, rel))).to.be.undefined;
    });

    it("returns undefined when the interpreter string is cut off", async () => {
      const full = buildElf({ interpreter: NIX_LOADER });
      const rel = write(full.subarray(0, full.length - 10));
      expect(await readElfInterpreter(path.join(tmpDir, rel))).to.be.undefined;
    });
  });

  describe("assertExecutableCanRunOnCloudRun", () => {
    for (const loader of [
      "/lib64/ld-linux-x86-64.so.2",
      "/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2",
    ]) {
      it(`accepts the standard loader ${loader}`, async () => {
        const rel = write(buildElf({ interpreter: loader }));
        await expect(assertExecutableCanRunOnCloudRun(tmpDir, rel)).to.be.fulfilled;
      });
    }

    it("accepts a statically linked binary", async () => {
      const rel = write(buildElf());
      await expect(assertExecutableCanRunOnCloudRun(tmpDir, rel)).to.be.fulfilled;
    });

    it("accepts a file it cannot inspect", async () => {
      const rel = write("not an elf".padEnd(128, " "));
      await expect(assertExecutableCanRunOnCloudRun(tmpDir, rel)).to.be.fulfilled;
    });

    it("rejects a binary whose loader is under /nix/store", async () => {
      const rel = write(buildElf({ interpreter: NIX_LOADER }));
      await expect(assertExecutableCanRunOnCloudRun(tmpDir, rel)).to.be.rejectedWith(
        FirebaseError,
        `The Dart executable bin/server cannot run on Cloud Run. It requires the program ` +
          `loader ${NIX_LOADER}, which does not exist there. Make sure "dart" on your PATH is the official ` +
          `Dart SDK, then deploy again. On NixOS, enable programs.nix-ld so the official SDK can run locally.`,
      );
    });

    it("rejects any other non-standard loader", async () => {
      const rel = write(buildElf({ interpreter: "/opt/glibc/lib/ld-linux-x86-64.so.2" }));
      await expect(assertExecutableCanRunOnCloudRun(tmpDir, rel)).to.be.rejectedWith(
        FirebaseError,
        "/opt/glibc/lib/ld-linux-x86-64.so.2",
      );
    });

    it("rejects an empty loader path", async () => {
      const rel = write(buildElf({ interpreter: "" }));
      await expect(assertExecutableCanRunOnCloudRun(tmpDir, rel)).to.be.rejectedWith(
        FirebaseError,
        "cannot run on Cloud Run",
      );
    });
  });
});
