import * as clc from "colorette";

import { Command } from "../command";
import { FirebaseError } from "../error";
import {
  DEFAULT_SEARCH_LIMIT,
  DocumentChunk,
  searchDocumentChunks,
} from "../gcp/developerknowledge";
import { logger } from "../logger";
import { Options } from "../options";
import { getProjectId } from "../projectUtils";
import { requireAuth } from "../requireAuth";

export interface DeveloperKnowledgeSearchOptions extends Options {
  filter?: string;
  limit?: string;
}

function parseLimit(limitOpt?: string): number {
  if (limitOpt === undefined) {
    return DEFAULT_SEARCH_LIMIT;
  }
  const trimmed = limitOpt.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new FirebaseError(`Invalid --limit value "${limitOpt}". Must be a positive integer.`, {
      exit: 1,
    });
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new FirebaseError(`Invalid --limit value "${limitOpt}". Must be a positive integer.`, {
      exit: 1,
    });
  }
  return parsed;
}

function formatChunk(chunk: DocumentChunk, index: number): string {
  const lines: string[] = [];
  const title = chunk.document?.title || chunk.parent;
  const score =
    chunk.relevanceScore !== undefined ? ` (score: ${chunk.relevanceScore.toFixed(2)})` : "";
  lines.push(`${clc.bold(`${index + 1}. ${title}`)}${clc.dim(score)}`);
  lines.push(`   ${clc.dim("Document:")} ${chunk.parent}`);
  if (chunk.document?.uri) {
    lines.push(`   ${clc.dim("URI:")} ${chunk.document.uri}`);
  }
  if (chunk.content) {
    lines.push("");
    lines.push(chunk.content.trim());
  }
  return lines.join("\n");
}

export const command = new Command("developerknowledge:documents:search <query>")
  .description("search Google developer documentation chunks")
  .help(
    `Searches Google's official Developer Knowledge corpus and returns relevant document chunks.

To retrieve the full Markdown content of a document, pass its resource name (\`documents/...\`)
to \`firebase developerknowledge:documents:get\`.

Examples:

  firebase developerknowledge:documents:search "Firestore security rules"
  firebase developerknowledge:documents:search "Cloud Functions v2" --filter 'data_source = "firebase.google.com"'
  firebase developerknowledge:documents:search "App Hosting configuration" --limit 10`,
  )
  .option(
    "--filter <expression>",
    'apply an AIP-160 filter to search results (e.g., data_source = "firebase.google.com")',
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
