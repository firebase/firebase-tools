import {
  Client,
  ClientRequestOptions,
  ClientResponse,
  isQuotaProjectDenied,
  isUserProjectDeniedError,
  markQuotaProjectDenied,
} from "../apiv2";
import { crashlyticsApiOrigin } from "../api";
import * as ensureApiEnabled from "../ensureApiEnabled";
import { FirebaseError, getErrMsg, getError, getErrStatus, isObject } from "../error";
import { logger } from "../logger";
import { AppPlatform, getAppPlatform } from "../management/apps";

export const TIMEOUT = 10000;

const SERVICE_NOT_ACTIVATED_PATTERN = /has not been used in project \S+ before or it is disabled/i;
const REQUIRES_QUOTA_PROJECT_PATTERN = /requires a quota project/i;
const inFlightApiChecks = new Map<string, Promise<void>>();

const CRASHLYTICS_API_CLIENT = new Client({
  urlPrefix: crashlyticsApiOrigin(),
  apiVersion: "v1alpha",
});

async function ensureCrashlyticsApiEnabled(project: string, apiUri: string): Promise<void> {
  const inFlight = inFlightApiChecks.get(project);
  if (inFlight) {
    return inFlight;
  }

  const checkPromise = (async () => {
    try {
      await ensureApiEnabled.ensure(project, apiUri, "crashlytics", /* silent= */ true);
    } finally {
      inFlightApiChecks.delete(project);
    }
  })();

  inFlightApiChecks.set(project, checkPromise);
  return checkPromise;
}

function isServiceNotActivatedError(err: unknown, apiName: string): boolean {
  if (isObject(err) && isObject(err.context) && isObject(err.context.body)) {
    const errorBody = err.context.body.error;
    if (isObject(errorBody) && Array.isArray(errorBody.details)) {
      let matchedOtherService = false;
      for (const detail of errorBody.details) {
        if (isObject(detail) && detail.reason === "SERVICE_NOT_ACTIVATED") {
          const service = isObject(detail.metadata) ? detail.metadata.service : undefined;
          if (service === undefined || service === apiName) {
            return true;
          }
          matchedOtherService = true;
        }
      }
      if (matchedOtherService) {
        return false;
      }
    }
  }
  const msg = getErrMsg(err);
  return (
    (msg.includes(apiName) || msg.includes("Firebase Crashlytics API")) &&
    SERVICE_NOT_ACTIVATED_PATTERN.test(msg)
  );
}

function isUserProjectDeniedFirebaseError(err: unknown): boolean {
  if (getErrStatus(err) !== 403) {
    return false;
  }
  if (isObject(err) && isObject(err.context) && err.context.body !== undefined) {
    if (isUserProjectDeniedError(403, err.context.body)) {
      return true;
    }
  }
  return isUserProjectDeniedError(403, getErrMsg(err));
}

function enrichQuotaProjectError(
  err: unknown,
  quotaProject: string,
  apiName: string,
): FirebaseError {
  const enableUrl = ensureApiEnabled.enableApiURI(quotaProject, apiName);
  return new FirebaseError(
    `${getErrMsg(err)}\n\n` +
      `Crashlytics requires the Firebase Crashlytics API (${apiName}) to be enabled on project ` +
      `'${quotaProject}' (${enableUrl}) and the caller to have the Service Usage Consumer role ` +
      `(roles/serviceusage.serviceUsageConsumer) on that project.`,
    {
      original: getError(err),
      status: 403,
      context: err instanceof FirebaseError ? err.context : undefined,
      exit: err instanceof FirebaseError ? err.exit : undefined,
    },
  );
}

/**
 * Executes a Crashlytics API request after ensuring the Crashlytics API is enabled,
 * delegating `x-goog-user-project` precedence and `USER_PROJECT_DENIED` session fallback
 * to `apiv2` via per-request `defaultQuotaProject`.
 * @param project Project number or project ID for the request target/quota project.
 * @param options Request options for the Crashlytics API client.
 * @return The Crashlytics API client response.
 */
export async function crashlyticsRequest<ReqT, ResT>(
  project: string,
  options: ClientRequestOptions<ReqT>,
): Promise<ClientResponse<ResT>> {
  const explicitEnvQuotaProject = process.env.GOOGLE_CLOUD_QUOTA_PROJECT || undefined;
  const quotaProject = explicitEnvQuotaProject || project;
  const apiUri = crashlyticsApiOrigin();
  const apiName = apiUri.startsWith("http") ? new URL(apiUri).hostname : apiUri;

  if (explicitEnvQuotaProject || !isQuotaProjectDenied(quotaProject)) {
    try {
      await ensureCrashlyticsApiEnabled(quotaProject, apiUri);
    } catch (err: unknown) {
      if (isUserProjectDeniedFirebaseError(err)) {
        if (explicitEnvQuotaProject) {
          throw enrichQuotaProjectError(err, quotaProject, apiName);
        }
        markQuotaProjectDenied(quotaProject);
        logger.debug(
          `[crashlytics] Service Usage check on ${quotaProject} was denied ` +
            "(missing serviceusage.services.use); omitting x-goog-user-project for this session.",
        );
      } else {
        throw err;
      }
    }
  }

  try {
    return await CRASHLYTICS_API_CLIENT.request<ReqT, ResT>({
      ...options,
      defaultQuotaProject: project,
    });
  } catch (err: unknown) {
    if (getErrStatus(err) === 403) {
      if (isServiceNotActivatedError(err, apiName)) {
        ensureApiEnabled.uncacheEnabledAPI(quotaProject, apiName);
        throw enrichQuotaProjectError(err, quotaProject, apiName);
      }
      if (
        isUserProjectDeniedFirebaseError(err) ||
        (!explicitEnvQuotaProject &&
          isQuotaProjectDenied(quotaProject) &&
          REQUIRES_QUOTA_PROJECT_PATTERN.test(getErrMsg(err)))
      ) {
        throw enrichQuotaProjectError(err, quotaProject, apiName);
      }
    }
    throw err;
  }
}

export enum PLATFORM_PATH {
  ANDROID = "topAndroidDevices",
  IOS = "topAppleDevices",
}

/**
 * Extracts the project number from a Firebase App ID.
 */
export function parseProjectNumber(appId: string): string {
  const appIdParts = appId.split(":");
  if (appIdParts.length > 1) {
    return appIdParts[1];
  }
  throw new FirebaseError("Unable to get the projectId from the AppId.");
}

/**
 * Returns the AppPlatform encoded in a Firebase App ID (`1:<projectNumber>:<platform>:<hash>`),
 * or undefined if the App ID is missing or has no recognized platform segment.
 */
export function parseAppPlatform(appId?: string): AppPlatform | undefined {
  const platformSegment = appId?.split(":")[2];
  if (!platformSegment) {
    return undefined;
  }
  try {
    return getAppPlatform(platformSegment);
  } catch {
    return undefined;
  }
}

/**
 * Maps a mobile Firebase App ID to its platform-specific top devices report path.
 */
export function parsePlatform(appId: string): PLATFORM_PATH {
  const appIdParts = appId.split(":");
  if (appIdParts.length < 3) {
    throw new FirebaseError("Unable to get the platform from the AppId.");
  }

  if (appIdParts[2] === "android") {
    return PLATFORM_PATH.ANDROID;
  } else if (appIdParts[2] === "ios") {
    return PLATFORM_PATH.IOS;
  }
  throw new FirebaseError(`Only android or ios apps are supported.`);
}
