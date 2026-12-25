import { logger } from "../logger";
import { FirebaseError, getErrMsg, getError, getErrStatus } from "../error";
import { crashlyticsRequest, parseProjectNumber, TIMEOUT } from "./utils";
import { ListNotesResponse, Note } from "./types";

type NoteRequest = {
  body: string;
};

/**
 * Create a Crashlytics note for an issue.
 * @param appId Firebase app id
 * @param issueId Crashlytics issue id
 * @param note The note to add
 * @return the created Note
 */
export async function createNote(appId: string, issueId: string, note: string): Promise<Note> {
  const requestProjectNumber = parseProjectNumber(appId);
  logger.debug(
    `[crashlytics] createNote called with appId: ${appId}, issueId: ${issueId}, note: ${note}`,
  );
  try {
    const response = await crashlyticsRequest<NoteRequest, Note>(requestProjectNumber, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      path: `/projects/${requestProjectNumber}/apps/${appId}/issues/${issueId}/notes`,
      body: { body: note },
      timeout: TIMEOUT,
    });

    return response.body;
  } catch (err: unknown) {
    throw new FirebaseError(
      `Failed to create note for issue ${issueId}, app ${appId}: ${getErrMsg(err)}`,
      {
        original: getError(err),
        status: getErrStatus(err),
      },
    );
  }
}

/**
 * Delete a Crashlytics note from an issue.
 * @param appId Firebase app id
 * @param issueId Crashlytics issue id
 * @param noteId Crashlytics note id
 */
export async function deleteNote(appId: string, issueId: string, noteId: string): Promise<string> {
  const requestProjectNumber = parseProjectNumber(appId);
  logger.debug(
    `[crashlytics] deleteNote called with appId: ${appId}, issueId: ${issueId}, noteId: ${noteId}`,
  );
  await crashlyticsRequest<void, void>(requestProjectNumber, {
    method: "DELETE",
    path: `/projects/${requestProjectNumber}/apps/${appId}/issues/${issueId}/notes/${noteId}`,
    timeout: TIMEOUT,
  });
  return `Deleted note ${noteId}`;
}

/**
 * Lists Crashlytics notes for an issue.
 * @param appId Firebase app id
 * @param issueId Crashlytics issue id
 * @param pageSize The number of notes to return
 * @return The notes, newest first, and a `nextPageToken` if more notes exist
 */
export async function listNotes(
  appId: string,
  issueId: string,
  pageSize = 20,
): Promise<ListNotesResponse> {
  const requestProjectNumber = parseProjectNumber(appId);
  const queryParams = new URLSearchParams();
  queryParams.set("page_size", `${pageSize}`);
  logger.debug(
    `[crashlytics] listNotes called with appId: ${appId}, issueId: ${issueId}, pageSize: ${pageSize}`,
  );
  const response = await crashlyticsRequest<void, ListNotesResponse>(requestProjectNumber, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
    },
    path: `/projects/${requestProjectNumber}/apps/${appId}/issues/${issueId}/notes`,
    queryParams: queryParams,
    timeout: TIMEOUT,
  });
  response.body.notes ??= [];
  return response.body;
}
