import * as clc from "colorette";
import { marked } from "marked";

import { Command } from "../command";
import { EXT_FAQ_URL, EXT_PUBLISHER_DEPRECATION_MESSAGE } from "../extensions/warnings";
import { registerPublisherProfile } from "../extensions/publisherApi";
import { needProjectId } from "../projectUtils";
import {
  ensureExtensionsApiEnabled,
  ensureExtensionsPublisherApiEnabled,
  logPrefix,
} from "../extensions/extensionsHelper";
import { acceptLatestPublisherTOS } from "../extensions/tos";
import { requirePermissions } from "../requirePermissions";
import { FirebaseError, getErrMsg, getErrStatus } from "../error";
import * as utils from "../utils";
import { PublisherProfile } from "../extensions/types";
import { input } from "../prompt";

/**
 * Register a publisher ID; run this before publishing any extensions.
 */
export const command = new Command("ext:dev:register")
  .deprecated(EXT_PUBLISHER_DEPRECATION_MESSAGE)
  .description("register a publisher ID; run this before publishing your first extension")
  .before(() => {
    throw new FirebaseError(
      `ext:dev:register is disabled. Registering new publisher profile IDs is no longer supported.\n` +
        `The Firebase Extensions service will shut down on March 31, 2027.\n` +
        `Learn more: ${EXT_FAQ_URL}`,
      { exit: 1 },
    );
  })
  // temporary until registry-specific permissions are available
  .before(requirePermissions, ["firebaseextensions.sources.create"])
  .before(ensureExtensionsPublisherApiEnabled)
  .before(ensureExtensionsApiEnabled)
  .action(async (options: any) => {
    const projectId = needProjectId(options);
    await acceptLatestPublisherTOS(options, projectId);
    const msg =
      "What would you like to register as your publisher ID? " +
      "This value identifies you in Firebase's registry of extensions as the author of your extensions. " +
      "Examples: my-company-name, MyGitHubUsername.\n\n" +
      "You can only do this once for each project.";
    const publisherId = await input({
      message: msg,
      default: projectId,
    });
    let profile: PublisherProfile;
    try {
      profile = await registerPublisherProfile(projectId, publisherId);
    } catch (err: unknown) {
      if (getErrStatus(err) === 409) {
        const error =
          `Couldn't register the publisher ID '${clc.bold(publisherId)}' to the project '${clc.bold(
            projectId,
          )}'.` +
          " This can happen for either of two reasons:\n\n" +
          ` - Publisher ID '${clc.bold(publisherId)}' is registered to another project\n` +
          ` - Project '${clc.bold(projectId)}' already has a publisher ID\n\n` +
          ` Try again with a unique publisher ID or a new project. If your business’s name has been registered to another project, contact Firebase support ${marked(
            "(https://firebase.google.com/support/troubleshooter/contact).",
          )}`;
        throw new FirebaseError(error, { exit: 1 });
      }
      throw new FirebaseError(
        `Failed to register publisher ID ${clc.bold(publisherId)} for project ${clc.bold(
          projectId,
        )}: ${getErrMsg(err)}`,
      );
    }
    utils.logLabeledSuccess(
      logPrefix,
      `Publisher ID '${clc.bold(publisherId)}' has been registered to project ${clc.bold(
        projectId,
      )}. View and edit your profile at ${utils.consoleUrl(projectId, `/publisher`)}`,
    );
    return profile;
  });
