import * as clc from "colorette";
import * as Table from "cli-table3";

import { Command } from "../command";
import { needProjectId, needProjectNumber } from "../projectUtils";
import { requireAuth } from "../requireAuth";
import { requirePermissions } from "../requirePermissions";
import { logger } from "../logger";
import { promiseWithSpinner } from "../utils";
import { AppPlatform, listFirebaseApps } from "../management/apps";
import { batchGetProviderConfigs } from "../appcheck/api";
import { ProviderConfig, ProviderType } from "../appcheck/types";
import {
  ATTESTATION_PROVIDERS,
  PROVIDER_META,
  isConfigured,
  providersForPlatform,
} from "../appcheck/providers";
import { Options } from "../options";

interface AppRow {
  appId: string;
  platform: string;
  displayName: string;
  providers: ProviderType[];
}

/** The app id sits in the middle of a config resource name. */
function appIdFromConfigName(name?: string): string {
  return name?.split("/apps/")[1]?.split("/")[0] ?? "";
}

export const command = new Command("appcheck:apps:list")
  .description("list apps with their App Check attestation providers")
  .help(
    `shows every app in the project with the App Check providers that are set up for it.

Use this to see which apps are ready before turning enforcement on with \`appcheck:services:set\`.

The Providers column only lists providers that can be confirmed from the App Check config API alone. App Attest and Play Integrity are left out of this column because confirming whether they are configured also requires Firebase app metadata from Firedata (appleTeamId for iOS; Android SHA-256 certificate fingerprints and Play Integrity enablement). Use \`appcheck:providers:list --app <appId>\` to see their settings.`,
  )
  .before(requireAuth)
  .before(requirePermissions, [
    // Provider config permissions are per provider; there is no single
    // appCheckConfig permission. Verified against testIamPermissions.
    "firebaseappcheck.appAttestConfig.get",
    "firebaseappcheck.deviceCheckConfig.get",
    "firebaseappcheck.playIntegrityConfig.get",
    "firebaseappcheck.recaptchaEnterpriseConfig.get",
  ])
  .action(async (options: Options): Promise<AppRow[]> => {
    const projectId = needProjectId(options);
    const projectNumber = await needProjectNumber(options);

    const { apps, configsByProvider } = await promiseWithSpinner(async () => {
      const appList = await listFirebaseApps(projectId, AppPlatform.ANY);
      if (appList.length === 0) {
        return {
          apps: appList,
          configsByProvider: new Map<ProviderType, ProviderConfig[]>(),
        };
      }
      // One batchGet per provider covers matching apps (chunked at 100 per call),
      // so a project with ten apps costs up to four calls instead of forty.
      const configLists = await Promise.all(
        ATTESTATION_PROVIDERS.map((provider) => {
          const matchingAppIds = appList
            .filter((a) => PROVIDER_META[provider].platforms.some((p) => p === a.platform))
            .map((a) => a.appId);
          return batchGetProviderConfigs(projectNumber, provider, matchingAppIds);
        }),
      );
      return {
        apps: appList,
        configsByProvider: new Map(ATTESTATION_PROVIDERS.map((p, i) => [p, configLists[i]])),
      };
    }, "Reading apps and App Check providers");

    const rows: AppRow[] = apps.map((app) => {
      const providers = providersForPlatform(app.platform).filter((provider) => {
        const config = configsByProvider
          .get(provider)
          ?.find((c) => appIdFromConfigName(c.name) === app.appId);
        // Only the providers we can confirm from the App Check config API alone.
        // isConfigured returns null for App Attest and Play Integrity because
        // confirming them also requires Firedata app metadata (appleTeamId for
        // iOS; Android SHA-256 fingerprints and Play Integrity enablement).
        return Boolean(config && isConfigured(provider, config));
      });
      return {
        appId: app.appId,
        platform: app.platform,
        displayName: app.displayName ?? "",
        providers,
      };
    });

    if (rows.length === 0) {
      logger.info(clc.bold(`No apps found in project ${projectId}.`));
      return rows;
    }

    const table = new Table({
      head: ["App ID", "Platform", "Display Name", "Providers"],
      style: { head: ["green"] },
    });
    for (const row of rows) {
      table.push([
        clc.bold(row.appId),
        row.platform,
        row.displayName,
        row.providers.length ? row.providers.join(", ") : "not configured",
      ]);
    }
    logger.info(table.toString());

    return rows;
  });
