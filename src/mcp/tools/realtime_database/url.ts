import * as path from "node:path";

/**
 * Builds the REST URL for a Realtime Database path.
 *
 * Any query string on `databaseUrl` (e.g. the emulator's `?ns=<instance>`)
 * is kept, and the data path is appended to the pathname rather than to the
 * end of the whole URL string, where it would end up inside the query.
 */
export function getRtdbRequestUrl(
  databaseUrl: string | undefined,
  projectId: string | undefined,
  dataPath: string,
): URL {
  const dbUrl = new URL(
    databaseUrl || `https://${projectId}-default-rtdb.us-central1.firebasedatabase.app`,
  );
  dbUrl.pathname = path.posix.join(dbUrl.pathname, `${dataPath}.json`);
  return dbUrl;
}
