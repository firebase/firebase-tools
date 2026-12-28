import * as clc from "colorette";

import { isLocalPath, logPrefix } from "./extensionsHelper";
import { humanReadable } from "../deploy/extensions/deploymentSummary";
import { InstanceSpec, getExtensionVersion } from "../deploy/extensions/planner";
import { logger } from "../logger";
import { Options } from "../options";
import * as utils from "../utils";

import { getReplacementsRegistry, getReplacementPackageName } from "./replacementRegistry";
import * as manifest from "./manifest";
import * as refs from "./refs";

const toListEntry = (i: InstanceSpec) => {
  const idAndRef = humanReadable(i);
  const sourceCodeLink = `\n\t[Source Code](${
    i.extensionVersion?.buildSourceUri ?? i.extensionVersion?.sourceDownloadUri
  })`;
  const githubLink = i.extensionVersion?.spec?.sourceUrl
    ? `\n\t[Publisher Contact](${i.extensionVersion?.spec.sourceUrl})`
    : "";
  return `${idAndRef}${sourceCodeLink}${githubLink}`;
};

/**
 * Display a single, grouped warning about extension status for all instances in a deployment.
 * Returns true if any instances triggered a warning.
 * @param instancesToCreate A list of instances that will be created in this deploy
 */
export async function displayWarningsForDeploy(instancesToCreate: InstanceSpec[]) {
  const uploadedExtensionInstances = instancesToCreate.filter((i) => i.ref);
  for (const i of uploadedExtensionInstances) {
    await getExtensionVersion(i);
  }
  const unpublishedExtensions = uploadedExtensionInstances.filter(
    (i) => i.extensionVersion?.listing?.state !== "APPROVED",
  );

  if (unpublishedExtensions.length) {
    const humanReadableList = unpublishedExtensions.map(toListEntry).join("\n");
    utils.logLabeledBullet(
      logPrefix,
      `The following extension versions have not been published to the Firebase Extensions Hub:\n${humanReadableList}\n.` +
        "Unpublished extensions have not been reviewed by " +
        "Firebase. Please make sure you trust the extension publisher before installing this extension.",
    );
  }
  return unpublishedExtensions.length > 0;
}

export function outOfBandChangesWarning(instanceIds: string[], isDynamic: boolean) {
  const extra = isDynamic
    ? ""
    : " To avoid this, run `firebase ext:export` to sync these changes to your local extensions manifest.";
  logger.warn(
    "The following instances may have been changed in the Firebase console or by another machine since the last deploy from this machine.\n\t" +
      clc.bold(instanceIds.join("\n\t")) +
      `\nIf you proceed with this deployment, those changes will be overwritten.${extra}`,
  );
}

export const EXT_FAQ_URL = "https://firebase.google.com/docs/extensions/faq-and-troubleshooting";

/** Deprecation message shown on user-facing `ext` / `ext:*` commands. */
export const EXT_DEPRECATION_MESSAGE =
  `Firebase Extensions will shut down on March 31, 2027. ` +
  `We recommend migrating active instances to function kits. ` +
  `Learn more & view migration steps: ${EXT_FAQ_URL}`;

/** Deprecation message shown on publisher `ext:dev:*` commands. */
export const EXT_PUBLISHER_DEPRECATION_MESSAGE =
  `Notice for Publishers: Firebase Extensions will shut down on March 31, 2027. ` +
  `Learn more & view migration steps: ${EXT_FAQ_URL}`;

/** Commands that look up a specific replacement Function Kit before execution. */
const REPLACEMENT_HINT_COMMANDS = new Set([
  "ext:install",
  "ext:configure",
  "ext:update",
  "ext:sdk:install",
]);

/**
 * Checks if supplemental warnings should be silenced (only when `--json` is set,
 * matching `Command.deprecated()` so warnings still appear in CI and non-interactive logs).
 * @param options Command execution options object.
 */
export function isSilenced(options: Options | Record<string, unknown>): boolean {
  const opts = options as Record<string, unknown>;
  return Boolean(opts?.json || utils.getInheritedOption(options, "json"));
}

/**
 * Resolves an extension reference from command arguments or manifest for warning lookup.
 */
function resolveExtensionRef(
  commandName: string,
  options: Options | Record<string, unknown>,
  args: readonly unknown[] = [],
): string | undefined {
  const firstArg = typeof args[0] === "string" ? args[0] : undefined;
  if (!firstArg || isLocalPath(firstArg)) {
    return undefined;
  }
  try {
    const ref =
      commandName === "ext:configure" || commandName === "ext:update"
        ? manifest.getInstanceRef(firstArg, manifest.loadConfig(options as Options))
        : refs.parse(firstArg);
    return refs.toExtensionRef(ref);
  } catch (err) {
    logger.debug(`Could not resolve extension ref for deprecation warning: ${String(err)}`);
    return undefined;
  }
}

/**
 * Logs a specific Function Kit replacement hint before eligible `ext:*` commands execute.
 * Generic deprecation warnings are handled by `Command.deprecated(...)`.
 * @param commandName Name of the command being run (e.g. "ext:install").
 * @param options Command execution options object.
 * @param args Optional command arguments array.
 */
export async function showDeprecationWarningBefore(
  commandName: string,
  options: Options | Record<string, unknown>,
  args: readonly unknown[] = [],
): Promise<void> {
  if (isSilenced(options) || !REPLACEMENT_HINT_COMMANDS.has(commandName)) {
    return;
  }

  const ref = resolveExtensionRef(commandName, options, args);
  if (!ref) {
    return;
  }
  try {
    const registry = await getReplacementsRegistry();
    const npmPackage = getReplacementPackageName(ref, registry);
    if (npmPackage) {
      utils.logWarning(`Recommended replacement for ${clc.bold(ref)}: ${clc.bold(npmPackage)}`);
    }
  } catch (err) {
    logger.debug(`Failed to resolve replacement info for warning: ${String(err)}`);
  }
}
