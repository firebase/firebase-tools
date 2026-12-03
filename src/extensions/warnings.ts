import * as clc from "colorette";

import { isLocalPath, logPrefix } from "./extensionsHelper";
import { humanReadable } from "../deploy/extensions/deploymentSummary";
import { InstanceSpec, getExtensionVersion } from "../deploy/extensions/planner";
import { FirebaseError } from "../error";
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

const FAQ_URL = "https://firebase.google.com/docs/extensions/faq-and-troubleshooting";

/** Deprecation message shown on user-facing `ext` / `ext:*` commands. */
export const EXT_DEPRECATION_MESSAGE =
  `Firebase Extensions will shut down on March 31, 2027. ` +
  `We recommend migrating active instances to function kits. ` +
  `Learn more & view migration steps: ${FAQ_URL}`;

/** Deprecation message shown on publisher `ext:dev:*` commands. */
export const EXT_PUBLISHER_DEPRECATION_MESSAGE =
  `Notice for Publishers: Firebase Extensions will shut down on March 31, 2027. ` +
  `Learn more & view migration steps: ${FAQ_URL}`;

/** Commands that look up a specific replacement Function Kit before execution. */
const REPLACEMENT_HINT_COMMANDS = new Set([
  "ext:install",
  "ext:configure",
  "ext:update",
  "ext:sdk:install",
]);

/**
 * Checks if supplemental interactive hints should be silenced (e.g. non-interactive, JSON, non-TTY, quiet mode, or CI).
 * @param options Command execution options object.
 */
export function isSilenced(options: Options | Record<string, unknown>): boolean {
  const opts = options as Record<string, unknown>;
  if (
    opts?.json ||
    utils.getInheritedOption(options, "json") ||
    opts?.nonInteractive ||
    utils.getInheritedOption(options, "nonInteractive") ||
    !process.stdout?.isTTY ||
    opts?.quiet ||
    utils.getInheritedOption(options, "quiet")
  ) {
    return true;
  }
  if (
    utils.isRunningInGithubAction() ||
    (!!process.env.CI && process.env.CI !== "false") ||
    !!process.env.BUILD_ID ||
    !!process.env.TF_BUILD ||
    !!process.env.GITHUB_ACTIONS
  ) {
    return true;
  }
  return false;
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
 * Throws hard exit errors for disabled `ext:*` commands (e.g. `ext:dev:register`)
 * and logs a specific Function Kit replacement hint when available.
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
  if (commandName === "ext:dev:register") {
    throw new FirebaseError(
      `ext:dev:register is disabled. Registering new publisher profile IDs is no longer supported.\n` +
        `The Firebase Extensions service will shut down on March 31, 2027.\n` +
        `Learn more: ${FAQ_URL}`,
      { exit: 1 },
    );
  }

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
