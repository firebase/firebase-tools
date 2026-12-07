import { firebaseTelemetryAdminOrigin } from "../api";
import { Client } from "../apiv2";
import { FirebaseError } from "../error";

const API_VERSION = "v1alpha";
export const DEFAULT_LOCATION = "global";

export interface TelemetryConfig {
  name: string;
  appId: string;
  samplingRate: number;
  enablementState?: string;
}

/**
 * Creates or updates a Firebase Telemetry Config resource for an app.
 * Automatically falls back to PATCH if the config already exists (409 ALREADY_EXISTS).
 */
export async function createOrUpdateTelemetryConfig(
  projectId: string,
  appId: string,
  samplingRate = 1,
  location = DEFAULT_LOCATION,
): Promise<TelemetryConfig> {
  const resolvedLocation = (location.trim() || DEFAULT_LOCATION).toLowerCase();
  const client = new Client({
    urlPrefix: firebaseTelemetryAdminOrigin(resolvedLocation),
    apiVersion: API_VERSION,
  });
  const configId = appId.replace(/[:.]/g, "-");
  const configName = `projects/${projectId}/locations/${resolvedLocation}/configs/${configId}`;
  const configBody: TelemetryConfig = {
    name: configName,
    appId,
    samplingRate,
  };

  try {
    const res = await client.post<TelemetryConfig, TelemetryConfig>(
      `/projects/${projectId}/locations/${resolvedLocation}/configs?configId=${configId}`,
      configBody,
    );
    return res.body;
  } catch (err: any) {
    if (err.status === 409) {
      try {
        const patchRes = await client.patch<TelemetryConfig, TelemetryConfig>(
          `/projects/${projectId}/locations/${resolvedLocation}/configs/${configId}?updateMask=samplingRate`,
          configBody,
        );
        return patchRes.body;
      } catch (patchErr: any) {
        const msg = patchErr.message || JSON.stringify(patchErr.body) || patchErr;
        throw new FirebaseError(
          `Failed to patch telemetry config for web app ${appId} (status ${patchErr.status}): ${msg}`,
          { original: patchErr },
        );
      }
    } else if (err.status === 503) {
      throw new FirebaseError(
        "Sorry, Crashlytics is busy right now and can't finish setup. Please try again in a little while.",
        { original: err },
      );
    }
    const msg = err.message || JSON.stringify(err.body) || err;
    throw new FirebaseError(
      `Failed to configure telemetry for web app ${appId} (status ${err.status}): ${msg}`,
      { original: err },
    );
  }
}
