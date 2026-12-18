import { FirebaseError } from "../error";
import { checkBillingEnabled } from "../gcp/cloudbilling";
import { logger } from "../logger";
import { checkBilling as checkExtensionsBilling } from "./extensions/validate";
import { nodeBillingError } from "./functions/ensure";

const BLAZE_TARGET_ERRORS: Partial<Record<string, (projectId: string) => FirebaseError>> = {
  functions: (projectId) => nodeBillingError(projectId),
  apphosting: (projectId) =>
    new FirebaseError(
      `Firebase App Hosting requires the pay-as-you-go (Blaze) billing plan. To upgrade your project, visit the following URL:\n\nhttps://console.firebase.google.com/project/${projectId}/usage/details`,
      { exit: 1 },
    ),
  run: (projectId) =>
    new FirebaseError(
      `Cloud Run deployment requires the pay-as-you-go (Blaze) billing plan. To upgrade your project, visit the following URL:\n\nhttps://console.firebase.google.com/project/${projectId}/usage/details`,
      { exit: 1 },
    ),
};

export interface BillingCheckOptions {
  nonInteractive?: boolean;
  dryRun?: boolean;
}

/**
 * Pre-flight check that verifies the project is on the Blaze billing plan when deploying
 * targets that unconditionally require Blaze, failing fast before builds or packaging run.
 */
export async function checkBillingForTargets(
  projectId: string,
  targetNames: readonly string[],
  options: BillingCheckOptions = {},
): Promise<void> {
  const requiresBlaze = targetNames.some((t) => t in BLAZE_TARGET_ERRORS || t === "extensions");
  if (!requiresBlaze) {
    return;
  }

  let billingEnabled: boolean;
  try {
    billingEnabled = await checkBillingEnabled(projectId);
  } catch (err: unknown) {
    // Fail open if the caller lacks billing read permissions or the check fails transiently;
    // downstream API enablement and deploy calls will still enforce billing requirements.
    logger.debug(`Pre-flight billing check failed for ${projectId}; continuing:`, err);
    return;
  }

  if (billingEnabled) {
    return;
  }

  for (const targetName of targetNames) {
    const errorBuilder = BLAZE_TARGET_ERRORS[targetName];
    if (errorBuilder) {
      throw errorBuilder(projectId);
    }
  }

  if (targetNames.includes("extensions")) {
    await checkExtensionsBilling(projectId, Boolean(options.nonInteractive || options.dryRun));
  }
}
