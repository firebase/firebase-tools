import { checkMinRequiredVersion } from "../checkMinRequiredVersion";
import { Command } from "../command";
import { needProjectId } from "../projectUtils";
import { Options } from "../options";
import { listAllFunctions as listFunctionsV1 } from "../gcp/cloudfunctions";
import { listAllFunctions as listFunctionsV2 } from "../gcp/cloudfunctionsv2";
import { listTopics, Topic } from "../gcp/pubsub";
import { listJobs, Job } from "../gcp/cloudscheduler";
import { listQueues, Queue } from "../gcp/cloudtasks";
import { listSecrets, Secret } from "../gcp/secretManager";
import { SECRET_LABEL } from "../extensions/secretsUtils";
import { logger } from "../logger";
import * as yaml from "yaml";

const EXT_IID_LABELS = ["goog-firebase-ext-iid", "goog-firebase-mod-iid"];

export interface DiscoveredResource {
  type: string;
  name: string;
}

export const command = new Command("ext:resources:list <extensionInstanceId>")
  .description("list all the GCP resources associated with an extension ID")
  .before(checkMinRequiredVersion, "extMinVersion")
  .action(async (instanceId: string, options: Options) => {
    const projectId = needProjectId(options);
    const cloudFunctions = await cloudfunctionsForExtension(projectId, instanceId);
    const pubSubTopics = await pubsubTopicsForExtension(projectId, instanceId);
    const cloudSchedulerJobs = await cloudSchedulerJobsForExtension(
      projectId,
      instanceId,
      pubSubTopics,
    );
    const cloudTaskQueues = await cloudTaskQueuesForExtension(
      projectId,
      instanceId,
      cloudFunctions.map((f) => f.name.split("/").pop() as string),
    );
    const secrets = await unmigratedSecretsForExtension(projectId, instanceId);

    const output: DiscoveredResource[] = [];
    for (const fn of cloudFunctions) {
      output.push({ type: fn.resourceType, name: fn.name });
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
      output.push({ type: "secretmanager.googleapis.com/Secret", name: s.name });
    }
    logger.info(yaml.stringify(output));
  });

function instanceIDInLabels(instanceId: string, labels: Record<string, string>): boolean {
  for (const labelToCheck of EXT_IID_LABELS) {
    if (labels[labelToCheck] === instanceId) {
      return true;
    }
  }
  return false;
}

export interface FunctionResource {
  resourceType: string;
  name: string;
}

/**
 * Scans for Cloud Functions (both v1 and v2) in the project associated with an extension instance.
 * DM always creates Functions with the instance ID stored as a label on the resource.
 */
async function cloudfunctionsForExtension(
  projectId: string,
  instanceId: string,
): Promise<FunctionResource[]> {
  const results: FunctionResource[] = [];
  const [v1Res, v2Res] = await Promise.all([
    listFunctionsV1(projectId),
    listFunctionsV2(projectId),
  ]);
  console.log(JSON.stringify(v1Res));
  console.log(JSON.stringify(v2Res));

  for (const fn1 of v1Res.functions) {
    if (instanceIDInLabels(instanceId, fn1.labels || {})) {
      results.push({ resourceType: "cloudfunctions.googleapis.com/CloudFunction", name: fn1.name });
    }
  }
  for (const fn2 of v2Res.functions) {
    if (instanceIDInLabels(instanceId, fn2.labels || {})) {
      results.push({ resourceType: "cloudfunctions.googleapis.com/Function", name: fn2.name });
    }
  }
  return results;
}

// TODO: returns all regions mentioned in cloud functions, gae default region, us-central1
function fanoutRegions(): string[] {
  return ["us-central1"];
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
): Promise<Job[]> {
  const allTopicNamesForExt = allTopics.map((t) => t.name);
  const fanoutRes = await Promise.all(fanoutRegions().map((region) => listJobs(projectId, region)));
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
 * Queues are not labelled, so we have to rely on Mods server's naming conventions.
 */
async function cloudTaskQueuesForExtension(
  projectId: string,
  instanceId: string,
  allFunctionIds: string[],
): Promise<Queue[]> {
  const fanoutRes = await Promise.all(
    fanoutRegions().map((region) => listQueues(projectId, region)),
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
