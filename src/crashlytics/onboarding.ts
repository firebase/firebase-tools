import * as clc from "colorette";
import { ensure } from "../ensureApiEnabled";
import { FirebaseError, getErrMsg } from "../error";
import * as experiments from "../experiments";
import { checkBillingEnabled, enableBilling } from "../gcp/cloudbilling";
import { AlertPolicy } from "../gcp/cloudmonitoring";
import { enableAlerts } from "./alerts";
import { createOrUpdateTelemetryConfig, TelemetryConfig } from "./firebasetelemetry";
import { AlertType } from "./types";
import { logLabeledBullet, logLabeledSuccess, logLabeledWarning } from "../utils";
import { updateAppApiKeyRestriction } from "../gcp/apikeys";
import { provisionTraceStorage } from "../gcp/cloudtrace";
import { AppPlatform, getAppConfig } from "../management/apps";
import { logger } from "../logger";
import { checkbox } from "../prompt";
import { requireAuth } from "../requireAuth";

export const CRASHLYTICS_TELEMETRY_SERVICE = "firebasetelemetry.googleapis.com";
export const CRASHLYTICS_TELEMETRY_ADMIN_SERVICE = "firebasetelemetryadmin.googleapis.com";
export const CRASHLYTICS_SERVICE = "firebasecrashlytics.googleapis.com";
export const CLIENT_TELEMETRY_SERVICE = "clienttelemetry.googleapis.com";
export const API_KEYS_SERVICE = "apikeys.googleapis.com";
export const CLOUD_MONITORING_SERVICE = "monitoring.googleapis.com";
export const CLOUD_TRACE_SERVICE = "cloudtrace.googleapis.com";

export const CRASHLYTICS_WEB_DOCS_URL =
  "https://firebase.google.com/docs/crashlytics/get-started?platform=web";
export const GCP_PRICING_URL = "https://cloud.google.com/pricing";
export const CRASHLYTICS_AGENT_SKILL_COMMAND =
  "npx skills add firebase/agent-skills --skill firebase-crashlytics";

const CLOUD_LOGGING_FREE_TIER =
  "Cloud Logging (crash & telemetry storage): first 50 GiB/project/month free";
const CLOUD_TRACE_FREE_TIER = "Cloud Trace (Breadcrumbs): first 2.5M spans/month free";
const CLOUD_STORAGE_FREE_TIER = "Cloud Storage (source maps): first 5 GiB-months/month free";

export interface SetupWebResult {
  config: TelemetryConfig;
  alertPolicies?: AlertPolicy[];
}

export interface SetupWebOptions {
  nonInteractive?: boolean;
  user?: { email?: string };
  location?: string;
}

async function resolveAuthenticatedUserEmail(
  options: SetupWebOptions,
): Promise<string | undefined> {
  if (options.user?.email) {
    return options.user.email;
  }
  try {
    return (await requireAuth(options)) ?? undefined;
  } catch (err: unknown) {
    logger.debug(`[crashlytics] Failed to resolve authenticated user email: ${getErrMsg(err)}`);
    return undefined;
  }
}

function logServiceAndFreeTierDisclosure(breadcrumbsEnabled: boolean): void {
  const serviceLines: readonly string[] = [
    CLOUD_LOGGING_FREE_TIER,
    ...(breadcrumbsEnabled ? [CLOUD_TRACE_FREE_TIER] : []),
    CLOUD_STORAGE_FREE_TIER,
  ];
  logLabeledBullet(
    "crashlytics",
    "Crashlytics for Web uses Google Cloud services on the Blaze plan (free tiers apply):",
  );
  for (const line of serviceLines) {
    logger.info(`  - ${line}`);
  }
  logger.info(`  Pricing details: ${GCP_PRICING_URL}`);
}

function logSetupNextSteps(breadcrumbsEnabled: boolean): void {
  const initStep = breadcrumbsEnabled
    ? [
        "  1. Initialize Crashlytics with Breadcrumbs in your web app:",
        '       import { getCrashlytics, breadcrumbs } from "firebase/crashlytics";',
        "       getCrashlytics(app, { features: [breadcrumbs()] });",
      ]
    : [
        "  1. Initialize Crashlytics in your web app:",
        '       import { getCrashlytics } from "firebase/crashlytics";',
        "       getCrashlytics(app);",
      ];
  const agentPrompt = breadcrumbsEnabled
    ? '"Set up Firebase Crashlytics with Breadcrumbs for this web app."'
    : '"Set up Firebase Crashlytics for this web app."';

  const lines: readonly string[] = [
    "",
    clc.bold("Next steps:"),
    ...initStep,
    "  2. Router tracking: For React Router, Angular, TanStack Router, or Next.js, use the framework integration for automatic route tracking and error capture.",
    `  3. Full setup guide: ${CRASHLYTICS_WEB_DOCS_URL}`,
    "  4. Using an AI coding agent? Install the Firebase Crashlytics skill:",
    `       ${CRASHLYTICS_AGENT_SKILL_COMMAND}`,
    `     Then ask: ${agentPrompt}`,
  ];
  for (const line of lines) {
    logger.info(line);
  }
}

async function maybeConfigureEmailAlerts(
  projectId: string,
  appId: string,
  options: SetupWebOptions,
): Promise<AlertPolicy[] | undefined> {
  if (options.nonInteractive) {
    return undefined;
  }

  const userEmail = await resolveAuthenticatedUserEmail(options);
  if (!userEmail) {
    logLabeledWarning(
      "crashlytics",
      "Unable to determine authenticated user email for alert setup. You can configure alerts later in the Firebase Console.",
    );
    return undefined;
  }

  const selectedAlerts = await checkbox<AlertType>({
    message: "Which email alerts would you like to enable? (Optional)",
    choices: [
      {
        name: "New issues (Notify when a new issue is detected)",
        value: AlertType.ALERT_TYPE_NEW_ISSUE,
        checked: true,
      },
      {
        name: "Regressed issues (Notify when a closed issue reoccurs)",
        value: AlertType.ALERT_TYPE_REGRESSED_ISSUE,
        checked: true,
      },
    ],
  });

  if (selectedAlerts.length === 0) {
    return undefined;
  }

  logLabeledBullet("crashlytics", `Setting up Crashlytics email alerts for ${userEmail}...`);
  try {
    await ensure(projectId, CLOUD_MONITORING_SERVICE, "crashlytics", false);
    const alertPolicies = await enableAlerts(projectId, appId, selectedAlerts, userEmail);
    logLabeledSuccess("crashlytics", "Crashlytics email alerts configured successfully.");
    return alertPolicies;
  } catch (err: unknown) {
    logLabeledWarning("crashlytics", getErrMsg(err));
    return undefined;
  }
}

/**
 * Onboards a Firebase Web App to Crashlytics by enabling required APIs,
 * provisioning Cloud Trace storage, creating a Telemetry Config, and optionally configuring Crashlytics email alerts.
 */
export async function setupCrashlyticsWeb(
  projectId: string,
  appId: string,
  options: SetupWebOptions = {},
): Promise<SetupWebResult> {
  const breadcrumbsEnabled = experiments.isEnabled("crashlyticsWebBreadcrumbs");
  logServiceAndFreeTierDisclosure(breadcrumbsEnabled);

  const billingEnabled = await checkBillingEnabled(projectId);
  if (!billingEnabled && options.nonInteractive) {
    throw new FirebaseError(
      `Crashlytics requires the Blaze plan, but project ${projectId} is not on the Blaze plan. ` +
        `Please visit https://console.cloud.google.com/billing/linkedaccount?project=${projectId} to upgrade your project.`,
    );
  } else if (!billingEnabled) {
    await enableBilling(projectId, "Crashlytics");
  }

  logLabeledBullet("crashlytics", "Enabling required telemetry APIs...");
  const requiredApis = [
    ensure(projectId, CRASHLYTICS_TELEMETRY_SERVICE, "crashlytics", false),
    ensure(projectId, CRASHLYTICS_TELEMETRY_ADMIN_SERVICE, "crashlytics", false),
    ensure(projectId, CRASHLYTICS_SERVICE, "crashlytics", false),
    ensure(projectId, CLIENT_TELEMETRY_SERVICE, "crashlytics", false),
  ];
  if (breadcrumbsEnabled) {
    requiredApis.push(ensure(projectId, CLOUD_TRACE_SERVICE, "crashlytics", false));
  }
  await Promise.all(requiredApis);
  logLabeledSuccess("crashlytics", "Telemetry APIs enabled.");

  const appConfig = await getAppConfig(appId, AppPlatform.WEB);
  if ("apiKey" in appConfig && appConfig.apiKey) {
    logLabeledBullet(
      "crashlytics",
      "Ensuring Crashlytics Telemetry API is permitted in API key restrictions...",
    );
    try {
      await ensure(projectId, API_KEYS_SERVICE, "crashlytics", false);
      await updateAppApiKeyRestriction({
        apiKey: appConfig.apiKey,
        service: CLIENT_TELEMETRY_SERVICE,
      });
      logLabeledSuccess("crashlytics", "API key restrictions updated for Crashlytics Telemetry.");
    } catch (err: unknown) {
      logLabeledWarning("crashlytics", err instanceof Error ? err.message : String(err));
    }
  } else {
    logLabeledWarning(
      "crashlytics",
      `No API key found for this app. If you configure an API key later, ` +
        `please rerun this command or manually add '${CLIENT_TELEMETRY_SERVICE}' to its allowed APIs in the Google Cloud Console if the key is restricted.`,
    );
  }

  if (breadcrumbsEnabled) {
    logLabeledBullet("crashlytics", "Provisioning Cloud Trace storage...");
    try {
      await provisionTraceStorage(projectId);
      logLabeledSuccess("crashlytics", "Cloud Trace storage provisioned.");
    } catch (err: unknown) {
      logLabeledWarning("crashlytics", getErrMsg(err));
    }
  }

  logLabeledBullet("crashlytics", "Configuring Crashlytics telemetry for web app...");
  const config = await createOrUpdateTelemetryConfig(projectId, appId, 1, options.location);
  logLabeledSuccess("crashlytics", "Crashlytics telemetry configured successfully.");

  const alertPolicies = await maybeConfigureEmailAlerts(projectId, appId, options);
  logSetupNextSteps(breadcrumbsEnabled);
  return alertPolicies !== undefined ? { config, alertPolicies } : { config };
}
