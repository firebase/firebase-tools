import { checkMinRequiredVersion } from "../checkMinRequiredVersion";
import { Command } from "../command";
import { requireAuth } from "../requireAuth";
import { requireConfig } from "../requireConfig";
import { needProjectId } from "../projectUtils";
import { Options } from "../options";
import { getAppEngineLocation } from "../functionsConfig";
import { listAllFunctions as listFunctionsV1 } from "../gcp/cloudfunctions";
import { listAllFunctions as listFunctionsV2 } from "../gcp/cloudfunctionsv2";
import { listTopics, Topic } from "../gcp/pubsub";
import { listJobs, Job } from "../gcp/cloudscheduler";
import { listQueues, Queue } from "../gcp/cloudtasks";
import { listSecrets, Secret } from "../gcp/secretManager";
import { SECRET_LABEL } from "../extensions/secretsUtils";
import { logger } from "../logger";
import { check as checkAPIEnabled } from "../ensureApiEnabled";
import { cloudschedulerOrigin, cloudTasksOrigin, pubsubOrigin, secretManagerOrigin } from "../api";
import * as yaml from "yaml";
import { FirebaseError } from "../error";

const EXT_IID_LABELS = ["goog-firebase-ext-iid", "goog-firebase-mod-iid"];

export interface DiscoveredResource {
  type: string;
  name: string;
}

export const command = new Command("ext:resources:list <extensionInstanceId>")
  .description("list all the GCP resources associated with an extension ID")
  .before(checkMinRequiredVersion, "extMinVersion")
  .before(requireAuth)
  .action(async (instanceId: string, options: Options) => {
    const projectId = needProjectId(options);
    if (!await checkAPIEnabled(projectId, cloudschedulerOrigin(), "cloudScheduler", true)) {
      throw new FirebaseError("Resource scan requires Cloud Scheduler API to be enabled on your project. Enable it from the Google Cloud Console, then re-run this command.");
    }
    if (!await checkAPIEnabled(projectId, cloudTasksOrigin(), "cloudTasks", true)) {
      throw new FirebaseError("Resource scan requires Cloud Tasks API to be enabled on your project. Enable it from the Google Cloud Console, then re-run this command.");
    }
    if (!await checkAPIEnabled(projectId, pubsubOrigin(), "pubSub", true)) {
      throw new FirebaseError("Resource scan requires Pub/Sub API to be enabled on your project. Enable it from the Google Cloud Console, then re-run this command.");
    }
    if (!await checkAPIEnabled(projectId, secretManagerOrigin(), "secretManager", true)) {
      throw new FirebaseError("Resource scan requires Secret Manager API to be enabled on your project. Enable it from the Google Cloud Console, then re-run this command.");
    }

    const cloudFunctions = await cloudfunctionsForExtension(projectId, instanceId);
    let referencedLocations: string[] = [];
    for (const fn of cloudFunctions) {
      const match = fn.name.match(/(?:locations|regions|zones)\/([^/]+)/);
      if (!match) {
        throw new FirebaseError(`Unable to derive Cloud location from Function name "${fn.name}"`);
      }
      referencedLocations.push(match[1]);
    }
    if (!options.config) {
      logger.warn(`Not in a Firebase app directory (could not locate firebase.json). Assuming GAE location us-central1.`);
    } else {
      referencedLocations.push(getAppEngineLocation(options.config));
    }
    const fanoutRegions = [...new Set(["us-central1", ...referencedLocations])];

    const pubSubTopics = await pubsubTopicsForExtension(projectId, instanceId);
    const cloudSchedulerJobs = await cloudSchedulerJobsForExtension(
      projectId,
      instanceId,
      pubSubTopics,
      fanoutRegions,
    );
    const cloudTaskQueues = await cloudTaskQueuesForExtension(
      projectId,
      instanceId,
      cloudFunctions.map((f) => f.name.split("/").pop() as string),
      fanoutRegions,
    );
    const secrets = await unmigratedSecretsForExtension(projectId, instanceId);

    const output: DiscoveredResource[] = [];
    for (const fn of cloudFunctions) {
      output.push(fn);
    }
    for (const ps of pubSubTopics) {
      output.push({ type: "pubsub.googleapis.com/Topic", name: ps.name });
    }
    for (const cs of cloudSchedulerJobs) {
      output.push({ type: "cloudscheduler.googleapis.com/Job", name: cs.name });
    }
    for (const ct of cloudTaskQueues) {
      output.push({ type: "cloudtasks.googleapis.com/Queue", name: ct.name });
    }
    for (const s of secrets) {
      const fullSecretName = `projects/${projectId}/secrets/${s.name}`
      output.push({ type: "secretmanager.googleapis.com/Secret", name: fullSecretName });
    }
    logger.info(yaml.stringify(output));
    return output;
  });

function instanceIDInLabels(instanceId: string, labels: Record<string, string>): boolean {
  for (const labelToCheck of EXT_IID_LABELS) {
    if (labels[labelToCheck] === instanceId) {
      return true;
    }
  }
  return false;
}

/**
 * Scans for Cloud Functions (both v1 and v2) in the project associated with an extension instance.
 * DM always creates Functions with the instance ID stored as a label on the resource.
 */
async function cloudfunctionsForExtension(
  projectId: string,
  instanceId: string,
): Promise<DiscoveredResource[]> {
  const results: DiscoveredResource[] = [];
  const [v1Res, v2Res] = await Promise.all([
    listFunctionsV1(projectId),
    listFunctionsV2(projectId),
  ]);

  if (v1Res.unreachable.length > 0) {
    logger.warn(`Warning: unable to reach Functions regions ${v1Res.unreachable} for scan.`);
  }
  if (v2Res.unreachable.length > 0) {
    logger.warn(`Warning: unable to reach Functions regions ${v2Res.unreachable} for scan.`);
  }
  for (const fn1 of v1Res.functions) {
    if (instanceIDInLabels(instanceId, fn1.labels || {})) {
      results.push({ type: "cloudfunctions.googleapis.com/CloudFunction", name: fn1.name });
    }
  }
  for (const fn2 of v2Res.functions) {
    if (instanceIDInLabels(instanceId, fn2.labels || {})) {
      results.push({ type: "cloudfunctions.googleapis.com/Function", name: fn2.name });
    }
  }
  return results;
}

/**
 * Scans for pub/sub Topics in the project associated with an extension instance.
 * DM always creates Topics with the instance ID stored as a label on the resource.
 */
async function pubsubTopicsForExtension(projectId: string, instanceId: string): Promise<Topic[]> {
  const allTopics = (await listTopics(projectId)).topics;
  return allTopics.filter((t) => instanceIDInLabels(instanceId, t.labels || {}));
}

/**
 * Scans for Cloud Scheduler Jobs in the project associated with an extension instance.
 * Jobs are not labelled, so we have to rely on Mods server's naming conventions + falling back
 * to the description string on the created resource.
 */
async function cloudSchedulerJobsForExtension(
  projectId: string,
  instanceId: string,
  allTopics: Topic[],
  fanoutRegions: string[],
): Promise<Job[]> {
  const allTopicNamesForExt = allTopics.map((t) => t.name);
  const fanoutRes = await Promise.all(fanoutRegions.map((region) => listJobs(projectId, region)));
  const allJobs = fanoutRes
    .flat()
    .map((res) => res.jobs)
    .flat()
    .filter((job) => job);
  return allJobs.filter(
    (job) =>
      (job.pubsubTarget?.topicName && allTopicNamesForExt.includes(job.pubsubTarget?.topicName)) ||
      job.description?.startsWith(
        `Cloud Scheduler job for use by the Firebase Extension ${instanceId},`,
      ),
  );
}

/**
 * Scans for Task Queues in the project associated with an extension instance.
 * Queues are not labelled, so we have to rely on Mods server's naming conventions:
 * Queues are created with the same name as the Functions they are attached to.
 */
async function cloudTaskQueuesForExtension(
  projectId: string,
  instanceId: string,
  allFunctionIds: string[],
  fanoutRegions: string[]
): Promise<Queue[]> {
  const fanoutRes = await Promise.all(
    fanoutRegions.map((region) => listQueues(projectId, region)),
  );
  const allQueues = fanoutRes
    .flat()
    .map((res) => res.queues)
    .flat()
    .filter((queue) => queue);
  return allQueues.filter((queue) => allFunctionIds.includes(queue.name.split("/").pop() || ""));
}

/**
 * Scans for Secrets in the project associated with an extension instance.
 * Specifically relies on the "firebase-extensions-managed" label for safety.
 * Secrets that have been migrated to kits will have had that label stripped, and
 * BYO secrets will not be labelled in the first place.
 */
async function unmigratedSecretsForExtension(
  projectId: string,
  instanceId: string,
): Promise<Secret[]> {
  const allSecrets = await listSecrets(projectId);
  return allSecrets.filter((s) => s.labels[SECRET_LABEL] === instanceId);
}
