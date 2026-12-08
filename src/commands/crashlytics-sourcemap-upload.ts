import * as fs from "fs";
import * as path from "path";
import { statSync } from "fs-extra";
import { readdirRecursive } from "../fsAsync";
import { Command } from "../command";
import { FirebaseError } from "../error";
import { logLabeledBullet } from "../utils";
import { needProjectId } from "../projectUtils";
import { getProjectNumber } from "../getProjectNumber";
import { requireAuth } from "../requireAuth";
import {
  CommandOptions,
  checkGoogleAppID,
  getAppVersion,
  upsertBucket,
  findSourceMapMappings,
  uploadSourceMaps,
} from "../crashlytics/sourcemap";

export const command = new Command("crashlytics:sourcemap:upload [mappingFiles]")
  .description("upload javascript source maps to de-minify stack traces")
  .option("--app <appID>", "the app id of your Firebase app")
  .option(
    "--location <locationId>",
    "region for registering sourcemap files, for example 'us-east5' (default: 'global')",
  )
  .option(
    "--bucket-location <bucketLocation>",
    "the location of a project Cloud Storage bucket to upload to (defaults to Firebase-managed storage)",
  )
  .option(
    "--app-version <appVersion>",
    "the version of your Firebase app (defaults to Git commit hash, if available)",
  )
  .option("--clean", "delete source map (.js.map) files after successful upload")
  .before(requireAuth)
  .action(async (mappingFiles: string | undefined, options: CommandOptions) => {
    checkGoogleAppID(options);

    // App version
    const appVersion = getAppVersion(options);

    // Get project identifiers
    const projectId = needProjectId(options);

    // Create bucket, if requested
    let bucketName: string | undefined;
    if (options.bucketLocation) {
      const projectNumber = await getProjectNumber(options);
      bucketName = await upsertBucket(projectId, projectNumber, options);
    }

    // Find and upload mapping files
    const rootDir = path.resolve(options.projectRoot ?? process.cwd());
    const filePath = mappingFiles ? path.resolve(mappingFiles) : rootDir;

    let fstat: fs.Stats;
    try {
      fstat = statSync(filePath);
    } catch (e) {
      throw new FirebaseError(
        "provide a valid directory to mapping file(s), e.g. app/build/outputs",
      );
    }
    let successCount = 0;
    const failedFiles: string[] = [];
    if (fstat.isDirectory()) {
      logLabeledBullet("crashlytics", "Looking for mapping files in your directory...");
      const files = await readdirRecursive({
        path: filePath,
        ignoreStrings: ["node_modules", ".git"],
        maxDepth: 20,
      });

      // For `.next`, we use `path.dirname(filePath)` to keep it a part of baseDir so that
      // we can swap in the `_next` prefix for subsequent mapping file path adjustments.
      const baseDir = path.basename(filePath) === ".next" ? path.dirname(filePath) : filePath;
      const mappings = await findSourceMapMappings(files, baseDir);

      const result = await uploadSourceMaps(mappings, {
        projectId,
        bucketName,
        appVersion,
        options,
      });
      successCount = result.successCount;
      failedFiles.push(...result.failedFiles);
    } else {
      throw new FirebaseError(
        "provide a valid directory to mapping file(s), e.g. app/build/outputs",
      );
    }
    const targetSuffix = bucketName ? ` to ${bucketName}` : "";
    logLabeledBullet(
      "crashlytics",
      `Uploaded ${successCount} (${failedFiles.length} failed) mapping files${targetSuffix}`,
    );
    if (options.clean && successCount > 0) {
      logLabeledBullet("crashlytics", `Deleted ${successCount} uploaded mapping files`);
    }
    if (failedFiles.length > 0) {
      logLabeledBullet(
        "crashlytics",
        `Could not upload the following files:\n${failedFiles.join("\n")}`,
      );
    }
  });
