import * as clc from "colorette";

import { Command } from "../command";
import { formatChunk, parseLimit } from "../developerknowledge/utils";
import {
  DEFAULT_DATA_SOURCE_FILTER,
  DEFAULT_SEARCH_LIMIT,
  searchDocumentChunks,
} from "../gcp/developerknowledge";
import { logger } from "../logger";
import { Options } from "../options";
import { getProjectId } from "../projectUtils";
import { requireAuth } from "../requireAuth";

export interface DeveloperKnowledgeSearchOptions extends Options {
  filter?: string;
  limit?: string | number;
}

export const command = new Command("developerknowledge:documents:search <query>")
  .description("search Firebase and Google developer documentation chunks")
  .help(
    `Searches official documentation via the Developer Knowledge API and returns relevant document chunks.

By default, searches are scoped to Firebase documentation (${DEFAULT_DATA_SOURCE_FILTER}).
Pass --filter to override the filter, or pass --filter "" to search across all Google developer documentation.

To retrieve the full Markdown content of a document, pass its resource name (\`documents/...\`)
to \`firebase developerknowledge:documents:get\`.

Examples:

  firebase developerknowledge:documents:search "Firestore security rules"
  firebase developerknowledge:documents:search "App Hosting configuration" --limit 10
  firebase developerknowledge:documents:search "Cloud Run IAM" --filter 'data_source = "docs.cloud.google.com"'
  firebase developerknowledge:documents:search "Cloud Run IAM" --filter ""`,
  )
  .option(
    "--filter <expression>",
    `apply an AIP-160 filter to search results (default: '${DEFAULT_DATA_SOURCE_FILTER}'; pass "" for all Google developer docs)`,
  )
  .option(
    "--limit <number>",
    `maximum number of document chunks to return (default: ${DEFAULT_SEARCH_LIMIT})`,
  )
  .before(requireAuth)
  .action(async (query: string, options: DeveloperKnowledgeSearchOptions) => {
    const limit = parseLimit(options.limit);
    const projectId = getProjectId(options);

    const chunks = await searchDocumentChunks(query, {
      filter: options.filter,
      limit,
      projectId,
    });

    if (chunks.length === 0) {
      logger.info("No matching developer knowledge documents found.");
      return chunks;
    }

    const formatted = chunks.map((chunk, idx) => formatChunk(chunk, idx)).join("\n\n---\n\n");
    logger.info(formatted);
    logger.info(
      `\n${clc.dim('Tip: Run "firebase developerknowledge:documents:get <document>" to fetch the full Markdown page.')}`,
    );

    return chunks;
  });
