import * as clc from "colorette";

import { FirebaseError } from "../error";
import {
  AnswerQueryResponse,
  DEFAULT_SEARCH_LIMIT,
  Document,
  DocumentChunk,
} from "../gcp/developerknowledge";

export interface SourceInfo {
  parent: string;
  title?: string;
  uri?: string;
}

/**
 * Parses and validates the `--limit` option as a positive integer.
 */
export function parseLimit(limitOpt?: string | number): number {
  if (limitOpt === undefined) {
    return DEFAULT_SEARCH_LIMIT;
  }
  const trimmed = String(limitOpt).trim();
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

/**
 * Formats a single Developer Knowledge search chunk for terminal output.
 */
export function formatChunk(chunk: DocumentChunk, index: number): string {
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

/**
 * Formats a single Developer Knowledge document for terminal output.
 */
export function formatDocument(doc: Document): string {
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

/**
 * Extracts deduplicated source references from an AnswerQueryResponse.
 */
export function extractUniqueSources(response?: AnswerQueryResponse): SourceInfo[] {
  const seen = new Set<string>();
  const sources: SourceInfo[] = [];

  for (const ref of response?.answer?.references || []) {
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
