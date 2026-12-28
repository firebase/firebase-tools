import { AIToolModule } from "./types";
import { updateFirebaseSection } from "./promptUpdater";

const RULES_PATH = "AGENTS.md";

export const rovo: AIToolModule = {
  name: "rovo",
  displayName: "Rovo CLI (project instructions only)",

  // Rovo's MCP configuration is personal, so only update project instructions.
  async configure(config, _projectPath, enabledFeatures) {
    const { updated } = await updateFirebaseSection(config, RULES_PATH, enabledFeatures, {
      interactive: true,
    });
    return { files: [{ path: RULES_PATH, updated }] };
  },
};
