import { checkMinRequiredVersion } from "../checkMinRequiredVersion";
import { Command } from "../command";
import { EXT_DEPRECATION_MESSAGE } from "../extensions/warnings";
import { needProjectId } from "../projectUtils";
import { listExtensions } from "../extensions/listExtensions";
import { ensureExtensionsApiEnabled } from "../extensions/extensionsHelper";
import { requirePermissions } from "../requirePermissions";

export const command = new Command("ext:list")
  .deprecated(EXT_DEPRECATION_MESSAGE)
  .description("list all the extensions that are installed in your Firebase project")
  .before(requirePermissions, ["firebaseextensions.instances.list"])
  .before(ensureExtensionsApiEnabled)
  .before(checkMinRequiredVersion, "extMinVersion")
  .action((options: any) => {
    const projectId = needProjectId(options);
    return listExtensions(projectId);
  });
