import * as fs from "fs";
import * as os from "os";
import * as path from "path";

function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved
      ? resolved
      : path.join(canonicalPath(parent), path.basename(resolved));
  }
}

export function isTooBroadToScan(dir: string): boolean {
  const resolved = canonicalPath(dir);
  if (resolved === path.parse(resolved).root) return true;
  const toHome = path.relative(resolved, canonicalPath(os.homedir()));
  if (path.isAbsolute(toHome)) return false;
  return toHome !== ".." && !toHome.startsWith(`..${path.sep}`);
}
