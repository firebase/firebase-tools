import {
  Client,
  ClientRequestOptions,
  ClientResponse,
  GOOG_USER_PROJECT_HEADER,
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
// Temporary Crashlytics-only session fallback cache for projects where
// firebasecrashlytics.googleapis.com is disabled or cannot be enabled. Kept
// separate from apiv2's project-wide deniedQuotaProjects (USER_PROJECT_DENIED)
// so a disabled Crashlytics API does not suppress x-goog-user-project for
// other APIs. API enablement on the app's project may be required in the future.
const unactivatedApiProjects = new Set<string>();

/**
 * Clears cached Crashlytics-only disabled-API fallback state. Intended for unit tests only.
 */
export function resetCrashlyticsApiFallbackCacheForTests(): void {
  unactivatedApiProjects.clear();
}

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

function isServiceUsagePermissionError(err: unknown): boolean {
  if (getErrStatus(err) === 403) {
    return true;
  }
  if (!isObject(err) || !isObject(err.context) || !isObject(err.context.body)) {
    return false;
  }
  const errorBody = err.context.body.error;
  return (
    isObject(errorBody) && (errorBody.status === "PERMISSION_DENIED" || errorBody.code === 403)
  );
}

function isServiceUsageEnableError(err: unknown): boolean {
  const errMsg = getErrMsg(err);
  if (errMsg.startsWith("Permissions denied enabling") || errMsg.includes(":enable")) {
    return true;
  }
  if (!isObject(err) || !isObject(err.context) || !isObject(err.context.response)) {
    return false;
  }
  const responseUrl = err.context.response.url;
  return typeof responseUrl === "string" && responseUrl.includes(":enable");
}

function handleCrashlytics403Error(
  err: unknown,
  quotaProject: string,
  apiName: string,
  canFallback: boolean,
): void {
  if (getErrStatus(err) !== 403) {
    return;
  }
  if (isServiceNotActivatedError(err, apiName)) {
    ensureApiEnabled.uncacheEnabledAPI(quotaProject, apiName);
    throw enrichQuotaProjectError(err, quotaProject, apiName);
  }
  const usedFallback =
    canFallback && (isQuotaProjectDenied(quotaProject) || unactivatedApiProjects.has(quotaProject));
  if (
    isUserProjectDeniedFirebaseError(err) ||
    (usedFallback && REQUIRES_QUOTA_PROJECT_PATTERN.test(getErrMsg(err)))
  ) {
    throw enrichQuotaProjectError(err, quotaProject, apiName);
  }
}

/**
 * Executes a Crashlytics API request after ensuring the Crashlytics API is enabled,
 * delegating `x-goog-user-project` precedence and `USER_PROJECT_DENIED` session fallback
 * to `apiv2` via per-request `defaultQuotaProject`. Temporarily also falls back to
 * omitting `x-goog-user-project` for the session when `firebasecrashlytics.googleapis.com`
 * is not enabled or cannot be enabled (unless `GOOGLE_CLOUD_QUOTA_PROJECT` or an explicit
 * `x-goog-user-project` header is set).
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
  const hasExplicitHeader = new Headers(options.headers).has(GOOG_USER_PROJECT_HEADER);
  const canFallback = !explicitEnvQuotaProject && !hasExplicitHeader;
  const apiUri = crashlyticsApiOrigin();
  const apiName = apiUri.startsWith("http") ? new URL(apiUri).hostname : apiUri;
  let omitQuotaProject =
    canFallback && (isQuotaProjectDenied(quotaProject) || unactivatedApiProjects.has(quotaProject));

  if (!omitQuotaProject) {
    try {
      await ensureCrashlyticsApiEnabled(quotaProject, apiUri);
    } catch (err: unknown) {
      if (isUserProjectDeniedFirebaseError(err)) {
        if (canFallback) {
          markQuotaProjectDenied(quotaProject);
          omitQuotaProject = true;
          logger.debug(
            `[crashlytics] Service Usage check on ${quotaProject} was denied ` +
              "(missing serviceusage.services.use); omitting x-goog-user-project for this session.",
          );
        } else if (explicitEnvQuotaProject) {
          throw enrichQuotaProjectError(err, quotaProject, apiName);
        } else {
          throw err;
        }
      } else if (canFallback && isServiceUsagePermissionError(err)) {
        if (isServiceUsageEnableError(err)) {
          unactivatedApiProjects.add(quotaProject);
          omitQuotaProject = true;
          logger.debug(
            `[crashlytics] Unable to enable ${apiName} on ${quotaProject}; temporarily omitting ` +
              `${GOOG_USER_PROJECT_HEADER} for this session (API enablement may be required in the future).`,
          );
        } else {
          logger.debug(
            `[crashlytics] Service Usage check on ${quotaProject} was denied; proceeding to API request.`,
          );
        }
      } else {
        throw err;
      }
    }
  }

  const sendWithoutQuotaProject = async (): Promise<ClientResponse<ResT>> => {
    try {
      return await CRASHLYTICS_API_CLIENT.request<ReqT, ResT>({
        ...options,
        ignoreQuotaProject: true,
      });
    } catch (err: unknown) {
      handleCrashlytics403Error(err, quotaProject, apiName, canFallback);
      throw err;
    }
  };

  if (omitQuotaProject) {
    return sendWithoutQuotaProject();
  }

  try {
    return await CRASHLYTICS_API_CLIENT.request<ReqT, ResT>({
      ...options,
      defaultQuotaProject: project,
    });
  } catch (err: unknown) {
    if (canFallback && getErrStatus(err) === 403 && isServiceNotActivatedError(err, apiName)) {
      ensureApiEnabled.uncacheEnabledAPI(quotaProject, apiName);
      unactivatedApiProjects.add(quotaProject);
      logger.debug(
        `[crashlytics] ${apiName} is not enabled on ${quotaProject}; temporarily retrying without ` +
          `${GOOG_USER_PROJECT_HEADER} for this session (API enablement may be required in the future).`,
      );
      return sendWithoutQuotaProject();
    }
    handleCrashlytics403Error(err, quotaProject, apiName, canFallback);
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
