import { developerKnowledgeOrigin } from "../api";
import { Client } from "../apiv2";
import { ensure } from "../ensureApiEnabled";
import { FirebaseError, getErrMsg, getError } from "../error";

export const MAX_SEARCH_QUERY_LENGTH = 500;
export const MAX_ANSWER_QUERY_LENGTH = 2000;
export const MAX_FILTER_LENGTH = 500;
export const MAX_DOCUMENT_NAME_LENGTH = 500;
export const MAX_BATCH_GET_DOCUMENTS = 20;
export const DEFAULT_SEARCH_LIMIT = 5;
export const MAX_SEARCH_PAGE_SIZE = 100;
export const DEFAULT_DATA_SOURCE_FILTER = 'data_source = "firebase.google.com"';

export type DocumentView =
  | "DOCUMENT_VIEW_UNSPECIFIED"
  | "DOCUMENT_VIEW_BASIC"
  | "DOCUMENT_VIEW_CONTENT"
  | "DOCUMENT_VIEW_FULL";

export type DocumentViewName = "basic" | "full";

export const DEFAULT_DOCUMENT_VIEW: DocumentView = "DOCUMENT_VIEW_FULL";

const DOCUMENT_VIEW_MAP: Record<DocumentViewName, DocumentView> = {
  basic: "DOCUMENT_VIEW_BASIC",
  full: "DOCUMENT_VIEW_FULL",
};

export interface Document {
  name: string;
  uri?: string;
  content?: string;
  description?: string;
  dataSource?: string;
  title?: string;
  updateTime?: string;
  view?: DocumentView;
  contentLengthBytes?: number;
}

export interface DocumentChunk {
  parent: string;
  id: string;
  content: string;
  document?: Document;
  relevanceScore?: number;
}

export interface SearchDocumentChunksResponse {
  results?: DocumentChunk[];
  nextPageToken?: string;
}

export interface BatchGetDocumentsResponse {
  documents?: Document[];
}

export interface CitationSource {
  referenceIndex?: number;
}

export interface AnswerCitation {
  startIndex?: number;
  endIndex?: number;
  sources?: CitationSource[];
}

export interface DocumentReference {
  documentChunk?: DocumentChunk;
}

export interface AnswerReference {
  documentReference?: DocumentReference;
}

export interface Answer {
  answerText?: string;
  citations?: AnswerCitation[];
  references?: AnswerReference[];
}

export interface AnswerQueryResponse {
  answer?: Answer;
}

export interface SearchDocumentChunksOptions {
  filter?: string;
  limit?: number;
  projectId?: string;
}

export interface BatchGetDocumentsOptions {
  view?: DocumentView;
  projectId?: string;
}

export interface AnswerQueryOptions {
  filter?: string;
  projectId: string;
}

function getClient(): Client {
  // Omit apiVersion because v1:answerQuery uses a colon separator directly on /v1.
  return new Client({
    urlPrefix: developerKnowledgeOrigin(),
    auth: true,
  });
}

/**
 * Normalizes a document resource name or documentation URL into the canonical
 * `documents/{uri_without_scheme}` format expected by the Developer Knowledge API.
 */
export function normalizeDocumentName(input: string): string {
  let normalized = input.trim();
  if (!normalized) {
    throw new FirebaseError("Document name must not be empty.", { exit: 1 });
  }

  // Strip URL scheme, query parameters, and fragment if a full URL was supplied.
  normalized = normalized.replace(/^https?:\/\//i, "").replace(/[?#].*$/, "");

  if (!normalized.startsWith("documents/")) {
    normalized = `documents/${normalized}`;
  }

  if (normalized === "documents/") {
    throw new FirebaseError(
      `Invalid document name "${input}". Expected format: documents/{uri_without_scheme} (e.g., documents/firebase.google.com/docs/cli).`,
      { exit: 1 },
    );
  }

  if (normalized.length > MAX_DOCUMENT_NAME_LENGTH) {
    throw new FirebaseError(
      `Document name "${normalized}" exceeds the maximum length of ${MAX_DOCUMENT_NAME_LENGTH} characters.`,
      { exit: 1 },
    );
  }

  return normalized;
}

/**
 * Parses a CLI `--view` flag value into the API DocumentView enum value,
 * defaulting to `DOCUMENT_VIEW_FULL` when omitted.
 */
export function parseDocumentView(view?: string): DocumentView {
  if (!view) {
    return DEFAULT_DOCUMENT_VIEW;
  }
  const key = view.trim().toLowerCase() as DocumentViewName;
  const mapped = DOCUMENT_VIEW_MAP[key];
  if (!mapped) {
    throw new FirebaseError(
      `Invalid --view value "${view}". Must be one of: ${Object.keys(DOCUMENT_VIEW_MAP).join(", ")}.`,
      { exit: 1 },
    );
  }
  return mapped;
}

function resolveFilter(filter?: string): string | undefined {
  const effective = filter === undefined ? DEFAULT_DATA_SOURCE_FILTER : filter.trim() || undefined;
  if (effective && effective.length > MAX_FILTER_LENGTH) {
    throw new FirebaseError(
      `Filter exceeds the maximum length of ${MAX_FILTER_LENGTH} characters.`,
      { exit: 1 },
    );
  }
  return effective;
}

async function prepareRequestHeaders(projectId?: string): Promise<Record<string, string>> {
  if (!projectId) {
    return {};
  }
  await ensure(projectId, developerKnowledgeOrigin(), "developerknowledge", /* silent= */ true);
  return { "x-goog-user-project": projectId };
}

function wrapApiError(err: unknown, action: string, projectId?: string): FirebaseError {
  if (err instanceof FirebaseError) {
    const msg = err.message || "";
    if (
      !projectId &&
      err.status === 403 &&
      (msg.includes("quota project") || msg.includes("SERVICE_DISABLED"))
    ) {
      return new FirebaseError(
        `${action}: ${msg}\nTry passing --project <project_id> or running "firebase use <project_id>" to specify a project with developerknowledge.googleapis.com enabled.`,
        { original: err, status: err.status, exit: err.exit },
      );
    }
    return err;
  }
  return new FirebaseError(`${action}: ${getErrMsg(err)}`, {
    original: getError(err),
  });
}

/**
 * Searches Google developer documentation chunks via DeveloperKnowledge.SearchDocumentChunks.
 */
export async function searchDocumentChunks(
  query: string,
  options: SearchDocumentChunksOptions = {},
): Promise<DocumentChunk[]> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    throw new FirebaseError("Search query must not be empty.", { exit: 1 });
  }
  if (trimmedQuery.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new FirebaseError(
      `Search query exceeds the maximum length of ${MAX_SEARCH_QUERY_LENGTH} characters.`,
      { exit: 1 },
    );
  }
  const filter = resolveFilter(options.filter);

  const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new FirebaseError("--limit must be a positive integer.", { exit: 1 });
  }

  const headers = await prepareRequestHeaders(options.projectId);
  const client = getClient();
  const results: DocumentChunk[] = [];
  let pageToken: string | undefined;

  try {
    while (results.length < limit) {
      const remaining = limit - results.length;
      const pageSize = Math.min(remaining, MAX_SEARCH_PAGE_SIZE);
      const queryParams = new URLSearchParams();
      queryParams.set("query", trimmedQuery);
      queryParams.set("pageSize", String(pageSize));
      if (filter) {
        queryParams.set("filter", filter);
      }
      if (pageToken) {
        queryParams.set("pageToken", pageToken);
      }

      const res = await client.get<SearchDocumentChunksResponse>(
        "/v1/documents:searchDocumentChunks",
        {
          queryParams,
          headers,
        },
      );

      const pageResults = res.body?.results || [];
      results.push(...pageResults);

      if (!res.body?.nextPageToken || pageResults.length === 0) {
        break;
      }
      pageToken = res.body?.nextPageToken;
    }
  } catch (err: unknown) {
    throw wrapApiError(err, "Failed to search developer knowledge documents", options.projectId);
  }

  return results.slice(0, limit);
}

/**
 * Retrieves one or more documents via DeveloperKnowledge.BatchGetDocuments.
 */
export async function batchGetDocuments(
  names: string[],
  options: BatchGetDocumentsOptions = {},
): Promise<BatchGetDocumentsResponse> {
  if (names.length === 0) {
    throw new FirebaseError("Must specify at least one document name.", { exit: 1 });
  }
  if (names.length > MAX_BATCH_GET_DOCUMENTS) {
    throw new FirebaseError(
      `Cannot retrieve more than ${MAX_BATCH_GET_DOCUMENTS} documents in a single call.`,
      { exit: 1 },
    );
  }

  const normalizedNames = names.map((name) => normalizeDocumentName(name));
  const headers = await prepareRequestHeaders(options.projectId);
  const client = getClient();

  const queryParams = new URLSearchParams();
  for (const name of normalizedNames) {
    queryParams.append("names", name);
  }
  queryParams.set("view", options.view ?? DEFAULT_DOCUMENT_VIEW);

  try {
    const res = await client.get<BatchGetDocumentsResponse>("/v1/documents:batchGet", {
      queryParams,
      headers,
    });
    return res.body || {};
  } catch (err: unknown) {
    throw wrapApiError(err, "Failed to retrieve developer knowledge documents", options.projectId);
  }
}

/**
 * Answers a natural language query using grounded generation via DeveloperKnowledge.AnswerQuery.
 */
export async function answerQuery(
  query: string,
  options: AnswerQueryOptions,
): Promise<AnswerQueryResponse> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    throw new FirebaseError("Query must not be empty.", { exit: 1 });
  }
  if (trimmedQuery.length > MAX_ANSWER_QUERY_LENGTH) {
    throw new FirebaseError(
      `Query exceeds the maximum length of ${MAX_ANSWER_QUERY_LENGTH} characters.`,
      { exit: 1 },
    );
  }
  const filter = resolveFilter(options.filter);

  const headers = await prepareRequestHeaders(options.projectId);
  const client = getClient();

  const body: { query: string; filter?: string } = {
    query: trimmedQuery,
    ...(filter ? { filter } : {}),
  };

  try {
    const res = await client.post<typeof body, AnswerQueryResponse>("/v1:answerQuery", body, {
      headers,
    });
    return res.body || {};
  } catch (err: unknown) {
    throw wrapApiError(err, "Failed to answer developer knowledge query", options.projectId);
  }
}
