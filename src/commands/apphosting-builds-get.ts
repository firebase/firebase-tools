import * as apphosting from "../gcp/apphosting";
import { getBackend } from "../apphosting/backend";
import { logger } from "../logger";
import { Command } from "../command";
import { Options } from "../options";
import { needProjectId } from "../projectUtils";
import { requireAuth } from "../requireAuth";

export const command = new Command("apphosting:builds:get <backendId> <buildId>")
  .description("get a build for an App Hosting backend")
  .before(requireAuth)
  .before(apphosting.ensureApiEnabled)
  .action(async (backendId: string, buildId: string, options: Options) => {
    const projectId = needProjectId(options);
    const backend = await getBackend(projectId, backendId);
    const { location } = apphosting.parseBackendName(backend.name);
    const build = await apphosting.getBuild(projectId, location, backendId, buildId);
    logger.info(JSON.stringify(build, null, 2));
    return build;
  });
