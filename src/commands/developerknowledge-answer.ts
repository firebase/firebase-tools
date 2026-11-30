import * as clc from "colorette";

import { Command } from "../command";
import { answerQuery, AnswerQueryResponse } from "../gcp/developerknowledge";
import { logger } from "../logger";
import { Options } from "../options";
import { needProjectId } from "../projectUtils";
import { requireAuth } from "../requireAuth";

export interface DeveloperKnowledgeAnswerOptions extends Options {
  filter?: string;
}

interface SourceInfo {
  parent: string;
  title?: string;
  uri?: string;
}

function extractUniqueSources(response: AnswerQueryResponse): SourceInfo[] {
  const seen = new Set<string>();
  const sources: SourceInfo[] = [];

  for (const ref of response.answer?.references || []) {
    const chunk = ref.documentReference?.documentChunk;
    const parent = chunk?.parent || chunk?.document?.name;
    if (!parent || seen.has(parent)) {
      continue;
    }
    seen.add(parent);
    sources.push({
      parent,
      title: chunk?.document?.title,
      uri: chunk?.document?.uri,
    });
  }

  return sources;
}

export const command = new Command("developerknowledge:answer <query>")
  .description("answer a natural language developer question using grounded generation")
  .help(
    `Answers a natural language question using grounded generation over Google's official
Developer Knowledge corpus, along with authoritative source document references.

Requires an active Firebase/Google Cloud project (via --project or \`firebase use\`)
for API quota attribution.

Examples:

  firebase developerknowledge:answer "How do I deploy Firestore security rules?"
  firebase developerknowledge:answer "What are the App Hosting runtime options?" \\
    --filter 'data_source = "firebase.google.com"'`,
  )
  .option(
    "--filter <expression>",
    'apply an AIP-160 filter to grounding search results (e.g., data_source = "firebase.google.com")',
  )
  .before(requireAuth)
  .action(
    async (
      query: string,
      options: DeveloperKnowledgeAnswerOptions,
    ): Promise<AnswerQueryResponse> => {
      const projectId = needProjectId(options);
      const response = await answerQuery(query, {
        filter: options.filter,
        projectId,
      });

      const answerText = response.answer?.answerText?.trim();
      if (!answerText) {
        logger.info("No answer could be generated for this query.");
        return response;
      }

      logger.info(answerText);

      const sources = extractUniqueSources(response);
      if (sources.length > 0) {
        logger.info("");
        logger.info(clc.bold("Sources:"));
        for (const source of sources) {
          const label = source.title ? `${source.title} (${source.parent})` : source.parent;
          const uriSuffix = source.uri ? ` - ${source.uri}` : "";
          logger.info(`  - ${label}${uriSuffix}`);
        }
      }

      return response;
    },
  );
