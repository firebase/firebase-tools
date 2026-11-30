import * as clc from "colorette";

import { Command } from "../command";
import { FirebaseError } from "../error";
import {
  batchGetDocuments,
  BatchGetDocumentsResponse,
  Document,
  MAX_BATCH_GET_DOCUMENTS,
  normalizeDocumentName,
  parseDocumentView,
} from "../gcp/developerknowledge";
import { logger } from "../logger";
import { Options } from "../options";
import { getProjectId } from "../projectUtils";
import { requireAuth } from "../requireAuth";
import { logWarning } from "../utils";

export interface DeveloperKnowledgeGetOptions extends Options {
  view?: string;
}

function formatDocument(doc: Document): string {
  const lines: string[] = [];
  if (doc.title) {
    lines.push(clc.bold(doc.title));
  }
  lines.push(`${clc.dim("Name:")} ${doc.name}`);
  if (doc.uri) {
    lines.push(`${clc.dim("URI:")} ${doc.uri}`);
  }
  if (doc.dataSource) {
    lines.push(`${clc.dim("Data Source:")} ${doc.dataSource}`);
  }
  if (doc.updateTime) {
    lines.push(`${clc.dim("Updated:")} ${doc.updateTime}`);
  }
  if (doc.description && !doc.content) {
    lines.push(`${clc.dim("Description:")} ${doc.description}`);
  }
  if (doc.content) {
    lines.push("");
    lines.push(doc.content.trim());
  }
  return lines.join("\n");
}

export const command = new Command("developerknowledge:documents:get <names...>")
  .description("retrieve one or more Google developer documentation pages")
  .help(
    `Retrieves up to ${MAX_BATCH_GET_DOCUMENTS} documents from the Developer Knowledge corpus in a single call.

Accepts document resource names (from \`developerknowledge:documents:search\` or
\`developerknowledge:answer\`) in the format \`documents/{uri_without_scheme}\`, or full
documentation URLs.

Examples:

  firebase developerknowledge:documents:get documents/firebase.google.com/docs/cli
  firebase developerknowledge:documents:get documents/firebase.google.com/docs/cli --view basic
  firebase developerknowledge:documents:get \\
    documents/firebase.google.com/docs/firestore/security/get-started \\
    documents/firebase.google.com/docs/firestore/security/rules-structure`,
  )
  .option("--view <view>", "fields to include in the response: basic, content (default), or full")
  .before(requireAuth)
  .action(
    async (
      names: string[],
      options: DeveloperKnowledgeGetOptions,
    ): Promise<BatchGetDocumentsResponse> => {
      const rawNames = Array.isArray(names)
        ? names.map((name) => String(name).trim()).filter(Boolean)
        : [];
      if (rawNames.length === 0) {
        throw new FirebaseError("Must specify at least one document name.", { exit: 1 });
      }
      if (rawNames.length > MAX_BATCH_GET_DOCUMENTS) {
        throw new FirebaseError(
          `Cannot retrieve more than ${MAX_BATCH_GET_DOCUMENTS} documents in a single call.`,
          { exit: 1 },
        );
      }

      const normalizedNames = rawNames.map((name) => normalizeDocumentName(name));
      const view = parseDocumentView(options.view);
      const projectId = getProjectId(options);

      const response = await batchGetDocuments(normalizedNames, { view, projectId });
      const documents = response.documents || [];

      if (documents.length === 0) {
        throw new FirebaseError(`Document not found: ${normalizedNames.join(", ")}`, { exit: 1 });
      }

      const returnedNames = new Set(documents.map((doc) => doc.name));
      const missingNames = normalizedNames.filter((name) => !returnedNames.has(name));
      if (missingNames.length > 0) {
        logWarning(`The following document(s) were not found: ${missingNames.join(", ")}`);
      }

      logger.info(documents.map((doc) => formatDocument(doc)).join("\n\n---\n\n"));

      return response;
    },
  );
