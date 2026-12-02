import * as args from "../deploy/functions/args";
import * as backend from "../deploy/functions/backend";
import * as secrets from "../functions/secrets";
import * as secretManager from "../gcp/secretManager";

import { Command } from "../command";
import { Options } from "../options";
import { needProjectId, needProjectNumber } from "../projectUtils";
import { requirePermissions } from "../requirePermissions";
import { logBullet, logSuccess } from "../utils";
import { confirm } from "../prompt";
import { destroySecretVersion } from "../gcp/secretManager";
import { requireAuth } from "../requireAuth";

export const command = new Command("functions:secrets:prune")
  .withForce("destroy unused secrets without prompt")
  .description("destroy unused secrets")
  .before(requireAuth)
  .before(secretManager.ensureApi)
  .before(requirePermissions, [
    "cloudfunctions.functions.list",
    "secretmanager.secrets.list",
    "secretmanager.versions.list",
    "secretmanager.versions.destroy",
  ])
  .action(async (options: Options) => {
    const projectNumber = await needProjectNumber(options);
    const projectId = needProjectId(options);

    logBullet("Loading secrets...");

    const haveBackend = await backend.existingBackend({ projectId } as args.Context);
    // Check every function, not just ones the Firebase CLI deployed: a function
    // deployed another way (e.g. gcloud) can still use a Firebase-managed secret.
    const haveEndpoints = backend.allEndpoints(haveBackend);

    const pruned = await secrets.pruneSecrets({ projectNumber, projectId }, haveEndpoints);

    if (pruned.length === 0) {
      logBullet("All secrets are in use. Nothing to prune today.");
      return;
    }

    // prompt to get them all deleted
    logBullet(
      `Found ${pruned.length} unused active secret versions:\n\t` +
        pruned.map((sv) => `${sv.secret}@${sv.version}`).join("\n\t"),
    );

    const confirmed =
      options.destroy ||
      (await confirm({
        message: `Do you want to destroy unused secret versions?`,
        default: true,
        force: options.force,
        nonInteractive: options.nonInteractive,
      }));
    if (!confirmed) {
      logBullet(
        "Run the following commands to destroy each unused secret version:\n\t" +
          pruned
            .map((sv) => `firebase functions:secrets:destroy ${sv.secret}@${sv.version}`)
            .join("\n\t"),
      );
      return;
    }
    await Promise.all(pruned.map((sv) => destroySecretVersion(projectId, sv.secret, sv.version)));
    logSuccess("Destroyed all unused secrets!");
  });
