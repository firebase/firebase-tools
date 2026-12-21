import { Client } from "./apiv2";
import { configstore } from "./configstore";
import { firebaseApiOrigin, hostingApiOrigin } from "./api";
import { needProjectId } from "./projectUtils";
import { logger } from "./logger";
import { Constants } from "./emulator/constants";
import { AppPlatform, listFirebaseApps } from "./management/apps";
import { RC } from "./rc";
import { last } from "./utils";

export interface WebConfigOptions {
  project?: string;
  projectId?: string;
  rc?: RC;
  site?: string;
}

export interface WebConfig {
  projectId: string;
  appId?: string;
  databaseURL?: string;
  storageBucket?: string;
  locationId?: string;
  apiKey?: string;
  authDomain?: string;
  messagingSenderId?: string;
}

/**
 * See
 * https://firebase.google.com/docs/reference/hosting/rest/v1beta1/projects.sites#Site
 */
interface Site {
  name: string;
  defaultUrl: string;
  appId?: string;
  labels?: Record<string, string>;
  type: "DEFAULT_SITE" | "USER_SITE" | "SITE_UNSPECIFIED";
}

interface ListSitesResponse {
  sites?: Site[];
  nextPageToken?: string;
}

const apiClient = new Client({ urlPrefix: firebaseApiOrigin(), auth: true, apiVersion: "v1beta1" });
const hostingApiClient = new Client({
  urlPrefix: hostingApiOrigin(),
  auth: true,
  apiVersion: "v1beta1",
});

const CONFIGSTORE_KEY = "webconfig";

function setCachedWebSetup(projectId: string, config: WebConfig): void {
  const allConfigs = configstore.get(CONFIGSTORE_KEY) || {};
  allConfigs[projectId] = config;
  configstore.set(CONFIGSTORE_KEY, allConfigs);
}

/**
 * Get the last known WebConfig from the cache.
 * @param options CLI options.
 * @return web app configuration, or undefined.
 */
export function getCachedWebSetup(options: WebConfigOptions): WebConfig | undefined {
  const projectId = needProjectId(options);
  const allConfigs = configstore.get(CONFIGSTORE_KEY) || {};
  return allConfigs[projectId];
}

/**
 * Recursively list all hosting sites for a given project.
 */
async function listAllSites(projectId: string, nextPageToken?: string): Promise<Site[]> {
  const queryParams: Record<string, string> = nextPageToken ? { pageToken: nextPageToken } : {};
  const res = await hostingApiClient.get<ListSitesResponse>(`/projects/${projectId}/sites`, {
    queryParams,
  });

  const sites = res.body.sites ?? [];
  if (res.body.nextPageToken) {
    const remainder = await listAllSites(projectId, res.body.nextPageToken);
    return [...sites, ...remainder];
  }

  return sites;
}

/**
 * Resolve the Web App ID from the target Hosting site (or default site), falling
 * back to the project's sole Web App when the Hosting site is not linked to an app.
 */
async function resolveAppId(projectId: string, siteId?: string): Promise<string | undefined> {
  try {
    const sites = await listAllSites(projectId);
    const targetSite = siteId
      ? sites.find((s) => last(s.name.split("/")) === siteId)
      : sites.find((s) => s.type === "DEFAULT_SITE");
    if (targetSite?.appId) {
      return targetSite.appId;
    }
  } catch (e: unknown) {
    logger.debug("Failed to list hosting sites", e);
  }

  try {
    const webApps = await listFirebaseApps(projectId, AppPlatform.WEB);
    if (webApps.length === 1 && webApps[0].appId) {
      return webApps[0].appId;
    }
    if (webApps.length > 1) {
      logger.debug(
        `Project ${projectId} has ${webApps.length} web apps and no app is linked to the hosting site; ` +
          "falling back to project-level web config without appId.",
      );
    }
  } catch (e: unknown) {
    logger.debug("Failed to list Firebase web apps", e);
  }

  return undefined;
}

/**
 * Construct a fake configuration based on the project ID.
 */
export function constructDefaultWebSetup(projectId: string): WebConfig {
  return {
    projectId,
    databaseURL: `https://${projectId}.firebaseio.com`,
    storageBucket: `${projectId}.appspot.com`,
    apiKey: "fake-api-key",
    authDomain: `${projectId}.firebaseapp.com`,
  };
}

/**
 * TODO: deprecate this function in favor of `getAppConfig()` in `/src/management/apps.ts`
 * @param options CLI options.
 * @return web app configuration.
 */
export async function fetchWebSetup(options: WebConfigOptions): Promise<WebConfig> {
  const projectId = needProjectId(options);

  // When using the emulators with a fake project ID, use a fake web config
  if (Constants.isDemoProject(projectId)) {
    return constructDefaultWebSetup(projectId);
  }

  const resolvedAppId = await resolveAppId(projectId, options.site);

  // Get the web app config for the appId, or use the '-' special value if the appId is not known
  const appId = resolvedAppId || "-";
  const res = await apiClient.get<WebConfig>(`/projects/${projectId}/webApps/${appId}/config`);
  const config = res.body;

  if (!config.appId && resolvedAppId) {
    config.appId = resolvedAppId;
  }

  setCachedWebSetup(config.projectId, config);
  return config;
}
