import * as Table from "cli-table3";

import { Command } from "../command";
import {
  CrashlyticsCommandOptions,
  parsePositiveIntOption,
  requireAppId,
  requireIssueId,
  requireMobileApp,
  shortNoteId,
  writeOutputFileIfRequested,
} from "../crashlytics/commandUtils";
import { listNotes } from "../crashlytics/notes";
import { ListNotesResponse, Note } from "../crashlytics/types";
import { logger } from "../logger";
import { requireAuth } from "../requireAuth";

const DEFAULT_LIMIT = 20;
// The API returns at most 100 notes per page.
const MAX_LIMIT = 100;
const NOTE_COLUMN_WIDTH = 60;

export interface NotesListOptions extends CrashlyticsCommandOptions {
  issueId?: string;
  limit?: string | number;
}

function logNotes(notes: Note[]): void {
  const table = new Table({
    head: ["Note ID", "Author", "Created", "Note"],
    style: { head: ["green"] },
    // Size the ID, author, and time columns to their content; wrap long note bodies.
    colWidths: [null, null, null, NOTE_COLUMN_WIDTH],
    wordWrap: true,
  });
  for (const note of notes) {
    table.push([shortNoteId(note.name), note.author || "", note.createTime || "", note.body || ""]);
  }
  logger.info(table.toString());
}

export const command = new Command("crashlytics:notes:list")
  .description("list the notes on a Crashlytics issue")
  .option("--app <appId>", "the Firebase App ID")
  .option("--issue-id <issueId>", "the Crashlytics issue ID")
  .option(
    "-n, --limit <number>",
    `maximum number of notes to return (1-${MAX_LIMIT}, default: ${DEFAULT_LIMIT})`,
  )
  .option("-o, --output <path>", "write raw JSON output to a file")
  .withForce("overwrite output file without prompting")
  .help(
    `Lists the notes on a Crashlytics issue, newest first.
Notes are only supported for Android and Apple apps.

Examples:
  firebase crashlytics:notes:list --app <appId> --issue-id <issueId>
  firebase crashlytics:notes:list --app <appId> --issue-id <issueId> --limit 50`,
  )
  .before(requireAuth)
  .action(async (options: NotesListOptions): Promise<ListNotesResponse> => {
    const appId = requireAppId(options);
    requireMobileApp(appId, "crashlytics:notes:list");
    const issueId = requireIssueId(options, appId);
    const limit = parsePositiveIntOption(options.limit, "--limit", {
      defaultValue: DEFAULT_LIMIT,
      max: MAX_LIMIT,
    });

    const response = await listNotes(appId, issueId, limit);
    if (await writeOutputFileIfRequested(response, options)) {
      return response;
    }

    const notes = response.notes || [];
    if (notes.length === 0) {
      logger.info(
        `No notes found for issue ${issueId}. Run 'firebase crashlytics:notes:create --app ${appId} --issue-id ${issueId} --note "<text>"' to add one.`,
      );
      return response;
    }
    logNotes(notes);
    if (response.nextPageToken) {
      logger.info(
        limit < MAX_LIMIT
          ? `Showing the ${notes.length} most recent notes. Use '--limit <number>' to show more (up to ${MAX_LIMIT}).`
          : `Showing the ${notes.length} most recent notes. Older notes are not shown.`,
      );
    }
    return response;
  });
