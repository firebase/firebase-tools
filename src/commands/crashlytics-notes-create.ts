import { Command } from "../command";
import {
  CrashlyticsCommandOptions,
  requireAppId,
  requireIssueId,
  requireMobileApp,
  shortNoteId,
} from "../crashlytics/commandUtils";
import { createNote } from "../crashlytics/notes";
import { Note } from "../crashlytics/types";
import { FirebaseError } from "../error";
import { logger } from "../logger";
import { requireAuth } from "../requireAuth";
import { logSuccess } from "../utils";

/** Maximum note body size accepted by the Crashlytics API, in UTF-8 bytes. */
export const MAX_NOTE_BYTES = 8192;

export interface NotesCreateOptions extends CrashlyticsCommandOptions {
  issueId?: string;
  note?: string;
}

export const command = new Command("crashlytics:notes:create")
  .description("add a note to a Crashlytics issue")
  .option("--app <appId>", "the Firebase App ID")
  .option("--issue-id <issueId>", "the Crashlytics issue ID")
  .option("--note <text>", `the note text (up to ${MAX_NOTE_BYTES} bytes)`)
  .help(
    `Adds a note to a Crashlytics issue. The note is attributed to the signed-in account.
Notes are only supported for Android and Apple apps.

To write a note with multiple lines, include line breaks inside the quoted --note value.

Examples:
  firebase crashlytics:notes:create --app <appId> --issue-id <issueId> --note "Fixed in v2.4.1"
  firebase crashlytics:notes:create --app <appId> --issue-id <issueId> --note "$(cat triage.md)"`,
  )
  .before(requireAuth)
  .action(async (options: NotesCreateOptions): Promise<Note> => {
    const appId = requireAppId(options);
    requireMobileApp(appId, "crashlytics:notes:create");
    const issueId = requireIssueId(options, appId);
    const note = typeof options.note === "string" ? options.note : "";
    if (!note.trim()) {
      throw new FirebaseError("Must specify '--note <text>'.", { exit: 1 });
    }
    const noteBytes = Buffer.byteLength(note, "utf8");
    if (noteBytes > MAX_NOTE_BYTES) {
      throw new FirebaseError(
        `The note is ${noteBytes} bytes, but notes can be at most ${MAX_NOTE_BYTES} bytes (UTF-8).`,
        { exit: 1 },
      );
    }

    const created = await createNote(appId, issueId, note);

    const noteId = shortNoteId(created.name);
    logSuccess(
      noteId
        ? `Created note ${noteId} on issue ${issueId}.`
        : `Created a note on issue ${issueId}.`,
    );
    logger.info(
      `Run 'firebase crashlytics:notes:list --app ${appId} --issue-id ${issueId}' to see all notes on the issue.`,
    );
    return created;
  });
