import * as _ from "lodash";
import { bold } from "colorette";
import * as fs from "fs-extra";

import * as gcp from "./gcp";
import { logger } from "./logger";
import { FirebaseError, getErrMsg, getErrStatus } from "./error";
import * as utils from "./utils";

import { confirm } from "./prompt";
import { ListRulesetsEntry, Release, RulesetFile } from "./gcp/rules";
import { getProjectNumber } from "./getProjectNumber";
import { addServiceAccountToRoles, serviceAccountHasRoles } from "./gcp/resourceManager";

// The status code the Firebase Rules backend sends to indicate too many rulesets.
const QUOTA_EXCEEDED_STATUS_CODE = 429;

// How many old rulesets is enough to cause problems?
const RULESET_COUNT_LIMIT = 1000;

// how many old rulesets should we delete to free up quota?
const RULESETS_TO_GC = 10;

// Cross service function definition regex
const CROSS_SERVICE_FUNCTIONS = /firestore\.(get|exists)/;

// Cross service rules for Storage role
const CROSS_SERVICE_RULES_ROLE = "roles/firebaserules.firestoreServiceAgent";

/**
 * Services that have rulesets.
 */
export enum RulesetServiceType {
  CLOUD_FIRESTORE = "cloud.firestore",
  FIREBASE_STORAGE = "firebase.storage",
}

/**
 * Printable names of RulesetServiceTypes.
 */
const RulesetType = {
  [RulesetServiceType.CLOUD_FIRESTORE]: "firestore",
  [RulesetServiceType.FIREBASE_STORAGE]: "storage",
};

/**
 * RulesDeploy encapsulates logic for deploying rules.
 */
export class RulesDeploy {
  private rulesFiles: Array<{ path: string; files: RulesetFile[]; databaseId?: string }>;
  private rulesetNames: { [key: string]: string };

  /**
   * Creates a RulesDeploy instance.
   * @param options The CLI options object.
   * @param type The service type for which this ruleset is associated.
   */
  constructor(
    public options: any,
    private type: RulesetServiceType,
  ) {
    this.rulesFiles = [];
    this.rulesetNames = {};
  }

  /**
   * Adds a new project-relative file to be included in compilation and
   * deployment for this RulesDeploy.
   * @param path path of file to be included.
   */
  addFile(path: string, databaseId?: string): void {
    const fullPath = this.options.config.path(path);
    let src;
    try {
      src = fs.readFileSync(fullPath, "utf8");
    } catch (e: any) {
      logger.debug("[rules read error]", e.stack);
      throw new FirebaseError(`Error reading rules file ${bold(path)}`);
    }

    this.rulesFiles.push({ path, files: [{ name: path, content: src }], databaseId });
  }

  /**
   * Compile all rulesets tied to this deploy, rejecting on first
   * compilation error.
   */
  async compile(): Promise<void> {
    await Promise.all(
      this.rulesFiles.map((entry) => {
        return this.compileRuleset(entry.path, entry.files);
      }),
    );
  }

  /**
   * Returns the latest ruleset's name and content.
   * @param service The service to fetch the rulesets.
   * @return An object containing the latest name and content of the current rules.
   */
  private async getCurrentRules(
    service: RulesetServiceType,
    releases: Release[],
    databaseId?: string,
  ): Promise<{ latestName: string | null; latestContent: RulesetFile[] | null }> {
    const latestName = await gcp.rules.getLatestRulesetName(
      this.options.project,
      service,
      releases,
      databaseId,
    );
    let latestContent: RulesetFile[] | null = null;
    if (latestName) {
      latestContent = await gcp.rules.getRulesetContent(latestName);
    }
    return { latestName, latestContent };
  }

  async checkStorageRulesIamPermissions(rulesContent?: string): Promise<void> {
    // Skip if no cross-service rules
    if (!rulesContent || rulesContent.match(CROSS_SERVICE_FUNCTIONS) === null) {
      return;
    }

    // We have cross-service rules. Now check the P4SA permission
    const projectNumber = await getProjectNumber(this.options);
    const saEmail = `service-${projectNumber}@gcp-sa-firebasestorage.iam.gserviceaccount.com`;
    let needsRoleGrant = false;
    try {
      if (await serviceAccountHasRoles(projectNumber, saEmail, [CROSS_SERVICE_RULES_ROLE], true)) {
        return;
      }

      if (!this.options.nonInteractive || this.options.force) {
        // Prompt user to ask if they want to add the service account
        const addRole = await confirm({
          message: `Cloud Storage for Firebase needs an IAM Role to use cross-service rules. Grant the new role?`,
          default: true,
          force: this.options.force,
          nonInteractive: this.options.nonInteractive,
        });

        // Try to add the role to the service account
        if (addRole) {
          await addServiceAccountToRoles(projectNumber, saEmail, [CROSS_SERVICE_RULES_ROLE], true);
          utils.logLabeledBullet(
            RulesetType[this.type],
            "updated service account for cross-service rules...",
          );
        }
        return;
      }

      needsRoleGrant = true;
    } catch (e: unknown) {
      logger.warn(
        "[rules] Error checking or updating Cloud Storage for Firebase service account permissions.",
      );
      logger.warn("[rules] Cross-service Storage rules may not function properly", getErrMsg(e));
    }

    if (needsRoleGrant) {
      throw new FirebaseError(
        `Cloud Storage for Firebase needs the IAM role ${CROSS_SERVICE_RULES_ROLE} on ${saEmail} to use cross-service rules, and cannot prompt for confirmation in non-interactive mode. ` +
          `Pass --force to grant the role automatically, or grant ${CROSS_SERVICE_RULES_ROLE} to ${saEmail} manually.`,
        { exit: 1 },
      );
    }
  }

  /**
   * Create rulesets for each file added to this deploy, and record
   * the name for use in the release process later.
   *
   * If the ruleset to create is identical to the latest existing ruleset,
   * then we record the existing ruleset name instead of creating a duplicate.
   *
   * @param service The service to create a ruleset.
   * @return All the names of the rulesets that were created.
   */
  async createRulesets(service: RulesetServiceType): Promise<string[]> {
    const createdRulesetNames: string[] = [];
    const releases = await gcp.rules.listAllReleases(this.options.project);

    // TODO: Make this into a more useful helper method.
    // Gather the files to be uploaded.
    const newRulesetsByKey = new Map<string, Promise<string>>();
    for (const entry of this.rulesFiles) {
      const { path: filename, files, databaseId } = entry;

      // Normalize databaseId for default database
      const normalizedDatabaseId = databaseId === "(default)" ? undefined : databaseId;

      const { latestName: latestRulesetName, latestContent: latestRulesetContent } =
        await this.getCurrentRules(service, releases, normalizedDatabaseId);

      const key =
        this.type === RulesetServiceType.FIREBASE_STORAGE
          ? filename
          : `${filename}:${databaseId || ""}`;

      if (latestRulesetName && _.isEqual(files, latestRulesetContent)) {
        utils.logLabeledBullet(
          RulesetType[this.type],
          `latest version of ${bold(filename)} already up to date, skipping upload...`,
        );
        this.rulesetNames[key] = latestRulesetName;
        continue;
      }
      if (service === RulesetServiceType.FIREBASE_STORAGE) {
        await this.checkStorageRulesIamPermissions(files[0]?.content);
      }

      utils.logLabeledBullet(RulesetType[this.type], `uploading rules ${bold(filename)}...`);

      let attachmentPoint: string | undefined;
      if (
        this.type === RulesetServiceType.CLOUD_FIRESTORE &&
        databaseId &&
        databaseId !== "(default)"
      ) {
        const projectNumber = await getProjectNumber(this.options);
        attachmentPoint = `firestore.googleapis.com/projects/${projectNumber}/databases/${databaseId}`;
      }

      newRulesetsByKey.set(
        key,
        gcp.rules.createRuleset(this.options.project, files, attachmentPoint),
      );
    }

    try {
      await Promise.all(newRulesetsByKey.values());
      // All the values are now resolves, so `await` here reads the strings.
      for (const [key, rulesetName] of newRulesetsByKey) {
        this.rulesetNames[key] = await rulesetName;
        createdRulesetNames.push(await rulesetName);
      }
    } catch (err: unknown) {
      if (getErrStatus(err) !== QUOTA_EXCEEDED_STATUS_CODE) {
        throw err;
      }
      utils.logLabeledBullet(RulesetType[this.type], "quota exceeded error while uploading rules");

      const history: ListRulesetsEntry[] = await gcp.rules.listAllRulesets(this.options.project);

      if (history.length > RULESET_COUNT_LIMIT) {
        const confirmed = await confirm({
          message: `You have ${history.length} rules, do you want to delete the oldest ${RULESETS_TO_GC} to free up space?`,
          force: this.options.force,
        });
        if (confirmed) {
          // Find the oldest unreleased rulesets. The rulesets are sorted reverse-chronlogically.
          const releases: Release[] = await gcp.rules.listAllReleases(this.options.project);
          const unreleased: ListRulesetsEntry[] = history.filter((ruleset) => {
            return !releases.find((release) => release.rulesetName === ruleset.name);
          });
          const entriesToDelete = unreleased.reverse().slice(0, RULESETS_TO_GC);
          // To avoid running into quota issues, delete entries in _serial_ rather than parallel.
          for (const entry of entriesToDelete) {
            await gcp.rules.deleteRuleset(this.options.project, gcp.rules.getRulesetId(entry));
            logger.debug(`[rules] Deleted ${entry.name}`);
          }
          utils.logLabeledWarning(RulesetType[this.type], "retrying rules upload");
          return this.createRulesets(service);
        }
      }
    }
    return createdRulesetNames;
  }

  /**
   * Releases the rules from the given file and resource name.
   * @param filename The filename to release.
   * @param resourceName The release name to release these as.
   * @param subResourceName An optional sub-resource name to append to the
   *   release name. This is required if resourceName === FIREBASE_STORAGE.
   */
  async release(
    filename: string,
    resourceName: RulesetServiceType,
    subResourceName?: string,
  ): Promise<void> {
    // Cast as a RulesetServiceType to test the value against known types.
    if (resourceName === RulesetServiceType.FIREBASE_STORAGE && !subResourceName) {
      throw new FirebaseError(`Cannot release resource type "${resourceName}"`);
    }

    const key =
      this.type === RulesetServiceType.FIREBASE_STORAGE
        ? filename
        : `${filename}:${subResourceName || ""}`;
    const releaseName =
      subResourceName && subResourceName !== "(default)"
        ? `${resourceName}/${subResourceName}`
        : resourceName;

    await gcp.rules.updateOrCreateRelease(
      this.options.project,
      this.rulesetNames[key],
      releaseName,
    );
    utils.logLabeledSuccess(
      RulesetType[this.type],
      `released rules ${bold(filename)} to ${bold(resourceName)}`,
    );
  }

  /**
   * Attempts to compile a ruleset.
   * @param filename The filename to compile.
   * @param files The files to compile.
   */
  private async compileRuleset(filename: string, files: RulesetFile[]): Promise<void> {
    utils.logLabeledBullet(this.type, `checking ${bold(filename)} for compilation errors...`);
    const response = await gcp.rules.testRuleset(this.options.project, files);
    if (_.get(response, "body.issues", []).length) {
      const warnings: string[] = [];
      const errors: string[] = [];
      response.body.issues.forEach((issue: any) => {
        const issueMessage = `[${issue.severity.substring(0, 1)}] ${issue.sourcePosition.line}:${
          issue.sourcePosition.column
        } - ${issue.description}`;

        if (issue.severity === "ERROR") {
          errors.push(issueMessage);
        } else {
          warnings.push(issueMessage);
        }
      });

      if (warnings.length > 0) {
        warnings.forEach((warning) => {
          utils.logWarning(warning);
        });
      }

      if (errors.length > 0) {
        const add = errors.length === 1 ? "" : "s";
        const message = `Compilation error${add} in ${bold(filename)}:\n${errors.join("\n")}`;
        throw new FirebaseError(message, { exit: 1 });
      }
    }

    utils.logLabeledSuccess(this.type, `rules file ${bold(filename)} compiled successfully`);
  }
}
