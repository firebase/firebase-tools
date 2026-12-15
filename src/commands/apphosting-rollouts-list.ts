import * as apphosting from "../gcp/apphosting";
import { logger } from "../logger";
import { Command } from "../command";
import { Options } from "../options";
import { needProjectId } from "../projectUtils";
import { requireAuth } from "../requireAuth";

export const command = new Command("apphosting:rollouts:list <backendId>")
  .description("list rollouts of an App Hosting backend")
  .before(requireAuth)
  .before(apphosting.ensureApiEnabled)
  .action(async (backendId: string, options: Options) => {
    const projectId = needProjectId(options);
    const rollouts = await apphosting.listRollouts(projectId, "-", backendId);
    if (rollouts.unreachable) {
      logger.error(
        `WARNING: the following locations were unreachable: ${rollouts.unreachable.join(", ")}`,
      );
    }
    logger.info(JSON.stringify(rollouts.rollouts, null, 2));
    return rollouts;
  });
