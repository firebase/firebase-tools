import {
  Client,
  ClientRequestOptions,
  ClientResponse,
  GOOG_USER_PROJECT_HEADER,
  isUserProjectDeniedError,
} from "../apiv2";
import { crashlyticsApiOrigin } from "../api";
import * as ensureApiEnabled from "../ensureApiEnabled";
import { FirebaseError, getErrMsg, getError, getErrStatus, isObject } from "../error";
import { logger } from "../logger";
import { AppPlatform, getAppPlatform } from "../management/apps";

export const TIMEOUT = 10000;

const SERVICE_NOT_ACTIVATED_PATTERN = /has not been used in project|is disabled/i;
const REQUIRES_QUOTA_PROJECT_PATTERN = /requires a quota project/i;
const inFlightApiChecks = new Map<string, Promise<void>>();
// Temporary Crashlytics-only session fallback cache for projects where x-goog-user-project
// failed on USER_PROJECT_DENIED or missing API enablement. Falling back when the API is not
// enabled is temporary and API enablement on the app's project may be required at a future date.
const fallbackQuotaProjects = new Set<string>();

/**
 * Clears cached quota-project fallback state. Intended for unit tests only.
 */
export function resetCrashlyticsQuotaProjectCacheForTests(): void {
  fallbackQuotaProjects.clear();
}

export const CRASHLYTICS_API_CLIENT = new Client({
  urlPrefix: crashlyticsApiOrigin(),
  apiVersion: "v1alpha",
});

/**
 * Ensures `firebasecrashlytics.googleapis.com` is enabled on the target project,
 * deduplicating concurrent in-flight checks per project.
 * @param project Project ID or project number.
 */
export async function ensureCrashlyticsApiEnabled(project: string): Promise<void> {
  const apiUri = crashlyticsApiOrigin();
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

function isServiceNotActivatedError(err: unknown): boolean {
  if (isObject(err) && isObject(err.context) && isObject(err.context.body)) {
    const errorBody = err.context.body.error;
    if (isObject(errorBody) && Array.isArray(errorBody.details)) {
      for (const detail of errorBody.details) {
        if (isObject(detail) && detail.reason === "SERVICE_NOT_ACTIVATED") {
          return true;
        }
      }
    }
  }
  return SERVICE_NOT_ACTIVATED_PATTERN.test(getErrMsg(err));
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

function isRequiresQuotaProjectError(err: unknown): boolean {
  return REQUIRES_QUOTA_PROJECT_PATTERN.test(getErrMsg(err));
}

function isServiceUsagePermissionOrActivationError(err: unknown): boolean {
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

function withQuotaProjectHeader(
  headers: HeadersInit | undefined,
  quotaProject: string,
): HeadersInit {
  if (!headers) {
    return { [GOOG_USER_PROJECT_HEADER]: quotaProject };
  }
  if (headers instanceof Headers) {
    const merged = new Headers(headers);
    if (!merged.has(GOOG_USER_PROJECT_HEADER)) {
      merged.set(GOOG_USER_PROJECT_HEADER, quotaProject);
    }
    return merged;
  }
  if (Array.isArray(headers)) {
    const hasHeader = headers.some(([key]) => key.toLowerCase() === GOOG_USER_PROJECT_HEADER);
    return hasHeader ? headers : [...headers, [GOOG_USER_PROJECT_HEADER, quotaProject]];
  }
  const hasHeader = Object.keys(headers).some(
    (key) => key.toLowerCase() === GOOG_USER_PROJECT_HEADER,
  );
  return hasHeader ? headers : { ...headers, [GOOG_USER_PROJECT_HEADER]: quotaProject };
}

function handleCrashlytics403Error(err: unknown, quotaProject: string, apiName: string): void {
  if (getErrStatus(err) !== 403) {
    return;
  }
  if (isServiceNotActivatedError(err)) {
    ensureApiEnabled.uncacheEnabledAPI(quotaProject, apiName);
    throw enrichQuotaProjectError(err, quotaProject, apiName);
  }
  if (
    isUserProjectDeniedFirebaseError(err) ||
    (fallbackQuotaProjects.has(quotaProject) && isRequiresQuotaProjectError(err))
  ) {
    throw enrichQuotaProjectError(err, quotaProject, apiName);
  }
}

/**
 * Executes a Crashlytics API request after ensuring the Crashlytics API is enabled,
 * attaching `x-goog-user-project` for the target project and temporarily falling back
 * without `x-goog-user-project` when the caller lacks `serviceusage.services.use` or
 * cannot enable `firebasecrashlytics.googleapis.com` (API enablement may be required at
 * a future date).
 * @param project Project number or project ID for the request target/quota project.
 * @param options Request options for `CRASHLYTICS_API_CLIENT`.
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
  let useFallbackWithoutQuotaProject =
    !explicitEnvQuotaProject && fallbackQuotaProjects.has(quotaProject);

  if (!useFallbackWithoutQuotaProject) {
    try {
      await ensureCrashlyticsApiEnabled(quotaProject);
    } catch (err: unknown) {
      if (!explicitEnvQuotaProject && isServiceUsagePermissionOrActivationError(err)) {
        // Temporary Crashlytics-only fallback: omitting x-goog-user-project when the Crashlytics
        // API is disabled or cannot be enabled is temporary, and API enablement on the app's
        // project may be required at a future date.
        const isEnableError = isServiceUsageEnableError(err);
        if (isEnableError || isUserProjectDeniedFirebaseError(err)) {
          fallbackQuotaProjects.add(quotaProject);
          useFallbackWithoutQuotaProject = true;
          const reason = isEnableError
            ? `Unable to enable ${apiName} on ${quotaProject}`
            : `Service Usage check on ${quotaProject} failed with USER_PROJECT_DENIED`;
          logger.debug(
            `[crashlytics] ${reason}; temporarily omitting ${GOOG_USER_PROJECT_HEADER} for this ` +
              "session (API enablement may be required at a future date).",
          );
        } else {
          logger.debug(
            `[crashlytics] Service Usage check on ${quotaProject} was denied; proceeding to API ` +
              "request.",
          );
        }
      } else if (
        getErrStatus(err) === 403 &&
        (isServiceNotActivatedError(err) || isUserProjectDeniedFirebaseError(err))
      ) {
        throw enrichQuotaProjectError(err, quotaProject, apiName);
      } else {
        throw err;
      }
    }
  }

  const requestWithoutQuotaHeader = (): Promise<ClientResponse<ResT>> =>
    CRASHLYTICS_API_CLIENT.request<ReqT, ResT>({
      ...options,
      ignoreQuotaProject: true,
    });

  const requestWithQuotaHeader = (): Promise<ClientResponse<ResT>> =>
    CRASHLYTICS_API_CLIENT.request<ReqT, ResT>({
      ...options,
      headers: withQuotaProjectHeader(options.headers, project),
    });

  if (useFallbackWithoutQuotaProject) {
    try {
      return await requestWithoutQuotaHeader();
    } catch (err: unknown) {
      handleCrashlytics403Error(err, quotaProject, apiName);
      throw err;
    }
  }

  try {
    return await requestWithQuotaHeader();
  } catch (err: unknown) {
    const isServiceNotActivated = getErrStatus(err) === 403 && isServiceNotActivatedError(err);
    if (
      !explicitEnvQuotaProject &&
      (isUserProjectDeniedFirebaseError(err) || isServiceNotActivated)
    ) {
      if (isServiceNotActivated) {
        ensureApiEnabled.uncacheEnabledAPI(quotaProject, apiName);
      }
      // Temporary Crashlytics-only fallback: falling back when the API is not enabled
      // (SERVICE_NOT_ACTIVATED) is temporary and API enablement may be required at a future date.
      fallbackQuotaProjects.add(quotaProject);
      logger.debug(
        `[crashlytics] ${GOOG_USER_PROJECT_HEADER} (${quotaProject}) failed ` +
          `(${isServiceNotActivated ? "API not enabled" : "missing serviceusage.services.use"}); ` +
          `temporarily retrying without ${GOOG_USER_PROJECT_HEADER} for this session ` +
          "(API enablement may be required at a future date).",
      );
      try {
        return await requestWithoutQuotaHeader();
      } catch (retryErr: unknown) {
        handleCrashlytics403Error(retryErr, quotaProject, apiName);
        throw retryErr;
      }
    }
    handleCrashlytics403Error(err, quotaProject, apiName);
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
