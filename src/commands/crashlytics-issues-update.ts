import { Command } from "../command";
import {
  CrashlyticsCommandOptions,
  parseEnumOption,
  requireAppId,
  VALID_ISSUE_STATES,
} from "../crashlytics/commandUtils";
import { updateIssue } from "../crashlytics/issues";
import { Issue } from "../crashlytics/types";
import { FirebaseError } from "../error";
import { logger } from "../logger";
import { requireAuth } from "../requireAuth";
import { logSuccess } from "../utils";

export interface IssuesUpdateOptions extends CrashlyticsCommandOptions {
  state?: string;
}

export const command = new Command("crashlytics:issues:update <issueId>")
  .description("update the state of a Crashlytics issue (open, close, or mute)")
  .option("--app <appId>", "the Firebase App ID")
  .option(
    "--state <state>",
    `the new issue state: ${VALID_ISSUE_STATES.join(", ")} (case-insensitive)`,
  )
  .help(
    `Updates the state of a Crashlytics issue.

States:
  OPEN    the issue is ongoing
  CLOSED  the issue is resolved; Crashlytics may reopen it as regressed if it recurs
  MUTED   no alerts are sent for the issue

Examples:
  firebase crashlytics:issues:update --app <appId> --state CLOSED <issueId>
  firebase crashlytics:issues:update --app <appId> --state OPEN <issueId>
  firebase crashlytics:issues:update --app <appId> --state MUTED <issueId>`,
  )
  .before(requireAuth)
  .action(async (issueId: string, options: IssuesUpdateOptions): Promise<Issue> => {
    const appId = requireAppId(options);
    const trimmedIssueId = typeof issueId === "string" ? issueId.trim() : "";
    if (!trimmedIssueId) {
      throw new FirebaseError("Must specify '<issueId>'.", { exit: 1 });
    }
    const state = parseEnumOption(options.state, VALID_ISSUE_STATES, "--state");
    if (!state) {
      throw new FirebaseError(
        `Must specify '--state <state>'. Valid values are: ${VALID_ISSUE_STATES.join(", ")}.`,
        { exit: 1 },
      );
    }

    const issue = await updateIssue(appId, trimmedIssueId, state);

    // Android and Apple apps return only `name` and `state`, so fall back to the request values.
    logSuccess(`Updated issue ${issue.id || trimmedIssueId} to state ${issue.state || state}.`);
    logger.info(
      `Run 'firebase crashlytics:issues:get --app ${appId} ${trimmedIssueId}' to see the full issue details.`,
    );
    return issue;
  });
