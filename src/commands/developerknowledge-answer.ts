import * as clc from "colorette";

import { Command } from "../command";
import { extractUniqueSources } from "../developerknowledge/utils";
import {
  answerQuery,
  AnswerQueryResponse,
  DEFAULT_DATA_SOURCE_FILTER,
} from "../gcp/developerknowledge";
import { logger } from "../logger";
import { Options } from "../options";
import { needProjectId } from "../projectUtils";
import { requireAuth } from "../requireAuth";

export interface DeveloperKnowledgeAnswerOptions extends Options {
  filter?: string;
}

export const command = new Command("developerknowledge:answer <query>")
  .description("answer a natural language developer question using grounded generation")
  .help(
    `Answers a natural language question using grounded generation over official documentation
via the Developer Knowledge API, along with authoritative source document references.

By default, answers are grounded in Firebase documentation (${DEFAULT_DATA_SOURCE_FILTER}).
Pass --filter to override the filter, or pass --filter "" to ground across all Google developer documentation.

Requires an active Firebase/Google Cloud project (via --project or \`firebase use\`)
for API quota attribution.

Examples:

  firebase developerknowledge:answer "How do I deploy Firestore security rules?"
  firebase developerknowledge:answer "How does Cloud Run concurrency work?" \\
    --filter 'data_source = "docs.cloud.google.com"'
  firebase developerknowledge:answer "How do Firebase and Cloud Run integrate?" --filter ""`,
  )
  .option(
    "--filter <expression>",
    `apply an AIP-160 filter to grounding search results (default: '${DEFAULT_DATA_SOURCE_FILTER}'; pass "" for all Google developer docs)`,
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

      const answerText = response?.answer?.answerText?.trim();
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
