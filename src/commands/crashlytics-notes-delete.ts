import { Command } from "../command";
import {
  CrashlyticsCommandOptions,
  requireAppId,
  requireIssueId,
  requireMobileApp,
} from "../crashlytics/commandUtils";
import { deleteNote } from "../crashlytics/notes";
import { FirebaseError, getErrMsg, getError, getErrStatus } from "../error";
import * as prompt from "../prompt";
import { requireAuth } from "../requireAuth";
import { logSuccess } from "../utils";

export interface NotesDeleteOptions extends CrashlyticsCommandOptions {
  issueId?: string;
}

/** Returned for `--json` after a note is deleted. */
export interface NotesDeleteResult {
  appId: string;
  issueId: string;
  noteId: string;
}

export const command = new Command("crashlytics:notes:delete <noteId>")
  .description("delete a note from a Crashlytics issue")
  .option("--app <appId>", "the Firebase App ID")
  .option("--issue-id <issueId>", "the Crashlytics issue ID that the note belongs to")
  .withForce("delete the note without prompting for confirmation")
  .help(
    `Deletes a note from a Crashlytics issue. This cannot be undone.
Notes are only supported for Android and Apple apps.

<noteId> is the note ID shown by 'crashlytics:notes:list' (the last segment of the note's
"name"). You are asked to confirm the deletion unless --force is set; in non-interactive
mode (including --json), --force is required.

Examples:
  firebase crashlytics:notes:delete --app <appId> --issue-id <issueId> <noteId>
  firebase crashlytics:notes:delete --app <appId> --issue-id <issueId> --force <noteId>`,
  )
  .before(requireAuth)
  .action(async (noteId: string, options: NotesDeleteOptions): Promise<NotesDeleteResult> => {
    const appId = requireAppId(options);
    requireMobileApp(appId, "crashlytics:notes:delete");
    const issueId = requireIssueId(options, appId);
    const listHint = `Run 'firebase crashlytics:notes:list --app ${appId} --issue-id ${issueId}' to find note IDs.`;
    const trimmedNoteId = typeof noteId === "string" ? noteId.trim() : "";
    if (!trimmedNoteId) {
      throw new FirebaseError(`Must specify '<noteId>'. ${listHint}`, { exit: 1 });
    }
    if (trimmedNoteId.includes("/")) {
      throw new FirebaseError(
        `Invalid note ID '${trimmedNoteId}'. Pass only the note ID (the last segment of the note's "name"), not the full resource name. ${listHint}`,
        { exit: 1 },
      );
    }

    if (!options.force) {
      if (options.nonInteractive || prompt.isNonInteractive()) {
        throw new FirebaseError(
          `Deleting a note requires confirmation. Pass --force to delete note ${trimmedNoteId} without prompting.`,
          { exit: 1 },
        );
      }
      const confirmed = await prompt.confirm({
        message: `Delete note ${trimmedNoteId} from issue ${issueId}? This cannot be undone.`,
        default: false,
        nonInteractive: options.nonInteractive,
      });
      if (!confirmed) {
        throw new FirebaseError("Note deletion canceled.", { exit: 1 });
      }
    }

    try {
      await deleteNote(appId, issueId, trimmedNoteId);
    } catch (err: unknown) {
      const status = getErrStatus(err);
      if (status === 400 || status === 404) {
        throw new FirebaseError(`${getErrMsg(err)}\n${listHint}`, {
          exit: 1,
          status,
          original: getError(err),
        });
      }
      throw err;
    }

    logSuccess(`Deleted note ${trimmedNoteId} from issue ${issueId}.`);
    return { appId, issueId, noteId: trimmedNoteId };
  });
