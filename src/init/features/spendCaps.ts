import * as clc from "colorette";

import { Setup } from "..";
import { Constants } from "../../emulator/constants";
import { getErrMsg } from "../../error";
import * as billingbudgets from "../../gcp/billingbudgets";
import * as cloudbilling from "../../gcp/cloudbilling";
import { logger } from "../../logger";
import { getFirebaseProject } from "../../management/projects";
import { Options } from "../../options";
import { confirm, input, isNonInteractive } from "../../prompt";
import * as utils from "../../utils";

export const SPEND_CAPS_DOCS_URL = "https://firebase.google.com/docs/projects/billing/spend-caps";

export interface PromptSpendCapOptions {
  setup: Setup;
  options: Options;
  serviceId: string;
  serviceName: string;
  serviceLabel: string;
  logPrefix: string;
}

function firebaseBillingUrl(projectId: string): string {
  return `https://console.firebase.google.com/project/${projectId}/usage/details`;
}

function logConsoleAndDocsFallback(
  logPrefix: string,
  serviceName: string,
  projectId: string,
): void {
  utils.logLabeledBullet(
    logPrefix,
    `You can view and configure spend caps for ${serviceName} in the Firebase Console: ${firebaseBillingUrl(projectId)} (docs: ${SPEND_CAPS_DOCS_URL}).`,
  );
}

/**
 * Checks whether a monthly spend cap exists for the target service and prompts to create one if missing.
 */
export async function promptSpendCap(opts: PromptSpendCapOptions): Promise<void> {
  const projectId = opts.setup.projectId || opts.setup.rcfile?.projects?.default;
  if (!projectId || Constants.isDemoProject(projectId)) {
    return;
  }

  let billingInfo: cloudbilling.ProjectBillingInfo;
  try {
    billingInfo = await cloudbilling.getProjectBillingInfo(projectId);
  } catch (err: unknown) {
    logger.debug(`Failed to check billing info for ${projectId}: ${getErrMsg(err)}`);
    logConsoleAndDocsFallback(opts.logPrefix, opts.serviceName, projectId);
    return;
  }

  if (!billingInfo.billingEnabled || !billingInfo.billingAccountName) {
    utils.logLabeledBullet(
      opts.logPrefix,
      `Spend caps can help prevent unexpected ${opts.serviceName} costs once your project is on the Blaze plan: ${SPEND_CAPS_DOCS_URL}`,
    );
    return;
  }

  let projectNumber = opts.setup.projectNumber;
  if (!projectNumber) {
    try {
      const pm = await getFirebaseProject(projectId);
      projectNumber = pm.projectNumber;
    } catch (err: unknown) {
      logger.debug(`Failed to fetch project number for ${projectId}: ${getErrMsg(err)}`);
      logConsoleAndDocsFallback(opts.logPrefix, opts.serviceName, projectId);
      return;
    }
  }
  if (!projectNumber) {
    logConsoleAndDocsFallback(opts.logPrefix, opts.serviceName, projectId);
    return;
  }

  let budgets: billingbudgets.Budget[];
  try {
    budgets = await billingbudgets.listBudgets({
      billingAccountName: billingInfo.billingAccountName,
      projectId,
      projectNumber,
    });
  } catch (err: unknown) {
    logger.debug(`Failed to list budgets for ${projectId}: ${getErrMsg(err)}`);
    logConsoleAndDocsFallback(opts.logPrefix, opts.serviceName, projectId);
    return;
  }

  const existingBudget = billingbudgets.findMatchingServiceBudget({
    budgets,
    projectId,
    projectNumber,
    serviceId: opts.serviceId,
  });

  if (existingBudget?.spendCap) {
    const limit = billingbudgets.formatMoney(existingBudget.amount?.specifiedAmount);
    const state = existingBudget.spendCap.outputState ?? existingBudget.spendCap.inputState;
    if (state === "ENFORCED") {
      utils.logLabeledWarning(
        opts.logPrefix,
        `A monthly spend cap of ${clc.bold(limit)} is currently ${clc.bold("ENFORCED")} for ${opts.serviceName} (new usage is paused). Manage or lift it at ${firebaseBillingUrl(projectId)}`,
      );
    } else if (state === "AWAITING_NEXT_PERIOD") {
      utils.logLabeledBullet(
        opts.logPrefix,
        `A monthly spend cap of ${clc.bold(limit)} exists for ${opts.serviceName} (currently lifted until next month). Manage it at ${firebaseBillingUrl(projectId)}`,
      );
    } else {
      utils.logLabeledSuccess(
        opts.logPrefix,
        `A monthly spend cap of ${clc.bold(limit)} is already configured for ${opts.serviceName}.`,
      );
    }
    return;
  }

  if (existingBudget) {
    const limit = billingbudgets.formatMoney(existingBudget.amount?.specifiedAmount);
    utils.logLabeledBullet(
      opts.logPrefix,
      `An alerts-only budget of ${clc.bold(limit)} already exists for ${opts.serviceName}. To replace it with a spend cap, visit ${firebaseBillingUrl(projectId)} (docs: ${SPEND_CAPS_DOCS_URL}).`,
    );
    return;
  }

  if (opts.options.nonInteractive || isNonInteractive()) {
    utils.logLabeledBullet(
      opts.logPrefix,
      `No monthly spend cap is configured for ${opts.serviceName}. You can configure one in the Firebase Console: ${firebaseBillingUrl(projectId)} (docs: ${SPEND_CAPS_DOCS_URL}).`,
    );
    return;
  }

  utils.logLabeledBullet(
    opts.logPrefix,
    `No monthly spend cap is configured for ${opts.serviceName}. Spend caps pause new usage when estimated monthly costs exceed your limit (${SPEND_CAPS_DOCS_URL}).`,
  );

  const shouldConfigure = await confirm({
    message: `Would you like to configure a monthly spend cap for ${opts.serviceName}?`,
    default: false,
    nonInteractive: opts.options.nonInteractive,
  });
  if (!shouldConfigure) {
    utils.logLabeledBullet(
      opts.logPrefix,
      `You can configure a spend cap later in the Firebase Console: ${firebaseBillingUrl(projectId)}`,
    );
    return;
  }

  let currencyCode: string | undefined;
  try {
    const account = await cloudbilling.getBillingAccount(billingInfo.billingAccountName, projectId);
    currencyCode = account.currencyCode || undefined;
  } catch (err: unknown) {
    logger.debug(`Unable to read billing account currency: ${getErrMsg(err)}`);
  }

  const currencySuffix = currencyCode ? ` (${currencyCode})` : "";
  const rawAmount = await input({
    message: `Enter monthly spend cap limit${currencySuffix} (pauses new usage when estimated spend exceeds limit):`,
    validate: (val: string) => {
      if (!billingbudgets.parseAmountToMoney(val)) {
        return "Please enter a positive amount (e.g. 50 or 25.50).";
      }
      return true;
    },
  });

  const parsed = billingbudgets.parseAmountToMoney(rawAmount);
  if (!parsed) {
    return;
  }

  try {
    const created = await billingbudgets.createSpendCap({
      billingAccountName: billingInfo.billingAccountName,
      projectId,
      projectNumber,
      serviceId: opts.serviceId,
      serviceLabel: opts.serviceLabel,
      units: parsed.units,
      nanos: parsed.nanos,
      currencyCode,
    });
    const configuredAmount = billingbudgets.formatMoney(created.amount?.specifiedAmount);
    utils.logLabeledSuccess(
      opts.logPrefix,
      `Configured a monthly spend cap of ${clc.bold(configuredAmount)} for ${opts.serviceName}. ` +
        `Enforcement uses estimated costs and may lag by a few minutes. Manage caps at ${firebaseBillingUrl(projectId)}`,
    );
  } catch (err: unknown) {
    logger.debug(`Failed to create spend cap for ${projectId}: ${getErrMsg(err)}`);
    utils.logLabeledWarning(
      opts.logPrefix,
      `Could not create spend cap automatically: ${getErrMsg(err)}. You can configure it in the Firebase Console: ${firebaseBillingUrl(projectId)} (docs: ${SPEND_CAPS_DOCS_URL}).`,
    );
  }
}
