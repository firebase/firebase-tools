import { realtimeOriginOrEmulatorOrCustomUrl } from "../../../database/api";
import { FirebaseError, getErrMsg, getError } from "../../../error";
import { getDefaultDatabaseInstance } from "../../../getDefaultDatabaseInstance";
import { getDatabaseInstanceDetails } from "../../../management/database";
import { getDatabaseUrl } from "../../../utils";

async function lookUpDefaultInstance(
  projectId: string,
): Promise<{ instance: string; databaseUrl: string } | undefined> {
  try {
    const instance = await getDefaultDatabaseInstance(projectId);
    if (!instance) return undefined;
    const { databaseUrl } = await getDatabaseInstanceDetails(projectId, instance);
    return { instance, databaseUrl };
  } catch (err: unknown) {
    throw new FirebaseError(
      `Could not look up the default Realtime Database instance. ${getErrMsg(err)} ` +
        "Use the `firebase_login` tool if you are not logged in, or pass `databaseUrl`.",
      { original: getError(err) },
    );
  }
}

export async function getDefaultDatabaseRequestUrl(
  projectId: string,
  dataPath: string,
): Promise<URL> {
  if (!projectId) {
    throw new FirebaseError(
      "No active project to find a default Realtime Database instance for. " +
        "Use the `firebase_update_environment` tool to set a project ID, or pass `databaseUrl`.",
    );
  }

  const found = await lookUpDefaultInstance(projectId);
  if (!found) {
    throw new FirebaseError(
      `No default Realtime Database instance found for project ${projectId}. ` +
        "Run `firebase init database` to create one, or pass `databaseUrl`.",
    );
  }

  const origin = realtimeOriginOrEmulatorOrCustomUrl(found.databaseUrl);
  const requestUrl = new URL(getDatabaseUrl(origin, found.instance, "/"));
  requestUrl.pathname = `${dataPath}.json`;
  return requestUrl;
}
