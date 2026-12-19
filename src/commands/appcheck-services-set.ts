import * as clc from "colorette";

import { Command } from "../command";
import { needProjectNumber } from "../projectUtils";
import { requireAuth } from "../requireAuth";
import { requirePermissions } from "../requirePermissions";
import { confirm } from "../prompt";
import { FirebaseError, getErrMsg, getErrStatus } from "../error";
import { logger } from "../logger";
import { logSuccess, logWarning } from "../utils";
import { getService, updateService } from "../appcheck/api";
import { AppCheckServiceOptions, Service } from "../appcheck/types";
import {
  AI_LOGIC_ENFORCEMENT_DATE,
  AI_LOGIC_MANDATORY_DATE,
  aiLogicEnforcementWarning,
  aliasForServiceId,
  assertReplayProtectionAllowed,
  confirmationForModeChange,
  isMandatoryFrom,
  parseEnforcementMode,
  resolveServiceId,
  serviceAliasHelp,
} from "../appcheck/services";

export const command = new Command("appcheck:services:set <service> <mode>")
  .description("set App Check baseline protection (and optional replay protection) for one service")
  .help(
    `sets the App Check baseline protection mode for one service.

<service> is one of:

${serviceAliasHelp()}

<mode> is one of:

  off          App Check is not applied
  unenforced   requests are allowed, but counted in the App Check metrics
  enforced     requests without a valid App Check token are rejected

Rollout guidance:

  - Already-published apps that have newly implemented App Check: release your app with App Check first, start in unenforced mode, monitor App Check metrics in the Firebase console, and switch to enforced when ready.
  - New apps: consider starting directly in enforced mode.
  - Firebase AI Logic: auto-enforced since ${AI_LOGIC_ENFORCEMENT_DATE}, and cannot be unenforced starting ${AI_LOGIC_MANDATORY_DATE}. Keep it enforced, use a debug token while you develop (\`appcheck:debugtokens:create\`), and register a real attestation provider before you ship (\`appcheck:providers:set\`).

--replay-protection sets the replay protection level, which cannot be stronger than baseline protection (<mode>). Only "off" avoids replay protection latency and cost; both "unenforced" and "enforced" perform replay protection (with "enforced" rejecting already-consumed tokens). Currently supported only for Firebase AI Logic.

For example:

  \`firebase appcheck:services:set firestore unenforced\`
  \`firebase appcheck:services:set firestore enforced\``,
  )
  .option(
    "--replay-protection <replay-protection-mode>",
    'replay protection level: off, unenforced, or enforced. Cannot be stronger than baseline protection (<mode>); currently supported only for Firebase AI Logic. Only "off" avoids replay protection latency and cost (both "unenforced" and "enforced" perform replay protection)',
  )
  .option("-f, --force", "bypass confirmation prompt")
  .before(requireAuth)
  .before(requirePermissions, ["firebaseappcheck.services.get", "firebaseappcheck.services.update"])
  .action(
    async (service: string, mode: string, options: AppCheckServiceOptions): Promise<Service> => {
      // Validate everything before any network call, so bad input fails fast.
      const serviceId = resolveServiceId(service);
      const alias = aliasForServiceId(serviceId);
      const enforcementMode = parseEnforcementMode(mode);
      const replayProtection = options.replayProtection
        ? parseEnforcementMode(options.replayProtection)
        : undefined;
      if (replayProtection) {
        assertReplayProtectionAllowed(enforcementMode, replayProtection);
      }

      const projectNumber = await needProjectNumber(options);

      const current = await getService(projectNumber, serviceId);
      // If the user is lowering baseline protection without explicitly updating
      // replay protection, fail fast if existing replay protection would end up
      // stronger than the new baseline mode.
      if (!replayProtection && current.replayProtection && current.replayProtection !== "OFF") {
        assertReplayProtectionAllowed(enforcementMode, current.replayProtection);
      }
      const question = confirmationForModeChange(
        serviceId,
        current.enforcementMode,
        enforcementMode,
        current.replayProtection,
        replayProtection,
      );
      if (question) {
        // confirm() aborts in non-interactive mode unless --force is set.
        const confirmed = await confirm({
          message: question,
          default: false,
          force: options.force,
          nonInteractive: options.nonInteractive,
        });
        if (!confirmed) {
          throw new FirebaseError(
            options.nonInteractive
              ? "Command aborted. In non-interactive mode, pass --force to confirm."
              : "Command aborted.",
            { exit: 1 },
          );
        }
      }

      let result: Service;
      try {
        result = await updateService(projectNumber, serviceId, {
          enforcementMode,
          replayProtection,
        });
      } catch (err: unknown) {
        // Not every service supports replay protection (setting it to OFF is
        // always allowed). Only append the --replay-protection remediation hint
        // when the backend 400 actually refers to replay protection, so
        // unrelated 400 errors (like attempting to unenforce a mandatory
        // service) are not given misleading guidance.
        if (replayProtection && replayProtection !== "OFF" && getErrStatus(err) === 400) {
          const backendMsg =
            (err as { context?: { body?: { error?: { message?: string } } } })?.context?.body?.error
              ?.message || getErrMsg(err);
          if (/replay[\s_-]?protection/i.test(backendMsg)) {
            throw new FirebaseError(
              `${backendMsg}\nRun the command again without --replay-protection to set baseline protection on its own.`,
              { original: err instanceof Error ? err : undefined, status: 400 },
            );
          }
        }
        throw err;
      }

      const replayText = replayProtection
        ? `, replay protection ${replayProtection.toLowerCase()}`
        : "";
      logSuccess(
        `App Check for ${clc.bold(alias)} is now ${enforcementMode.toLowerCase()}${replayText}.`,
      );
      if (enforcementMode === "UNENFORCED") {
        logger.info(`Requests without a valid token are allowed and counted in the metrics.`);
      }
      // Say it again after the write, not only in the question, so it is on
      // screen for someone who passed --force or scripted this.
      if (isMandatoryFrom(serviceId) && enforcementMode !== "ENFORCED") {
        logWarning(aiLogicEnforcementWarning());
      }

      return result;
    },
  );
