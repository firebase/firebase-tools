import { AIToolModule } from "./types";
import { cursor } from "./cursor";
import { gemini } from "./gemini";
import { studio } from "./studio";
import { claude } from "./claude";
import { rovo } from "./rovo";

export const AI_TOOLS: Record<string, AIToolModule> = {
  cursor,
  gemini,
  studio,
  claude,
  rovo,
};

export * from "./types";
