import * as clc from "colorette";

import {
  Executor,
  hasErrorCode,
  isCloudRunResourceExhausted,
  isServiceAccountPropagationError,
  isTransientError,
  parseErrorCode,
} from "./executor";
import * as ensure from "../ensure";
import { FirebaseError, getErrMsg, getError, getErrStack, getErrStatus } from "../../../error";

import { SourceTokenScraper } from "./sourceTokenScraper";
import { Timer } from "./timer";
import { assertExhaustive } from "../../../functional";
import { RUNTIMES } from "../runtimes/supported";
import { eventarcOrigin, functionsOrigin, functionsV2Origin } from "../../../api";
import { logger } from "../../../logger";
import * as args from "../args";
import * as backend from "../backend";
import * as cloudtasks from "../../../gcp/cloudtasks";
import * as deploymentTool from "../../../deploymentTool";
import * as gcf from "../../../gcp/cloudfunctions";
import * as gcfV2 from "../../../gcp/cloudfunctionsv2";
import * as eventarc from "../../../gcp/eventarc";
import * as experiments from "../../../experiments";
import * as helper from "../functionsDeployHelper";
import * as planner from "./planner";
import * as poller from "../../../operation-poller";
import * as proto from "../../../gcp/proto";
import * as pubsub from "../../../gcp/pubsub";
import * as reporter from "./reporter";
import * as run from "../../../gcp/run";
import * as runV2 from "../../../gcp/runv2";
import * as scheduler from "../../../gcp/cloudscheduler";
import * as utils from "../../../utils";
import * as services from "../services";
import { getDataConnectP4SA } from "../services/dataconnect";
import { AUTH_BLOCKING_EVENTS } from "../../../functions/events/v1";
import { FIRESTORE_EVENTS } from "../../../functions/events/v2";
import * as gce from "../../../gcp/computeEngine";
import { getHumanFriendlyPlatformName } from "../functionsDeployHelper";

// TODO: Tune this for better performance.
const gcfV1PollerOptions: Omit<poller.OperationPollerOptions, "operationResourceName"> = {
  apiOrigin: functionsOrigin(),
  apiVersion: gcf.API_VERSION,
  masterTimeout: 25 * 60 * 1_000, // 25 minutes is the maximum build time for a function
  maxBackoff: 10_000,
};

const gcfV2PollerOptions: Omit<poller.OperationPollerOptions, "operationResourceName"> = {
  apiOrigin: functionsV2Origin(),
  apiVersion: gcfV2.API_VERSION,
  masterTimeout: 25 * 60 * 1_000, // 25 minutes is the maximum build time for a function
  maxBackoff: 10_000,
};

const eventarcPollerOptions: Omit<poller.OperationPollerOptions, "operationResourceName"> = {
  apiOrigin: eventarcOrigin(),
  apiVersion: "v1",
  masterTimeout: 25 * 60 * 1_000, // 25 minutes is the maximum build time for a function
  maxBackoff: 10_000,
};

const CLOUD_RUN_RESOURCE_EXHAUSTED_CODE = 8;

import * as iam from "../../../gcp/iam";
import * as resourcemanager from "../../../gcp/resourceManager";

export interface FabricatorArgs {
  executor: Executor;
  functionExecutor: Executor;
  runFunctionExecutor: Executor;
  appEngineLocation: string;
  sources: Record<string, args.Source>;
  projectNumber: string;
  projectId: string;
}

const rethrowAs =
  <T>(endpoint: backend.Endpoint, op: reporter.OperationType) =>
  (err: unknown): T => {
    logger.error((err as Error).message);
    throw new reporter.DeploymentError(endpoint, op, err);
  };

// A 404 while deleting means the resource is already gone — the desired end
// state — so treat it as success rather than failing the deployment. See #4795.
const rethrowAsUnlessNotFound =
  <T>(endpoint: backend.Endpoint, op: reporter.OperationType) =>
  (err: unknown): T | void => {
    if (parseErrorCode(err) === 404) {
      logger.debug(`Ignoring 404 for ${op} on ${endpoint.id}; resource already deleted.`);
      return;
    }
    return rethrowAs<T>(endpoint, op)(err);
  };

/** Fabricators make a customer's backend match a spec by applying a plan. */
export class Fabricator {
  executor: Executor;
  functionExecutor: Executor;
  runFunctionExecutor: Executor;
  sources: Record<string, args.Source>;
  appEngineLocation: string;
  projectNumber: string;
  projectId: string;

  constructor(args: FabricatorArgs) {
    this.executor = args.executor;
    this.functionExecutor = args.functionExecutor;
    this.runFunctionExecutor = args.runFunctionExecutor;
    this.sources = args.sources;
    this.appEngineLocation = args.appEngineLocation;
    this.projectNumber = args.projectNumber;
    this.projectId = args.projectId;
  }

  async grantNewRoles(plan: planner.CodebasePlan, codebase: string): Promise<void> {
    let createdSA = false;
    if (plan.serviceAccountToCreate) {
      utils.logLabeledBullet(
        "functions",
        `Creating managed service account ${plan.serviceAccountToCreate}...`,
      );
      const saName = plan.serviceAccountToCreate.split("@")[0];
      try {
        await iam.createServiceAccount(
          this.projectId,
          saName,
          `Managed by Firebase CLI for codebase ${codebase}`,
          `Firebase Functions ${codebase}`,
        );
        createdSA = true;
      } catch (e) {
        throw new FirebaseError(
          "Cannot enable declarative security because you do not have permissions necessary to create the service account. Please ask an IAM administrator to perform the next deploy.",
          { original: e as Error },
        );
      }
    }
    if (plan.rolesToAdd?.length) {
      if (!plan.managedServiceAccount) {
        throw new FirebaseError("Failed to grant IAM roles: managed service account is missing.", {
          exit: 1,
        });
      }
      utils.logLabeledBullet("functions", `Granting IAM roles to ${plan.managedServiceAccount}...`);
      try {
        await resourcemanager.addServiceAccountRoles(
          this.projectId,
          plan.managedServiceAccount,
          plan.rolesToAdd,
          true, // skipAccountLookup
        );
      } catch (e) {
        if (createdSA && plan.serviceAccountToCreate) {
          try {
            await iam.deleteServiceAccount(this.projectId, plan.serviceAccountToCreate);
          } catch (cleanupErr) {
            logger.debug(
              "Failed to clean up newly created service account after role grant error",
              cleanupErr,
            );
          }
        }
        throw new FirebaseError(
          "The declarative security roles for this codebase have changed, but you do not have access to see what has changed. Please ask an IAM administrator to perform the next deploy.",
          { original: e as Error },
        );
      }
    } else if (plan.rolesToRemove?.length) {
      // We didn't add roles so we don't actually know if we have permission to remove them.
      // We test and fail early to avoid updating functions but failing to keep roles up to date.
      const iamResult = await iam.testIamPermissions(this.projectId, [
        "resourcemanager.projects.setIamPolicy",
      ]);
      if (!iamResult.passed) {
        throw new FirebaseError(
          "The declarative security roles for this codebase have changed, but you do not have access to see what has changed. Please ask an IAM administrator to perform the next deploy.",
        );
      }
    }
  }

  async removeOldRoles(plan: planner.CodebasePlan, codebase: string): Promise<void> {
    if (plan.serviceAccountToDelete) {
      utils.logLabeledBullet(
        "functions",
        `Deleting managed service account ${plan.serviceAccountToDelete}...`,
      );
      try {
        await iam.deleteServiceAccount(this.projectId, plan.serviceAccountToDelete);
      } catch (e) {
        throw new FirebaseError(
          "Failed to delete managed service account " +
            plan.serviceAccountToDelete +
            ". Please ask an IAM administrator to delete it manually.",
          { original: e as Error },
        );
      }
      return;
    }
    if (!plan.rolesToRemove?.length) {
      return;
    }
    if (!plan.managedServiceAccount) {
      throw new FirebaseError("Failed to revoke IAM roles: managed service account is missing.", {
        exit: 1,
      });
    }
    utils.logLabeledBullet(
      "functions",
      `Revoking unneeded IAM roles from ${plan.managedServiceAccount} for codebase ${codebase}...`,
    );
    try {
      await resourcemanager.removeServiceAccountRoles(
        this.projectId,
        plan.managedServiceAccount,
        plan.rolesToRemove,
      );
    } catch (e) {
      throw new FirebaseError(
        "The declarative security roles for this codebase have changed, but you do not have access to see what has changed. Please ask an IAM administrator to perform the next deploy.",
        { original: e as Error },
      );
    }
  }

  async applyPlan(plan: planner.DeploymentPlan): Promise<reporter.Summary> {
    const timer = new Timer();
    const summary: reporter.Summary = {
      totalTime: 0,
      results: [],
    };

    // We execute role grants/creations sequentially per codebase.
    // Batching them into a single IAM update is possible but complex due to codebase-aligned logging
    // and creation dependencies.
    // Parallelizing them via Promise.all is bad because GCP's Resource Manager API updates project
    // IAM policies using optimistic concurrency control (etags). Concurrent writes would trigger
    // 409 etag conflict errors.
    for (const [codebase, codebasePlan] of Object.entries(plan)) {
      await this.grantNewRoles(codebasePlan, codebase);
    }

    const secretAccessPromises = Object.values(plan).flatMap((codebasePlan) =>
      Object.entries(codebasePlan.secretAccessPlan || {}).map(([secret, serviceAccounts]) =>
        this.executor.run(
          () =>
            ensure.grantSecretAccess({
              projectId: this.projectId,
              secret,
              serviceAccounts,
            }),
          {
            retryPredicates: [isTransientError, isServiceAccountPropagationError],
          },
        ),
      ),
    );
    await Promise.all(secretAccessPromises);

    // Accumulate all regional changesets across all codebases
    const allChangesets: planner.Changeset[] = [];
    for (const codebasePlan of Object.values(plan)) {
      allChangesets.push(...Object.values(codebasePlan.regionalChangesets));
    }

    // Phase 1: Creates and Updates
    const createAndUpdatePromises = allChangesets.map((changes) => {
      const scraperV1 = new SourceTokenScraper();
      const scraperV2 = new SourceTokenScraper();
      return this.applyUpserts(changes, scraperV1, scraperV2);
    });
    const createAndUpdateResultsArray = await Promise.allSettled(createAndUpdatePromises);

    // Process results of Phase 1
    const upsertErrors: Error[] = [];
    summary.results = createAndUpdateResultsArray.reduce<reporter.DeployResult[]>((acc, r) => {
      if (r.status === "fulfilled") {
        return [...acc, ...r.value];
      }
      // Handle rejection
      upsertErrors.push(getError(r.reason));
      logger.debug(
        "Fabricator.applyUpserts returned an unhandled exception.",
        getErrStack(r.reason),
      );
      return acc;
    }, []);

    await this.cleanupUnusedServiceAccounts(plan, summary.results);

    // If applyUpserts rejected outside wrapOperation, fail immediately instead of
    // proceeding to function deletions with an incomplete result set and exiting 0.
    if (upsertErrors.length) {
      const opts =
        upsertErrors.length === 1 ? { original: upsertErrors[0] } : { children: upsertErrors };
      const msg =
        upsertErrors.length === 1
          ? `Fabricator.applyUpserts encountered an unhandled exception: ${upsertErrors[0].message}`
          : "Fabricator.applyUpserts encountered unhandled exceptions";
      throw new FirebaseError(msg, {
        ...opts,
        exit: 2,
      });
    }

    const hasFailures = summary.results.some((r) => r.error);

    if (hasFailures) {
      utils.logLabeledWarning("functions", "Deploys failed. Skipping deletes.");

      summary.results = allChangesets.reduce<reporter.DeployResult[]>((accum, changes) => {
        const currentAborts = changes.endpointsToDelete.map((endpoint) => ({
          endpoint,
          durationMs: 0,
          error: new reporter.AbortedDeploymentError(endpoint),
        }));
        return [...accum, ...currentAborts];
      }, summary.results);

      summary.totalTime = timer.stop();
      return summary;
    }

    // Phase 2: Deletes
    const deleteResultsArray = await Promise.allSettled(
      allChangesets.map((changes) => this.applyDeletes(changes)),
    );

    const deleteErrors: Error[] = [];
    const deleteResults = deleteResultsArray.reduce<reporter.DeployResult[]>((acc, r) => {
      if (r.status === "fulfilled") {
        return [...acc, ...r.value];
      }
      deleteErrors.push(getError(r.reason));
      logger.debug(
        "Fabricator.applyDeletes returned an unhandled exception. This should never happen",
        getErrStack(r.reason),
      );
      return acc;
    }, []);

    summary.results.push(...deleteResults);

    // If applyDeletes rejected outside wrapOperation, fail instead of returning
    // an incomplete summary that allows the deploy to succeed with exit code 0.
    if (deleteErrors.length) {
      const opts =
        deleteErrors.length === 1 ? { original: deleteErrors[0] } : { children: deleteErrors };
      const msg =
        deleteErrors.length === 1
          ? `Fabricator.applyDeletes encountered an unhandled exception: ${deleteErrors[0].message}`
          : "Fabricator.applyDeletes encountered unhandled exceptions";
      throw new FirebaseError(msg, {
        ...opts,
        exit: 2,
      });
    }

    // Similarly to grantNewRoles, we execute role removals sequentially to avoid concurrent
    // IAM policy update conflicts (409 Conflict / etag mismatch) on GCP.
    for (const [codebase, codebasePlan] of Object.entries(plan)) {
      await this.removeOldRoles(codebasePlan, codebase);
    }

    summary.totalTime = timer.stop();
    return summary;
  }

  private async cleanupUnusedServiceAccounts(
    plan: planner.DeploymentPlan,
    results: reporter.DeployResult[],
  ): Promise<void> {
    for (const [codebase, codebasePlan] of Object.entries(plan)) {
      if (!codebasePlan.serviceAccountToCreate) {
        continue;
      }
      const codebaseSuccesses = results.filter((r) => r.endpoint.codebase === codebase && !r.error);
      if (codebaseSuccesses.length > 0) {
        continue;
      }
      utils.logLabeledWarning(
        "functions",
        `Cleaning up managed service account ${codebasePlan.serviceAccountToCreate} due to 100% deployment failure for codebase ${codebase}.`,
      );
      try {
        await iam.deleteServiceAccount(this.projectId, codebasePlan.serviceAccountToCreate);
      } catch (e) {
        logger.debug(
          `Failed to delete managed service account ${codebasePlan.serviceAccountToCreate} during failure cleanup`,
          e,
        );
      }
    }
  }

  async applyUpserts(
    changes: planner.Changeset,
    scraperV1: SourceTokenScraper,
    scraperV2: SourceTokenScraper,
  ): Promise<Array<reporter.DeployResult>> {
    const ops: Array<Promise<reporter.DeployResult>> = [];

    for (const endpoint of changes.endpointsToCreate) {
      ops.push(
        this.wrapOperation("create", endpoint, () => {
          this.logOpStart("creating", endpoint);
          return this.createEndpoint(endpoint, scraperV1, scraperV2);
        }),
      );
    }

    for (const endpoint of changes.endpointsToSkip) {
      utils.logSuccess(this.getLogSuccessMessage("skip", endpoint));
    }

    for (const update of changes.endpointsToUpdate) {
      ops.push(
        this.wrapOperation("update", update.endpoint, () => {
          this.logOpStart("updating", update.endpoint);
          return this.updateEndpoint(update, scraperV1, scraperV2);
        }),
      );
    }

    return Promise.all(ops);
  }

  async applyDeletes(changes: planner.Changeset): Promise<Array<reporter.DeployResult>> {
    const ops: Array<Promise<reporter.DeployResult>> = [];

    for (const endpoint of changes.endpointsToDelete) {
      ops.push(
        this.wrapOperation("delete", endpoint, () => {
          this.logOpStart("deleting", endpoint);
          return this.deleteEndpoint(endpoint);
        }),
      );
    }

    return Promise.all(ops);
  }

  private async wrapOperation(
    op: reporter.OperationType,
    endpoint: backend.Endpoint,
    fn: () => Promise<void>,
  ): Promise<reporter.DeployResult> {
    const timer = new Timer();
    const result: Partial<reporter.DeployResult> = { endpoint };
    try {
      await fn();
      this.logOpSuccess(op, endpoint);
    } catch (err: any) {
      result.error = err as Error;
    }
    result.durationMs = timer.stop();
    return result as reporter.DeployResult;
  }

  async createEndpoint(
    endpoint: backend.Endpoint,
    scraperV1: SourceTokenScraper,
    scraperV2: SourceTokenScraper,
  ): Promise<void> {
    endpoint.labels = { ...endpoint.labels, ...deploymentTool.labels() };
    if (endpoint.platform === "gcfv1") {
      await this.createV1Function(endpoint, scraperV1);
    } else if (endpoint.platform === "gcfv2") {
      await this.createV2Function(endpoint, scraperV2);
    } else if (endpoint.platform === "run") {
      await this.createRunFunction(endpoint);
    } else {
      assertExhaustive(endpoint.platform);
    }

    await this.setTrigger(endpoint);
  }

  async updateEndpoint(
    update: planner.EndpointUpdate,
    scraperV1: SourceTokenScraper,
    scraperV2: SourceTokenScraper,
  ): Promise<void> {
    update.endpoint.labels = { ...update.endpoint.labels, ...deploymentTool.labels() };
    if (update.deleteAndRecreate) {
      await this.deleteEndpoint(update.deleteAndRecreate);
      await this.createEndpoint(update.endpoint, scraperV1, scraperV2);
      return;
    }

    if (update.endpoint.platform === "gcfv1") {
      await this.updateV1Function(update.endpoint, scraperV1);
    } else if (update.endpoint.platform === "gcfv2") {
      await this.updateV2Function(update.endpoint, scraperV2, update.failedCreate);
    } else if (update.endpoint.platform === "run") {
      await this.updateRunFunction(update);
    } else {
      assertExhaustive(update.endpoint.platform);
    }

    await this.setTrigger(update.endpoint);
  }

  async deleteEndpoint(endpoint: backend.Endpoint): Promise<void> {
    await this.deleteTrigger(endpoint);
    if (endpoint.platform === "gcfv1") {
      return this.deleteV1Function(endpoint);
    } else if (endpoint.platform === "gcfv2") {
      return this.deleteV2Function(endpoint);
    } else if (endpoint.platform === "run") {
      return this.deleteRunFunction(endpoint);
    }
    assertExhaustive(endpoint.platform);
  }

  async createV1Function(endpoint: backend.Endpoint, scraper: SourceTokenScraper): Promise<void> {
    const sourceUrl = this.sources[endpoint.codebase!]?.sourceUrl;
    if (!sourceUrl) {
      logger.debug("Precondition failed. Cannot create a GCF function without sourceUrl");
      throw new Error("Precondition failed");
    }
    const apiFunction = gcf.functionFromEndpoint(endpoint, sourceUrl);
    // As a general security practice and way to smooth out the upgrade path
    // for GCF gen 2, we are enforcing that all new GCFv1 deploys will require
    // HTTPS
    if (apiFunction.httpsTrigger) {
      apiFunction.httpsTrigger.securityLevel = "SECURE_ALWAYS";
    }
    const resultFunction = await this.functionExecutor
      .run(
        () =>
          scraper.withToken(async (token) => {
            // Clear any token from a previous attempt so retries do not send a stale token.
            // Explicitly delete instead of setting undefined so proto.fieldMasks() omits it.
            delete apiFunction.sourceToken;
            if (token) {
              apiFunction.sourceToken = token;
            }
            const op: { name: string } = await gcf.createFunction(apiFunction);
            return await poller.pollOperation<gcf.CloudFunction>({
              ...gcfV1PollerOptions,
              pollerName: `create-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
              operationResourceName: op.name,
              onPoll: scraper.poller,
            });
          }),
        { retryPredicates: [isTransientError, isServiceAccountPropagationError] },
      )
      .catch(rethrowAs<gcf.CloudFunction>(endpoint, "create"));

    endpoint.uri = resultFunction?.httpsTrigger?.url;
    if (backend.isHttpsTriggered(endpoint)) {
      const invoker = endpoint.httpsTrigger.invoker || ["public"];
      if (!invoker.includes("private")) {
        await this.executor
          .run(async () => {
            await gcf.setInvokerCreate(endpoint.project, backend.functionName(endpoint), invoker);
          })
          .catch(rethrowAs(endpoint, "set invoker"));
      }
    } else if (backend.isCallableTriggered(endpoint)) {
      // Callable functions should always be public
      await this.executor
        .run(async () => {
          await gcf.setInvokerCreate(endpoint.project, backend.functionName(endpoint), ["public"]);
        })
        .catch(rethrowAs(endpoint, "set invoker"));
    } else if (backend.isTaskQueueTriggered(endpoint)) {
      // Like HTTPS triggers, taskQueueTriggers have an invoker, but unlike HTTPS they don't default
      // public.
      const invoker = endpoint.taskQueueTrigger.invoker;
      if (invoker && !invoker.includes("private")) {
        await this.executor
          .run(async () => {
            await gcf.setInvokerCreate(endpoint.project, backend.functionName(endpoint), invoker);
          })
          .catch(rethrowAs(endpoint, "set invoker"));
      }
    } else if (
      backend.isBlockingTriggered(endpoint) &&
      AUTH_BLOCKING_EVENTS.includes(endpoint.blockingTrigger.eventType as any)
    ) {
      // Auth Blocking functions should always be public
      await this.executor
        .run(async () => {
          await gcf.setInvokerCreate(endpoint.project, backend.functionName(endpoint), ["public"]);
        })
        .catch(rethrowAs(endpoint, "set invoker"));
    }
  }

  async createV2Function(endpoint: backend.Endpoint, scraper: SourceTokenScraper): Promise<void> {
    const storageSource = this.sources[endpoint.codebase!]?.storage;
    if (!storageSource) {
      logger.debug("Precondition failed. Cannot create a GCFv2 function without storage");
      throw new Error("Precondition failed");
    }
    const apiFunction = gcfV2.functionFromEndpoint({ ...endpoint, source: { storageSource } });

    // N.B. As of GCFv2 private preview GCF no longer creates Pub/Sub topics
    // for Pub/Sub event handlers. This may change, at which point this code
    // could be deleted.
    const topic = apiFunction.eventTrigger?.pubsubTopic;
    if (topic) {
      await this.executor
        .run(async () => {
          try {
            await pubsub.createTopic({ name: topic });
          } catch (err: any) {
            // Pub/Sub uses HTTP 409 (CONFLICT) with a status message of
            // ALREADY_EXISTS if the topic already exists.
            if (err.status === 409) {
              return;
            }
            throw new FirebaseError("Unexpected error creating Pub/Sub topic", {
              original: err as Error,
              status: err.status,
            });
          }
        })
        .catch(rethrowAs(endpoint, "create topic"));
    }

    // Like Pub/Sub, GCF requires a channel to exist before allowing the function
    // to be created. Like Pub/Sub we currently only support setting the name
    // of a channel, so we can do this once during createFunction alone. But if
    // Eventarc adds new features that we indulge in (e.g. 2P event providers)
    // things will get much more complicated. We'll have to make sure we keep
    // up to date on updates, and we will also have to worry about channels leftover
    // after deletion possibly incurring bills due to events still being sent.
    const channel = apiFunction.eventTrigger?.channel;
    if (channel) {
      await this.executor
        .run(async () => {
          try {
            // eventarc.createChannel doesn't always return 409 when channel already exists.
            // Ex. when channel exists and has active triggers the API will return 400 (bad
            // request) with message saying something about active triggers. So instead of
            // relying on 409 response we explicitly check for channel existence.
            if ((await eventarc.getChannel(channel)) !== undefined) {
              return;
            }
            const op: { name: string } = await eventarc.createChannel({ name: channel });
            return await poller.pollOperation<eventarc.Channel>({
              ...eventarcPollerOptions,
              pollerName: `create-${channel}-${endpoint.region}-${endpoint.id}`,
              operationResourceName: op.name,
            });
          } catch (err: any) {
            // if error status is 409, the channel already exists and we can deploy safely
            if (err.status === 409) {
              return;
            }
            throw new FirebaseError("Unexpected error creating Eventarc channel", {
              original: err as Error,
              status: err.status,
            });
          }
        })
        .catch(rethrowAs(endpoint, "upsert eventarc channel"));
    }

    let resultFunction: gcfV2.OutputCloudFunction | null = null;
    while (!resultFunction) {
      resultFunction = await this.functionExecutor
        .run(
          () =>
            scraper.withToken(async (token) => {
              if (apiFunction.buildConfig) {
                // Clear any token from a previous attempt so retries do not send a stale token.
                // Explicitly delete instead of setting undefined so proto.fieldMasks() omits it.
                delete apiFunction.buildConfig.sourceToken;
                if (experiments.isEnabled("functionsv2deployoptimizations") && token) {
                  apiFunction.buildConfig.sourceToken = token;
                }
              }
              const op: { name: string } = await gcfV2.createFunction(apiFunction);
              return await poller.pollOperation<gcfV2.OutputCloudFunction>({
                ...gcfV2PollerOptions,
                pollerName: `create-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
                operationResourceName: op.name,
                onPoll: scraper.poller,
              });
            }),
          { retryPredicates: [isTransientError, isServiceAccountPropagationError] },
        )
        .catch(async (err: any) => {
          // If the createFunction call returns RPC error code RESOURCE_EXHAUSTED (8),
          // we have exhausted the underlying Cloud Run API quota. To retry, we need to
          // first delete the GCF function resource, then call createFunction again.
          if (err.code === CLOUD_RUN_RESOURCE_EXHAUSTED_CODE) {
            // we have to delete the broken function before we can re-create it
            await this.deleteV2Function(endpoint);
            return null;
          } else {
            logger.error((err as Error).message);
            throw new reporter.DeploymentError(endpoint, "create", err);
          }
        });
    }

    endpoint.uri = resultFunction.url;
    const serviceName = resultFunction.serviceConfig?.service;
    endpoint.runServiceId = utils.last(serviceName?.split("/"));
    if (!serviceName) {
      logger.debug("Result function unexpectedly didn't have a service name.");
      utils.logLabeledWarning(
        "functions",
        "Updated function is not associated with a service. This deployment is in an unexpected state - please re-deploy your functions.",
      );
      return;
    }
    await this.setV2InvokerCreate(endpoint, serviceName);
  }

  private async setV2InvokerCreate(endpoint: backend.Endpoint, serviceName: string): Promise<void> {
    if (backend.isHttpsTriggered(endpoint)) {
      const invoker = endpoint.httpsTrigger.invoker || ["public"];
      if (!invoker.includes("private")) {
        await this.executor
          .run(() => run.setInvokerCreate(endpoint.project, serviceName, invoker))
          .catch(rethrowAs(endpoint, "set invoker"));
      }
    } else if (backend.isDataConnectGraphqlTriggered(endpoint)) {
      // Like HTTPS triggers, dataConnectGraphqlTriggers have an invoker, but the Firebase SQL Connect P4SA must always be an invoker.
      const invoker = endpoint.dataConnectGraphqlTrigger.invoker ?? [];
      invoker.push(getDataConnectP4SA(this.projectNumber));
      if (!invoker.includes("private")) {
        await this.executor
          .run(() => run.setInvokerCreate(endpoint.project, serviceName, invoker))
          .catch(rethrowAs(endpoint, "set invoker"));
      }
    } else if (backend.isCallableTriggered(endpoint)) {
      // Callable functions should always be public
      await this.executor
        .run(() => run.setInvokerCreate(endpoint.project, serviceName, ["public"]))
        .catch(rethrowAs(endpoint, "set invoker"));
    } else if (backend.isTaskQueueTriggered(endpoint)) {
      // Like HTTPS triggers, taskQueueTriggers have an invoker, but unlike HTTPS they don't default
      // public.
      const invoker = endpoint.taskQueueTrigger.invoker;
      if (invoker && !invoker.includes("private")) {
        await this.executor
          .run(async () => {
            await run.setInvokerCreate(endpoint.project, serviceName, invoker);
          })
          .catch(rethrowAs(endpoint, "set invoker"));
      }
    } else if (
      backend.isBlockingTriggered(endpoint) &&
      AUTH_BLOCKING_EVENTS.includes(endpoint.blockingTrigger.eventType as any)
    ) {
      // Auth Blocking functions should always be public
      await this.executor
        .run(() => run.setInvokerCreate(endpoint.project, serviceName, ["public"]))
        .catch(rethrowAs(endpoint, "set invoker"));
    } else if (backend.isScheduleTriggered(endpoint)) {
      const invoker = endpoint.serviceAccount
        ? [endpoint.serviceAccount]
        : [await gce.getDefaultServiceAccount(this.projectNumber)];
      await this.executor
        .run(() => run.setInvokerCreate(endpoint.project, serviceName, invoker))
        .catch(rethrowAs(endpoint, "set invoker"));
    }
  }

  async updateV1Function(endpoint: backend.Endpoint, scraper: SourceTokenScraper): Promise<void> {
    const sourceUrl = this.sources[endpoint.codebase!]?.sourceUrl;
    if (!sourceUrl) {
      logger.debug("Precondition failed. Cannot update a GCF function without sourceUrl");
      throw new Error("Precondition failed");
    }
    const apiFunction = gcf.functionFromEndpoint(endpoint, sourceUrl);

    const resultFunction = await this.functionExecutor
      .run(
        () =>
          scraper.withToken(async (token) => {
            // Clear any token from a previous attempt so retries do not send a stale token.
            // Explicitly delete instead of setting undefined so proto.fieldMasks() omits it.
            delete apiFunction.sourceToken;
            if (token) {
              apiFunction.sourceToken = token;
            }
            const op: { name: string } = await gcf.updateFunction(apiFunction);
            return await poller.pollOperation<gcf.CloudFunction>({
              ...gcfV1PollerOptions,
              pollerName: `update-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
              operationResourceName: op.name,
              onPoll: scraper.poller,
            });
          }),
        { retryPredicates: [isTransientError, isServiceAccountPropagationError] },
      )
      .catch(rethrowAs<gcf.CloudFunction>(endpoint, "update"));

    endpoint.uri = resultFunction?.httpsTrigger?.url;
    let invoker: string[] | undefined;
    if (backend.isHttpsTriggered(endpoint)) {
      invoker = endpoint.httpsTrigger.invoker === null ? ["public"] : endpoint.httpsTrigger.invoker;
    } else if (backend.isTaskQueueTriggered(endpoint)) {
      invoker = endpoint.taskQueueTrigger.invoker === null ? [] : endpoint.taskQueueTrigger.invoker;
    } else if (
      backend.isBlockingTriggered(endpoint) &&
      AUTH_BLOCKING_EVENTS.includes(endpoint.blockingTrigger.eventType as any)
    ) {
      invoker = ["public"];
    }
    if (invoker) {
      const invokerUpdate = invoker;
      await this.executor
        .run(() =>
          gcf.setInvokerUpdate(endpoint.project, backend.functionName(endpoint), invokerUpdate),
        )
        .catch(rethrowAs(endpoint, "set invoker"));
    }
  }

  async updateV2Function(
    endpoint: backend.Endpoint,
    scraper: SourceTokenScraper,
    failedCreate = false,
  ): Promise<void> {
    const storageSource = this.sources[endpoint.codebase!]?.storage;
    if (!storageSource) {
      logger.debug("Precondition failed. Cannot update a GCFv2 function without storage");
      throw new Error("Precondition failed");
    }
    const apiFunction = gcfV2.functionFromEndpoint({ ...endpoint, source: { storageSource } });

    // N.B. As of GCFv2 private preview the API chokes on any update call that
    // includes the pub/sub topic even if that topic is unchanged.
    // We know that the user hasn't changed the topic between deploys because
    // of checkForInvalidChangeOfTrigger().
    if (apiFunction.eventTrigger?.pubsubTopic) {
      delete apiFunction.eventTrigger.pubsubTopic;
    }

    const resultFunction = await this.functionExecutor
      .run(
        () =>
          scraper.withToken(async (token) => {
            if (apiFunction.buildConfig) {
              // Clear any token from a previous attempt so retries do not send a stale token.
              // Explicitly delete instead of setting undefined so proto.fieldMasks() omits it.
              delete apiFunction.buildConfig.sourceToken;
              if (experiments.isEnabled("functionsv2deployoptimizations") && token) {
                apiFunction.buildConfig.sourceToken = token;
              }
            }
            const op: { name: string } = await gcfV2.updateFunction(apiFunction);
            return await poller.pollOperation<gcfV2.OutputCloudFunction>({
              ...gcfV2PollerOptions,
              pollerName: `update-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
              operationResourceName: op.name,
              onPoll: scraper.poller,
            });
          }),
        {
          retryPredicates: [
            isTransientError,
            isCloudRunResourceExhausted,
            isServiceAccountPropagationError,
          ],
        },
      )
      .catch((err: any) => {
        logger.error((err as Error).message);
        throw new reporter.DeploymentError(endpoint, "update", err);
      });

    endpoint.uri = resultFunction.serviceConfig?.uri;
    const serviceName = resultFunction.serviceConfig?.service;
    endpoint.runServiceId = utils.last(serviceName?.split("/"));
    if (!serviceName) {
      logger.debug("Result function unexpectedly didn't have a service name.");
      utils.logLabeledWarning(
        "functions",
        "Updated function is not associated with a service. This deployment is in an unexpected state - please re-deploy your functions.",
      );
      return;
    }
    // A failed create never reached setV2InvokerCreate, so finish it the way a create would.
    if (failedCreate) {
      await this.setV2InvokerCreate(endpoint, serviceName);
      return;
    }
    let invoker: string[] | undefined;
    if (backend.isHttpsTriggered(endpoint)) {
      invoker = endpoint.httpsTrigger.invoker === null ? ["public"] : endpoint.httpsTrigger.invoker;
    } else if (backend.isDataConnectGraphqlTriggered(endpoint)) {
      invoker =
        endpoint.dataConnectGraphqlTrigger.invoker === null
          ? []
          : endpoint.dataConnectGraphqlTrigger.invoker;
      if (invoker) {
        invoker.push(getDataConnectP4SA(this.projectNumber));
      }
    } else if (backend.isTaskQueueTriggered(endpoint)) {
      invoker = endpoint.taskQueueTrigger.invoker === null ? [] : endpoint.taskQueueTrigger.invoker;
    } else if (
      backend.isBlockingTriggered(endpoint) &&
      AUTH_BLOCKING_EVENTS.includes(endpoint.blockingTrigger.eventType as any)
    ) {
      invoker = ["public"];
    } else if (backend.isScheduleTriggered(endpoint)) {
      invoker = endpoint.serviceAccount
        ? [endpoint.serviceAccount]
        : [await gce.getDefaultServiceAccount(this.projectNumber)];
    }

    if (invoker) {
      const invokerUpdate = invoker;
      await this.executor
        .run(() => run.setInvokerUpdate(endpoint.project, serviceName, invokerUpdate))
        .catch(rethrowAs(endpoint, "set invoker"));
    }
  }

  async deleteV1Function(endpoint: backend.Endpoint): Promise<void> {
    const fnName = backend.functionName(endpoint);
    await this.functionExecutor
      .run(async () => {
        const op: { name: string } = await gcf.deleteFunction(fnName);
        const pollerOptions = {
          ...gcfV1PollerOptions,
          pollerName: `delete-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
          operationResourceName: op.name,
        };
        await poller.pollOperation<void>(pollerOptions);
      })
      .catch(rethrowAs(endpoint, "delete"));
  }

  async deleteV2Function(endpoint: backend.Endpoint): Promise<void> {
    const fnName = backend.functionName(endpoint);
    await this.functionExecutor
      .run(
        async () => {
          const op: { name: string } = await gcfV2.deleteFunction(fnName);
          const pollerOptions = {
            ...gcfV2PollerOptions,
            pollerName: `delete-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
            operationResourceName: op.name,
          };
          await poller.pollOperation<void>(pollerOptions);
        },
        {
          retryPredicates: [
            isTransientError,
            isCloudRunResourceExhausted,
            isServiceAccountPropagationError,
          ],
        },
      )
      .catch(rethrowAs(endpoint, "delete"));
  }

  // We use createRunFunction and updateRunFunction specifically to deploy Dart functions
  // directly over to Cloud Run! This avoids cluttering normal Gen 2 Node function hooks.
  async createRunFunction(endpoint: backend.Endpoint): Promise<void> {
    const storageSource = this.sources[endpoint.codebase!]?.storage;
    if (!storageSource) {
      logger.debug("Precondition failed. Cannot create a Cloud Run function without storage");
      throw new Error("Precondition failed");
    }
    const service = runV2.serviceFromEndpoint(endpoint, "scratch");
    const container = service.template.containers![0];

    const cloudStorageSource: runV2.StorageSource = {
      bucket: storageSource.bucket,
      object: storageSource.object,
    };
    proto.copyIfPresent(cloudStorageSource, storageSource, "generation");
    container.sourceCode = { cloudStorageSource };

    const serviceId = runV2.functionNameToServiceName(endpoint.id);
    await this.runFunctionExecutor
      .run(
        async () => {
          const op = await runV2.createService(
            endpoint.project,
            endpoint.region,
            serviceId,
            service,
          );
          endpoint.uri = op.uri;
          endpoint.runServiceId = serviceId;
        },
        { retryPredicates: [isTransientError, isServiceAccountPropagationError] },
      )
      .catch(rethrowAs(endpoint, "create"));

    const serviceName = `projects/${endpoint.project}/locations/${endpoint.region}/services/${endpoint.runServiceId}`;
    if (backend.isHttpsTriggered(endpoint)) {
      const invoker = endpoint.httpsTrigger.invoker || ["public"];
      if (!invoker.includes("private")) {
        await this.executor
          .run(() => run.setInvokerCreate(endpoint.project, serviceName, invoker))
          .catch(rethrowAs(endpoint, "set invoker"));
      }
    } else if (backend.isCallableTriggered(endpoint)) {
      // Callable functions should always be public
      await this.executor
        .run(() => run.setInvokerCreate(endpoint.project, serviceName, ["public"]))
        .catch(rethrowAs(endpoint, "set invoker"));
    } else if (backend.isScheduleTriggered(endpoint)) {
      const invoker = [await this.scheduleInvoker(endpoint)];
      await this.executor
        .run(() => run.setInvokerCreate(endpoint.project, serviceName, invoker))
        .catch(rethrowAs(endpoint, "set invoker"));
    } else if (
      backend.isBlockingTriggered(endpoint) &&
      (AUTH_BLOCKING_EVENTS as readonly string[]).includes(endpoint.blockingTrigger.eventType)
    ) {
      await this.executor
        .run(() => run.setInvokerCreate(endpoint.project, serviceName, ["public"]))
        .catch(rethrowAs(endpoint, "set invoker"));
    }
  }

  async updateRunFunction(update: planner.EndpointUpdate): Promise<void> {
    const endpoint = update.endpoint;
    const storageSource = this.sources[endpoint.codebase!]?.storage;
    if (!storageSource) {
      logger.debug("Precondition failed. Cannot update a Cloud Run function without storage");
      throw new Error("Precondition failed");
    }

    const service = runV2.serviceFromEndpoint(endpoint, "scratch");
    const container = service.template.containers![0];

    const cloudStorageSource: runV2.StorageSource = {
      bucket: storageSource.bucket,
      object: storageSource.object,
    };
    proto.copyIfPresent(cloudStorageSource, storageSource, "generation");
    container.sourceCode = { cloudStorageSource };

    await this.runFunctionExecutor
      .run(async () => {
        const op = await runV2.updateService(service);
        endpoint.uri = op.uri;
        endpoint.runServiceId =
          endpoint.runServiceId ?? runV2.functionNameToServiceName(endpoint.id);
      })
      .catch(rethrowAs(endpoint, "update"));

    const serviceName = `projects/${endpoint.project}/locations/${endpoint.region}/services/${endpoint.runServiceId}`;
    // We check for null vs undefined to respect settings people make on the Google Console.
    // If it's omitted (undefined), we don't touch policies. If it is explicitly null, we make it public.
    let invoker: string[] | undefined;
    if (backend.isHttpsTriggered(endpoint)) {
      invoker = endpoint.httpsTrigger.invoker === null ? ["public"] : endpoint.httpsTrigger.invoker;
    } else if (backend.isScheduleTriggered(endpoint)) {
      invoker = [await this.scheduleInvoker(endpoint)];
    } else if (
      backend.isBlockingTriggered(endpoint) &&
      (AUTH_BLOCKING_EVENTS as readonly string[]).includes(endpoint.blockingTrigger.eventType)
    ) {
      invoker = ["public"];
    }

    if (invoker) {
      const invokerUpdate = invoker;
      await this.executor
        .run(() => run.setInvokerUpdate(endpoint.project, serviceName, invokerUpdate))
        .catch(rethrowAs(endpoint, "set invoker"));
    }
  }

  // The service account Cloud Scheduler signs its OIDC token with, which must hold run.invoker.
  async scheduleInvoker(endpoint: backend.Endpoint): Promise<string> {
    return proto.formatServiceAccount(
      endpoint.serviceAccount ?? (await gce.getDefaultServiceAccount(this.projectNumber)),
      endpoint.project,
      true,
    );
  }

  async deleteRunFunction(endpoint: backend.Endpoint): Promise<void> {
    await this.runFunctionExecutor
      .run(async () => {
        try {
          await runV2.deleteService(
            endpoint.project,
            endpoint.region,
            endpoint.runServiceId ?? runV2.functionNameToServiceName(endpoint.id),
          );
        } catch (err: any) {
          if (err.status === 404) {
            return;
          }
          throw err;
        }
      })
      .catch(rethrowAs(endpoint, "delete"));
  }

  async setRunTraits(serviceName: string, endpoint: backend.Endpoint): Promise<void> {
    await this.functionExecutor
      .run(async () => {
        const service = await run.getService(serviceName);
        let changed = false;
        if (service.spec.template.spec.containerConcurrency !== endpoint.concurrency) {
          service.spec.template.spec.containerConcurrency = endpoint.concurrency;
          changed = true;
        }

        if (+service.spec.template.spec.containers[0].resources.limits.cpu !== endpoint.cpu) {
          service.spec.template.spec.containers[0].resources.limits.cpu = `${
            endpoint.cpu as number
          }`;
          changed = true;
        }

        if (!changed) {
          logger.debug("Skipping setRunTraits on", serviceName, " because it already matches");
          return;
        }

        // Without this there will be a conflict creating the new spec from the tempalte
        delete service.spec.template.metadata.name;
        await run.updateService(serviceName, service);
      })
      .catch(rethrowAs(endpoint, "set concurrency"));
  }

  // Set/Delete trigger is responsible for wiring up a function with any trigger not owned
  // by the GCF API. This includes schedules, task queues, and blocking function triggers.
  async setTrigger(endpoint: backend.Endpoint): Promise<void> {
    if (backend.isEventTriggered(endpoint) && endpoint.platform === "run") {
      if (!FIRESTORE_EVENTS.some((eventType) => eventType === endpoint.eventTrigger.eventType)) {
        throw new FirebaseError(
          `Event type ${endpoint.eventTrigger.eventType} is not supported for Cloud Run functions yet.`,
        );
      }
      await this.upsertEventarcTrigger(endpoint);
    } else if (backend.isScheduleTriggered(endpoint)) {
      if (endpoint.platform === "gcfv1") {
        await this.upsertScheduleV1(endpoint);
        return;
      } else if (endpoint.platform === "gcfv2" || endpoint.platform === "run") {
        await this.upsertScheduleV2(endpoint);
        return;
      }
      assertExhaustive(endpoint.platform);
    } else if (backend.isTaskQueueTriggered(endpoint)) {
      if (endpoint.platform === "run") {
        throw new FirebaseError(
          "Task Queue triggers for Cloud Run functions are not supported yet.",
        );
      }
      await this.upsertTaskQueue(endpoint);
    } else if (backend.isBlockingTriggered(endpoint)) {
      await this.registerBlockingTrigger(endpoint);
    }
  }

  async deleteTrigger(endpoint: backend.Endpoint): Promise<void> {
    if (backend.isEventTriggered(endpoint) && endpoint.platform === "run") {
      await this.deleteEventarcTrigger(endpoint);
    } else if (backend.isScheduleTriggered(endpoint)) {
      if (endpoint.platform === "gcfv1") {
        await this.deleteScheduleV1(endpoint);
        return;
      } else if (endpoint.platform === "gcfv2" || endpoint.platform === "run") {
        await this.deleteScheduleV2(endpoint);
        return;
      }
      assertExhaustive(endpoint.platform);
    } else if (backend.isTaskQueueTriggered(endpoint)) {
      if (endpoint.platform === "run") {
        throw new FirebaseError(
          "Task Queue triggers for Cloud Run functions are not supported yet.",
        );
      }
      await this.disableTaskQueue(endpoint);
    } else if (backend.isBlockingTriggered(endpoint)) {
      await this.unregisterBlockingTrigger(endpoint);
    }
    // N.B. Like Pub/Sub topics, we don't delete Eventarc channels because we
    // don't know if there are any subscribers or not. If we start supporting 2P
    // channels, we might need to revisit this or else the events will still get
    // published and the customer will still get charged.
  }

  async eventarcTriggerFromEndpoint(
    endpoint: backend.Endpoint & backend.EventTriggered,
  ): Promise<eventarc.Trigger> {
    const serviceId = endpoint.runServiceId ?? runV2.functionNameToServiceName(endpoint.id);
    const eventFilters: eventarc.EventFilter[] = [
      {
        attribute: "type",
        value: endpoint.eventTrigger.eventType,
      },
    ];

    for (const [attribute, value] of Object.entries(endpoint.eventTrigger.eventFilters || {})) {
      if (attribute !== "type") {
        eventFilters.push({ attribute, value });
      }
    }
    for (const [attribute, value] of Object.entries(
      endpoint.eventTrigger.eventFilterPathPatterns || {},
    )) {
      eventFilters.push({ attribute, value, operator: "match-path-pattern" });
    }

    const serviceAccount = await this.eventarcServiceAccount(endpoint);

    return {
      name: this.eventarcTriggerName(endpoint),
      eventFilters,
      serviceAccount,
      destination: {
        cloudRun: {
          service: serviceId,
          region: endpoint.region,
        },
      },
      labels: {
        "deployment-tool": "cli-firebase",
        ...(endpoint.runtime ? { runtime: endpoint.runtime } : {}),
      },
      eventDataContentType: "application/protobuf",
      ...(endpoint.eventTrigger.retry ? {} : { retryPolicy: { maxAttempts: 1 } }),
      ...(endpoint.eventTrigger.channel ? { channel: endpoint.eventTrigger.channel } : {}),
    };
  }

  eventarcTriggerName(endpoint: backend.Endpoint & backend.EventTriggered): string {
    const triggerRegion = endpoint.eventTrigger.region || endpoint.region;
    const triggerId = backend.eventarcTriggerIdForFunction(endpoint);
    return `projects/${endpoint.project}/locations/${triggerRegion}/triggers/${triggerId}`;
  }

  async eventarcServiceAccount(
    endpoint: backend.Endpoint & backend.EventTriggered,
  ): Promise<string> {
    const serviceAccount =
      endpoint.eventTrigger.serviceAccount ||
      endpoint.serviceAccount ||
      (await gce.getDefaultServiceAccount(this.projectNumber));
    return proto.formatServiceAccount(serviceAccount, endpoint.project, true);
  }

  async setEventarcInvoker(
    endpoint: backend.Endpoint & backend.EventTriggered,
    serviceAccounts: string[],
  ): Promise<void> {
    const serviceId = endpoint.runServiceId ?? runV2.functionNameToServiceName(endpoint.id);
    await this.executor.run(() =>
      run.setInvokerUpdate(
        endpoint.project,
        `projects/${endpoint.project}/locations/${endpoint.region}/services/${serviceId}`,
        serviceAccounts,
      ),
    );
  }

  async upsertEventarcTrigger(endpoint: backend.Endpoint & backend.EventTriggered): Promise<void> {
    const trigger = await this.eventarcTriggerFromEndpoint(endpoint);
    const existing = await this.executor.run(() => eventarc.getTrigger(trigger.name));
    if (!existing) {
      await this.setEventarcInvoker(endpoint, [trigger.serviceAccount]).catch(
        rethrowAs(endpoint, "set invoker"),
      );
      try {
        const op = await this.executor.run(() => eventarc.createTrigger(trigger), {
          retryPredicates: [hasErrorCode(429, 503), isServiceAccountPropagationError],
        });
        await poller.pollOperation<eventarc.Trigger>({
          ...eventarcPollerOptions,
          pollerName: `create-eventarc-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
          operationResourceName: op.name,
        });
      } catch (err) {
        if (getErrStatus(err) === 409) {
          const created = await eventarc.getTrigger(trigger.name);
          if (created && eventarc.triggerMatches(created, trigger)) {
            return;
          }
        }
        throw rethrowAs(endpoint, "upsert eventarc trigger")(err);
      }
      return;
    }

    if (eventarc.triggerMatches(existing, trigger)) {
      logger.debug("Skipping Eventarc trigger update because it already matches", trigger.name);
      await this.setEventarcInvoker(endpoint, [trigger.serviceAccount]).catch(
        rethrowAs(endpoint, "set invoker"),
      );
      return;
    }

    const reconciledTrigger: eventarc.Trigger = {
      ...trigger,
      labels: { ...existing.labels, ...trigger.labels },
    };
    const previousServiceAccount =
      existing.serviceAccount ||
      proto.formatServiceAccount(
        await gce.getDefaultServiceAccount(this.projectNumber),
        endpoint.project,
        true,
      );
    const transitionServiceAccounts = [
      ...new Set([previousServiceAccount, reconciledTrigger.serviceAccount]),
    ];
    await this.setEventarcInvoker(endpoint, transitionServiceAccounts).catch(
      rethrowAs(endpoint, "set invoker"),
    );

    let previousTriggerRestored = false;
    try {
      if (!eventarc.triggerRequiresReplacement(existing, trigger)) {
        await this.executor.run(async () => {
          const op = await eventarc.updateTrigger(reconciledTrigger);
          await poller.pollOperation<eventarc.Trigger>({
            ...eventarcPollerOptions,
            pollerName: `update-eventarc-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
            operationResourceName: op.name,
          });
        });
      } else {
        let replacementStarted = false;
        try {
          await this.executor.run(
            async () => {
              const deleteOp = await eventarc.deleteTrigger(trigger.name);
              replacementStarted = true;
              await poller.pollOperation<void>({
                ...eventarcPollerOptions,
                pollerName: `replace-eventarc-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
                operationResourceName: deleteOp.name,
              });
              const op = await eventarc.createTrigger(reconciledTrigger);
              await poller.pollOperation<eventarc.Trigger>({
                ...eventarcPollerOptions,
                pollerName: `create-eventarc-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
                operationResourceName: op.name,
              });
            },
            { retryPredicates: [] },
          );
        } catch (err) {
          if (replacementStarted) {
            try {
              const failedReplacement = await eventarc.getTrigger(trigger.name);
              if (failedReplacement) {
                const cleanupOp = await eventarc.deleteTrigger(trigger.name);
                await poller.pollOperation<void>({
                  ...eventarcPollerOptions,
                  pollerName: `cleanup-eventarc-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
                  operationResourceName: cleanupOp.name,
                });
              }
              const rollbackOp = await eventarc.createTrigger(eventarc.triggerForCreate(existing));
              await poller.pollOperation<eventarc.Trigger>({
                ...eventarcPollerOptions,
                pollerName: `rollback-eventarc-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
                operationResourceName: rollbackOp.name,
              });
              previousTriggerRestored = true;
            } catch (rollbackError) {
              const rollbackMessage =
                rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
              throw new FirebaseError(
                `Failed to replace Eventarc trigger ${trigger.name} and failed to restore the previous trigger: ${rollbackMessage}`,
                { original: err as Error },
              );
            }
          }
          throw err;
        }
      }
      await this.setEventarcInvoker(endpoint, [reconciledTrigger.serviceAccount]);
    } catch (err) {
      try {
        await this.setEventarcInvoker(
          endpoint,
          previousTriggerRestored ? [previousServiceAccount] : transitionServiceAccounts,
        );
      } catch (invokerRollbackError) {
        const rollbackMessage =
          invokerRollbackError instanceof Error
            ? invokerRollbackError.message
            : String(invokerRollbackError);
        throw new FirebaseError(
          `Failed to update Eventarc trigger ${trigger.name} and failed to restore its Cloud Run invoker: ${rollbackMessage}`,
          { original: err as Error },
        );
      }
      throw rethrowAs(endpoint, "upsert eventarc trigger")(err);
    }
  }

  async deleteEventarcTrigger(endpoint: backend.Endpoint & backend.EventTriggered): Promise<void> {
    const triggerName = this.eventarcTriggerName(endpoint);
    await this.executor
      .run(async () => {
        const op = await eventarc.deleteTrigger(triggerName);
        await poller.pollOperation<void>({
          ...eventarcPollerOptions,
          pollerName: `delete-eventarc-${endpoint.codebase}-${endpoint.region}-${endpoint.id}`,
          operationResourceName: op.name,
        });
      })
      .catch(rethrowAsUnlessNotFound(endpoint, "delete eventarc trigger"));
  }

  async upsertScheduleV1(endpoint: backend.Endpoint & backend.ScheduleTriggered): Promise<void> {
    // The Pub/Sub topic is already created
    const job = await scheduler.jobFromEndpoint(
      endpoint,
      this.appEngineLocation,
      this.projectNumber,
    );
    await this.executor
      .run(() => scheduler.createOrReplaceJob(job))
      .catch(rethrowAs(endpoint, "upsert schedule"));
  }

  async upsertScheduleV2(endpoint: backend.Endpoint & backend.ScheduleTriggered): Promise<void> {
    const job = await scheduler.jobFromEndpoint(endpoint, endpoint.region, this.projectNumber);
    await this.executor
      .run(() => scheduler.createOrReplaceJob(job))
      .catch(rethrowAs(endpoint, "upsert schedule"));
  }

  async upsertTaskQueue(endpoint: backend.Endpoint & backend.TaskQueueTriggered): Promise<void> {
    const queue = cloudtasks.queueFromEndpoint(endpoint);
    await this.executor
      .run(() => cloudtasks.upsertQueue(queue))
      .catch(rethrowAs(endpoint, "upsert task queue"));

    // Note: should we split setTrigger into createTrigger and updateTrigger so we can avoid a
    // getIamPolicy on create?
    if (endpoint.taskQueueTrigger.invoker) {
      await this.executor
        .run(() => cloudtasks.setEnqueuer(queue.name, endpoint.taskQueueTrigger.invoker!))
        .catch(rethrowAs(endpoint, "set invoker"));
    }
  }

  async registerBlockingTrigger(
    endpoint: backend.Endpoint & backend.BlockingTriggered,
  ): Promise<void> {
    await this.executor
      .run(() => services.serviceForEndpoint(endpoint).registerTrigger(endpoint))
      .catch(rethrowAs(endpoint, "register blocking trigger"));
  }

  async deleteScheduleV1(endpoint: backend.Endpoint & backend.ScheduleTriggered): Promise<void> {
    const jobName = scheduler.jobNameForEndpoint(endpoint, this.appEngineLocation);
    await this.executor
      .run(() => scheduler.deleteJob(jobName))
      .catch(rethrowAsUnlessNotFound(endpoint, "delete schedule"));

    const topicName = scheduler.topicNameForEndpoint(endpoint);
    await this.executor
      .run(() => pubsub.deleteTopic(topicName))
      .catch(rethrowAsUnlessNotFound(endpoint, "delete topic"));
  }

  async deleteScheduleV2(endpoint: backend.Endpoint & backend.ScheduleTriggered): Promise<void> {
    const jobName = scheduler.jobNameForEndpoint(endpoint, endpoint.region);
    await this.executor
      .run(() => scheduler.deleteJob(jobName))
      .catch(async (err: unknown) => {
        // Cloud Scheduler answers 400, not 404, for a region it doesn't support. No job can
        // exist there, so the function itself must still be deletable.
        if (
          parseErrorCode(err) === 400 &&
          !(await this.schedulerSupportsRegion(endpoint.project, endpoint.region))
        ) {
          logger.debug(
            `Cloud Scheduler does not support ${endpoint.region}; no schedule to delete for ${endpoint.id}.`,
          );
          return;
        }
        return rethrowAsUnlessNotFound(endpoint, "delete schedule")(err);
      });
  }

  /**
   * Whether Cloud Scheduler supports `region`. True if the lookup fails or lists no regions,
   * so callers keep their original error.
   */
  private async schedulerSupportsRegion(projectId: string, region: string): Promise<boolean> {
    try {
      const regions = await scheduler.listLocations(projectId);
      return regions.length === 0 || regions.includes(region);
    } catch (err: unknown) {
      logger.debug(`Failed to list Cloud Scheduler locations: ${getErrMsg(err)}`);
      return true;
    }
  }

  async disableTaskQueue(endpoint: backend.Endpoint & backend.TaskQueueTriggered): Promise<void> {
    // The queue name is derived from the function id, so a function whose id is not a legal
    // queue ID cannot have a queue to disable. Older CLI versions let such functions deploy,
    // and Cloud Tasks rejects the name outright, which would otherwise block their deletion.
    if (!cloudtasks.isValidQueueId(endpoint.id)) {
      logger.debug(
        `Skipping disable of task queue for ${endpoint.id}: not a legal Cloud Tasks queue ID, ` +
          `so no queue can exist.`,
      );
      return;
    }
    await this.executor
      .run(() => cloudtasks.disableQueue(cloudtasks.queueNameForEndpoint(endpoint)))
      .catch(rethrowAs(endpoint, "disable task queue"));
  }

  async unregisterBlockingTrigger(
    endpoint: backend.Endpoint & backend.BlockingTriggered,
  ): Promise<void> {
    await this.executor
      .run(() => services.serviceForEndpoint(endpoint).unregisterTrigger(endpoint))
      .catch(rethrowAs(endpoint, "unregister blocking trigger"));
  }

  logOpStart(op: string, endpoint: backend.Endpoint): void {
    const runtime = endpoint.runtime
      ? RUNTIMES[endpoint.runtime]?.friendly ?? endpoint.runtime
      : "unknown";
    const platform = getHumanFriendlyPlatformName(endpoint.platform);
    const label = helper.getFunctionLabel(endpoint);
    utils.logLabeledBullet(
      "functions",
      `${op} ${runtime} (${platform}) function ${clc.bold(label)}...`,
    );
  }

  logOpSuccess(op: string, endpoint: backend.Endpoint): void {
    utils.logSuccess(this.getLogSuccessMessage(op, endpoint));
  }

  /**
   * Returns the log messaging for a successful operation.
   */
  getLogSuccessMessage(op: string, endpoint: backend.Endpoint) {
    const label = helper.getFunctionLabel(endpoint);
    switch (op) {
      case "skip":
        return `${clc.bold(clc.magenta(`functions[${label}]`))} Skipped (No changes detected)`;
      default:
        return `${clc.bold(clc.green(`functions[${label}]`))} Successful ${op} operation.`;
    }
  }

  /**
   * Returns the log messaging for no-op functions that were skipped.
   */
  getSkippedDeployingNopOpMessage(endpoints: backend.Endpoint[]) {
    const functionNames = endpoints.map((endpoint) => endpoint.id).join(",");
    return `${clc.bold(clc.magenta(`functions:`))} You can re-deploy skipped functions with:
              ${clc.bold(`firebase deploy --only functions:${functionNames}`)} or ${clc.bold(
                `FUNCTIONS_DEPLOY_UNCHANGED=true firebase deploy`,
              )}`;
  }
}
