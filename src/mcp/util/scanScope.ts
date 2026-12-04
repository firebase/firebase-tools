import * as os from "os";
import * as path from "path";

export function isTooBroadToScan(dir: string): boolean {
  const resolved = path.resolve(dir);
  if (resolved === path.parse(resolved).root) return true;
  const toHome = path.relative(resolved, os.homedir());
  if (path.isAbsolute(toHome)) return false;
  return toHome !== ".." && !toHome.startsWith(`..${path.sep}`);
}
