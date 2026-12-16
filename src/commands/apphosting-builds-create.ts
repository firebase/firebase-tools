import * as apphosting from "../gcp/apphosting";
import { getBackend } from "../apphosting/backend";
import { logger } from "../logger";
import { Command } from "../command";
import { Options } from "../options";
import { needProjectId } from "../projectUtils";
import { requireAuth } from "../requireAuth";

export const command = new Command("apphosting:builds:create <backendId>")
  .description("create a build for an App Hosting backend")
  .option("-i, --id <buildId>", "id of the build (defaults to autogenerating a random id)", "")
  .option("-b, --branch <branch>", "repository branch to deploy (defaults to 'main')", "main")
  .before(requireAuth)
  .before(apphosting.ensureApiEnabled)
  .action(async (backendId: string, options: Options) => {
    const projectId = needProjectId(options);
    const backend = await getBackend(projectId, backendId);
    const { location } = apphosting.parseBackendName(backend.name);
    const buildId =
      (options.buildId as string) ||
      (await apphosting.getNextRolloutId(projectId, location, backendId));
    const branch = (options.branch as string | undefined) ?? "main";

    const op = await apphosting.createBuild(projectId, location, backendId, buildId, {
      source: {
        codebase: {
          branch,
        },
      },
    });

    logger.info(`Started a build for backend ${backendId} on branch ${branch}.`);
    logger.info("Check status by running:");
    logger.info(`\tfirebase apphosting:builds:get ${backendId} ${buildId}`);
    return op;
  });
