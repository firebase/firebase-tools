import * as clc from "colorette";

import * as args from "./args";
import * as backend from "./backend";
import * as build from "./build";
import * as experiments from "../../experiments";
import * as ensureApiEnabled from "../../ensureApiEnabled";
import * as functionsConfig from "../../functionsConfig";
import * as functionsEnv from "../../functions/env";
import * as params from "./params";
import * as runtimes from "./runtimes";
import * as supported from "./runtimes/supported";
import * as validate from "./validate";
import * as ensure from "./ensure";
import { serviceForEndpoint, FALLBACK_DEPLOYMENT_REGION } from "./services";
import {
  functionsOrigin,
  artifactRegistryDomain,
  runtimeconfigOrigin,
  cloudRunApiOrigin,
  eventarcOrigin,
  pubsubOrigin,
  storageOrigin,
  secretManagerOrigin,
} from "../../api";
import { Options } from "../../options";
import {
  EndpointFilter,
  endpointMatchesAnyFilter,
  getEndpointFilters,
  groupEndpointsByCodebase,
  isCodebasePartiallyFiltered,
  targetCodebases,
} from "./functionsDeployHelper";
import { logLabeledBullet, logLabeledWarning } from "../../utils";
import { isDartEndpoint, classifyNonProductionEndpoints } from "./runtimes/dart/triggerSupport";
import { DART_BUNDLE_EXECUTABLE_PATH } from "./runtimes/dart";
import { getFunctionsConfig, prepareFunctionsUpload } from "./prepareFunctionsUpload";
import { promptForFailurePolicies, promptForMinInstances } from "./prompts";
import { needProjectId, needProjectNumber } from "../../projectUtils";
import { logger } from "../../logger";
import { ensureTriggerRegions } from "./triggerRegionHelper";
import { ensureServiceAgentRoles, ensureGenkitMonitoringRoles } from "./checkIam";
import { FirebaseError, getErrMsg, getErrStack, getError } from "../../error";

import {
  configForCodebase,
  normalizeAndValidate,
  ValidatedConfig,
  shouldUseRuntimeConfig,
  isKitConfig,
  addKitPrefix,
  resolveConfigDir,
  ValidatedSingle,
} from "../../functions/projectConfig";
import { AUTH_BLOCKING_EVENTS } from "../../functions/events/v1";
import { generateServiceIdentity } from "../../gcp/serviceusage";
import { applyBackendHashToBackends } from "./cache/applyHash";
import { allEndpoints, Backend } from "./backend";
import { assertExhaustive, partition, mapObject } from "../../functional";
import { prepareDynamicExtensions } from "../extensions/prepare";
import { Context as ExtContext, Payload as ExtPayload } from "../extensions/args";
import { DeployOptions } from "..";
import * as prompt from "../../prompt";
import * as iam from "../../gcp/iam";
import * as scheduler from "../../gcp/cloudscheduler";
import * as resourcemanager from "../../gcp/resourceManager";

export const EVENTARC_SOURCE_ENV = "EVENTARC_CLOUD_EVENT_SOURCE";
export const DECLARATIVE_SECURITY_ETAG_LABEL = "firebase-declarative-security-etag";
export const CLOUD_TASKS_ENQUEUER_ROLE = "roles/cloudtasks.enqueuer";

/**
 * Returns true if a declarative-security codebase needs `roles/iam.serviceAccountUser` on its
 * own managed service account so functions can enqueue Cloud Tasks using an OIDC token.
 */
export function needsSelfActAs(want: backend.Backend): boolean {
  return (
    backend.someEndpoint(want, backend.isTaskQueueTriggered) ||
    Boolean(want.requiredRoles?.includes(CLOUD_TASKS_ENQUEUER_ROLE))
  );
}

/**
 * Discovers and coordinates declarative security details for a codebase.
 * Mutates `want` Backend to populate managed service account and etag labels.
 *
 * Returns security metadata based on deployment state:
 * - **Enrolling / Active**: Returns `{ haveRoles, haveRolesEtag, existingManagedSA, managedSA, newEtag, hasSelfActAs }`.
 * - **Unenrolling (Opting Out)**: Returns `{ existingManagedSA, haveRolesEtag }` so planner can schedule role revocation.
 * - **Deleting All Functions**: Returns `{ existingManagedSA, ...(haveRolesEtag ? { haveRolesEtag } : {}) }` so planner can delete the SA.
 * - **Inactive**: Returns `{}` when declarative security is not used in `want` or `have`.
 */
export async function discoverSecurityDetails(
  codebase: string,
  want: backend.Backend,
  have: backend.Backend,
  projectId: string,
  filters?: EndpointFilter[],
): Promise<{
  haveRoles?: string[];
  haveRolesEtag?: string;
  existingManagedSA?: string;
  managedSA?: string;
  newEtag?: string;
  hasSelfActAs?: boolean;
}> {
  const requiredRoles = want.requiredRoles;
  // Note: On partial first rollouts (where at least one function successfully deployed),
  // haveBackend contains all active endpoints in GCP from list calls. firstHave.serviceAccount
  // will identify existingManagedSA on subsequent deploys. On 100% deployment failures,
  // fabricator cleans up the unreferenced service account so no orphaned SA remains.
  const existingManagedSA =
    backend.findEndpoint(
      have,
      (e) => typeof e.serviceAccount === "string" && e.serviceAccount.startsWith("firebase-fn-"),
    )?.serviceAccount ?? undefined;
  const haveRolesEtag = backend.findEndpoint(
    have,
    (e) => !!e.labels?.[DECLARATIVE_SECURITY_ETAG_LABEL],
  )?.labels?.[DECLARATIVE_SECURITY_ETAG_LABEL];

  const isPartiallyFiltered = isCodebasePartiallyFiltered(codebase, filters);
  const isEnrolling = !!requiredRoles && !existingManagedSA;
  const isUnenrolling = !requiredRoles && !!existingManagedSA && !!haveRolesEtag;

  if (isPartiallyFiltered && (isEnrolling || isUnenrolling)) {
    throw new FirebaseError(
      "To ensure a whole codebase is migrated cleanly, you may not deploy only part of a " +
        "codebase when opting into or out of declarative security (starting or no longer using `requireRoles`)",
    );
  }

  if (!backend.someEndpoint(want, () => true)) {
    if (existingManagedSA) {
      return {
        existingManagedSA,
        ...(haveRolesEtag ? { haveRolesEtag } : {}),
      };
    }
    return {};
  }

  if (!requiredRoles && (!existingManagedSA || !haveRolesEtag)) {
    return {};
  }

  if (
    requiredRoles &&
    backend.someEndpoint(
      want,
      (e) => typeof e.serviceAccount === "string" && !e.serviceAccount.startsWith("firebase-fn-"),
    )
  ) {
    throw new FirebaseError(
      `Cannot use explicit custom service accounts on functions while using declarative security in codebase ${codebase}.`,
    );
  }

  if (!requiredRoles && existingManagedSA && haveRolesEtag) {
    for (const endpoint of backend.allEndpoints(want)) {
      if (!endpoint.serviceAccount || endpoint.serviceAccount === existingManagedSA) {
        endpoint.serviceAccount = null;
      }
      if (endpoint.labels) {
        delete endpoint.labels["firebase-declarative-security-etag"];
      }
    }
    return {
      haveRolesEtag,
      existingManagedSA,
    };
  }

  await ensure.checkDeclarativeSecurityApisEnabled(projectId, codebase);

  let managedSA = existingManagedSA;
  if (!managedSA) {
    const saToCreate = await iam.generateManagedServiceAccountName(projectId, "firebase-fn");
    managedSA = `${saToCreate}@${projectId}.iam.gserviceaccount.com`;
  }

  const newEtag = iam.computeRolesEtag(requiredRoles!);

  for (const endpoint of backend.allEndpoints(want)) {
    endpoint.serviceAccount = managedSA;
    endpoint.labels = endpoint.labels || {};
    endpoint.labels[DECLARATIVE_SECURITY_ETAG_LABEL] = newEtag;
  }

  const wantNeedsSelfActAs = needsSelfActAs(want);
  const haveHadTaskQueue = backend.someEndpoint(have, backend.isTaskQueueTriggered);

  if (haveRolesEtag && haveRolesEtag === newEtag) {
    let hasSelfActAs = wantNeedsSelfActAs;
    if (wantNeedsSelfActAs || haveHadTaskQueue) {
      try {
        hasSelfActAs = await iam.hasServiceAccountRole({
          projectId,
          targetServiceAccount: managedSA,
          member: `serviceAccount:${managedSA}`,
          role: iam.SERVICE_ACCOUNT_USER_ROLE,
        });
      } catch (err: unknown) {
        if (haveHadTaskQueue !== backend.someEndpoint(want, backend.isTaskQueueTriggered)) {
          throw new FirebaseError(
            `The declarative security roles for codebase ${codebase} have changed, but you do not have access to see what has changed. Please ask an IAM administrator to perform the next deploy.`,
            { original: getError(err) },
          );
        }
        logger.debug(
          `Could not inspect self-actAs IAM binding on ${managedSA}; assuming configured:`,
          err,
        );
      }
      if (hasSelfActAs !== wantNeedsSelfActAs) {
        const iamResult = await iam.testIamPermissions(projectId, [
          "iam.serviceAccounts.setIamPolicy",
        ]);
        if (!iamResult.passed) {
          throw new FirebaseError(
            `You do not have access to make the policy changes required in codebase ${codebase} deploy. Please ask an IAM administrator to perform the next deploy.`,
          );
        }
      }
    }
    return {
      haveRoles: requiredRoles,
      haveRolesEtag,
      existingManagedSA,
      managedSA,
      newEtag,
      hasSelfActAs,
    };
  }

  const permissionsToTest = ["resourcemanager.projects.setIamPolicy"];
  if (!existingManagedSA) {
    permissionsToTest.push("iam.serviceAccounts.create");
    if (wantNeedsSelfActAs) {
      permissionsToTest.push("iam.serviceAccounts.setIamPolicy");
    }
  }
  const iamResult = await iam.testIamPermissions(projectId, permissionsToTest);
  if (!iamResult.passed) {
    if (!existingManagedSA) {
      throw new FirebaseError(
        `Cannot enable declarative security because you do not have permissions necessary to create the service account. Please ask an IAM administrator to perform the next deploy.`,
      );
    } else {
      throw new FirebaseError(
        `You do not have access to make the policy changes required in codebase ${codebase} deploy. Please ask an IAM administrator to perform the next deploy.`,
      );
    }
  }

  let haveRoles: string[] = [];
  let hasSelfActAs = false;
  if (existingManagedSA) {
    try {
      haveRoles = await resourcemanager.getServiceAccountRoles(projectId, managedSA);
      if (wantNeedsSelfActAs || haveHadTaskQueue || haveRoles.includes(CLOUD_TASKS_ENQUEUER_ROLE)) {
        hasSelfActAs = await iam.hasServiceAccountRole({
          projectId,
          targetServiceAccount: managedSA,
          member: `serviceAccount:${managedSA}`,
          role: iam.SERVICE_ACCOUNT_USER_ROLE,
        });
      }
    } catch (err: unknown) {
      throw new FirebaseError(
        `The declarative security roles for codebase ${codebase} have changed, but you do not have access to see what has changed. Please ask an IAM administrator to perform the next deploy.`,
        { original: getError(err) },
      );
    }
    if (hasSelfActAs !== wantNeedsSelfActAs) {
      const saIamResult = await iam.testIamPermissions(projectId, [
        "iam.serviceAccounts.setIamPolicy",
      ]);
      if (!saIamResult.passed) {
        throw new FirebaseError(
          `You do not have access to make the policy changes required in codebase ${codebase} deploy. Please ask an IAM administrator to perform the next deploy.`,
        );
      }
    }
  }

  return {
    haveRoles,
    haveRolesEtag,
    existingManagedSA,
    managedSA,
    newEtag,
    hasSelfActAs,
  };
}

/**
 * Prepare functions codebases for deploy.
 */
export async function prepare(
  context: args.Context,
  options: DeployOptions,
  payload: args.Payload,
): Promise<void> {
  const projectId = needProjectId(options);
  const projectNumber = await needProjectNumber(options);

  context.config = normalizeAndValidate(options.config.src.functions);
  context.filters = getEndpointFilters(options, context.config); // Parse --only filters for functions.

  const codebases = targetCodebases(context.config, context.filters);
  if (codebases.length === 0) {
    throw new FirebaseError("No function matches given --only filters. Aborting deployment.");
  }
  for (const codebase of codebases) {
    logLabeledBullet("functions", `preparing codebase ${clc.bold(codebase)} for deployment`);
  }

  // ===Phase 0. Check that minimum APIs required for function deploys are enabled.
  const checkAPIsEnabled = await Promise.all([
    ensureApiEnabled.ensure(projectId, functionsOrigin(), "functions"),
    ensureApiEnabled.check(projectId, runtimeconfigOrigin(), "runtimeconfig", /* silent=*/ true),
    ensure.cloudBuildEnabled(projectId),
    ensureApiEnabled.ensure(projectId, artifactRegistryDomain(), "artifactregistry"),
  ]);

  // Get the Firebase Config, and set it on each function in the deployment.
  const firebaseConfig = await functionsConfig.getFirebaseConfig(options);
  context.firebaseConfig = firebaseConfig;

  context.codebaseDeployEvents = {};

  // ===Phase 1. Load codebases from source with optional runtime config.
  let runtimeConfig: Record<string, unknown> = { firebase: firebaseConfig };

  const targetedCodebaseConfigs = context.config.filter((cfg) => {
    if (isKitConfig(cfg)) {
      return cfg.instances && Object.keys(cfg.instances).some((inst) => codebases.includes(inst));
    }
    return cfg.codebase && codebases.includes(cfg.codebase);
  });

  // Load runtime config if API is enabled and at least one targeted codebase uses it
  if (checkAPIsEnabled[1] && targetedCodebaseConfigs.some(shouldUseRuntimeConfig)) {
    runtimeConfig = { ...runtimeConfig, ...(await getFunctionsConfig(projectId)) };
  }

  // Track whether legacy runtime config is present (i.e., any keys other than the default 'firebase').
  // This drives GA4 metric `has_runtime_config` in the functions deploy reporter.
  context.hasRuntimeConfig = Object.keys(runtimeConfig).some((k) => k !== "firebase");

  const wantBuilds = await loadCodebases(
    context.config,
    options,
    firebaseConfig,
    runtimeConfig,
    context.filters,
  );

  const existingBackend = await backend.existingBackend(context);

  // == Phase 1.5 Prepare extensions found in codebases if any
  if (Object.values(wantBuilds).some((b) => b.extensions)) {
    const extContext: ExtContext = {};
    const extPayload: ExtPayload = {};
    await prepareDynamicExtensions(extContext, options, extPayload, wantBuilds);
    context.extensions = extContext;
    payload.extensions = extPayload;
  }

  // == Phase 2. Resolve build to backend.
  const codebaseUsesEnvs: string[] = [];
  const wantBackends: Record<string, backend.Backend> = {};
  for (const [codebase, wantBuild] of Object.entries(wantBuilds)) {
    const config = configForCodebase(context.config, codebase);
    const firebaseEnvs = functionsEnv.loadFirebaseEnvs(
      firebaseConfig,
      projectId,
      isKitConfig(config) ? codebase : undefined,
    );
    checkKitForGen1(config, wantBuild);

    const userEnvOpt: functionsEnv.UserEnvsOpts = {
      functionsSource: options.config.path(config.source),
      projectId: projectId,
      projectAlias: options.projectAlias,
      projectDir: options.config.projectDir,
    };
    const configDir = resolveConfigDir(config, codebase);
    if (configDir) {
      userEnvOpt.configDir = options.config.path(configDir);
    }

    const rawUserEnvs = functionsEnv.loadUserEnvs(userEnvOpt);
    const { userEnvs: userEnvs, secretRefs: secretRefs } = partitionUserEnvs(rawUserEnvs);
    const envs = { ...userEnvs, ...firebaseEnvs };

    const parsedSecretRefs = mapObject<string, build.ParsedSecretRef>(secretRefs, (unparsed) =>
      build.parseSecretRef(unparsed),
    );
    await build.applyEnvSecretBindingsToBuild(wantBuild, parsedSecretRefs);

    const relevantEndpoints = backend
      .allEndpoints(existingBackend)
      .filter((e) => e.codebase === codebase || e.codebase === undefined);

    const {
      backend: wantBackend,
      envs: resolvedEnvs,
      secretRefs: resolvedSecretRefs,
    } = await build.resolveBackend({
      build: wantBuild,
      firebaseConfig,
      userEnvs,
      codebase,
      nonInteractive: options.nonInteractive,
      isEmulator: false,
      resolveRegions: (b, paramValues) =>
        resolveDefaultRegionsForBuild(b, backend.of(...relevantEndpoints), paramValues),
    });

    functionsEnv.writeResolvedParams(resolvedEnvs, userEnvs, userEnvOpt);
    if (
      experiments.isEnabled("secretEnvParams") &&
      experiments.isEnabled("writeDefaultSecretBindings")
    ) {
      functionsEnv.writeResolvedSecretRefs(resolvedSecretRefs, secretRefs, userEnvOpt);
    }

    let hasEnvsFromParams = false;
    wantBackend.environmentVariables = envs;
    for (const envName of Object.keys(resolvedEnvs)) {
      const isList = resolvedEnvs[envName]?.legalList;
      const envValue = resolvedEnvs[envName]?.toSDK();
      if (
        envValue &&
        !resolvedEnvs[envName].internal &&
        (!Object.prototype.hasOwnProperty.call(wantBackend.environmentVariables, envName) || isList)
      ) {
        wantBackend.environmentVariables[envName] = envValue;
        hasEnvsFromParams = true;
      }
    }

    for (const endpoint of backend.allEndpoints(wantBackend)) {
      endpoint.environmentVariables = { ...(wantBackend.environmentVariables || {}) };
      let resource: string;
      if (endpoint.platform === "gcfv1") {
        resource = `projects/${endpoint.project}/locations/${endpoint.region}/functions/${endpoint.id}`;
      } else if (endpoint.platform === "gcfv2" || endpoint.platform === "run") {
        // N.B. If GCF starts allowing v1's allowable characters in IDs they're
        // going to need to have a transform to create a service ID (which has a
        // more restrictive character set). We'll need to reimplement that here.
        // BUG BUG BUG. This has happened and we need to fix it.
        resource = `projects/${endpoint.project}/locations/${endpoint.region}/services/${endpoint.id}`;
      } else {
        assertExhaustive(endpoint.platform);
      }
      endpoint.environmentVariables[EVENTARC_SOURCE_ENV] = resource;
      endpoint.codebase = codebase;
    }
    wantBackends[codebase] = wantBackend;
    if (functionsEnv.hasUserEnvs(userEnvOpt) || hasEnvsFromParams) {
      codebaseUsesEnvs.push(codebase);
    }

    context.codebaseDeployEvents[codebase] = {
      fn_deploy_num_successes: 0,
      fn_deploy_num_failures: 0,
      fn_deploy_num_canceled: 0,
      fn_deploy_num_skipped: 0,
    };

    if (wantBuild.params.length > 0) {
      if (wantBuild.params.every((p) => p.type !== "secret")) {
        context.codebaseDeployEvents[codebase].params = "env_only";
      } else {
        context.codebaseDeployEvents[codebase].params = "with_secrets";
      }
    } else {
      context.codebaseDeployEvents[codebase].params = "none";
    }
    context.codebaseDeployEvents[codebase].runtime = wantBuild.runtime;
  }

  // ===Phase 2.5. Before proceeding further, let's make sure that we don't have conflicting function
  // names, and that nothing is taking over a name that already exists as a newer generation.
  validate.endpointsAreUnique(wantBackends);
  validate.noGenerationDowngrades(wantBackends, existingBackend);

  // ===Phase 3. Prepare source for upload.
  context.sources = {};
  for (const [codebase, wantBackend] of Object.entries(wantBackends)) {
    const cfg = configForCodebase(context.config, codebase);
    const sourceDirName = cfg.source;
    const sourceDir = options.config.path(sourceDirName);
    const source: args.Source = {};
    if (backend.someEndpoint(wantBackend, () => true)) {
      logLabeledBullet(
        "functions",
        `preparing ${clc.bold(sourceDirName)} directory for uploading...`,
      );
    }

    if (backend.someEndpoint(wantBackend, (e) => e.platform === "gcfv2" || e.platform === "run")) {
      const schPathSet = new Set<string>();
      for (const e of backend.allEndpoints(wantBackend)) {
        if (
          backend.isDataConnectGraphqlTriggered(e) &&
          e.dataConnectGraphqlTrigger.schemaFilePath
        ) {
          schPathSet.add(e.dataConnectGraphqlTrigger.schemaFilePath);
        }
      }
      const exportType = backend.someEndpoint(wantBackend, (e) => e.platform === "run")
        ? "tar.gz"
        : "zip";

      const executablePaths = getExecutablePaths(wantBuilds[codebase].runtime);
      const uploadCfg = stripStaleDartBuildIgnore(wantBuilds[codebase].runtime, cfg);

      const packagedSource = await prepareFunctionsUpload(
        options.config.projectDir,
        sourceDir,
        uploadCfg,
        [...schPathSet],
        undefined,
        { exportType, executablePaths },
      );
      source.functionsSourceV2 = packagedSource?.pathToSource;
      source.functionsSourceV2Hash = packagedSource?.hash;
    }
    if (backend.someEndpoint(wantBackend, (e) => e.platform === "gcfv1")) {
      const configForUpload = shouldUseRuntimeConfig(cfg) ? runtimeConfig : undefined;
      const packagedSource = await prepareFunctionsUpload(
        options.config.projectDir,
        sourceDir,
        cfg,
        [],
        configForUpload,
      );
      source.functionsSourceV1 = packagedSource?.pathToSource;
      source.functionsSourceV1Hash = packagedSource?.hash;
    }
    context.sources[codebase] = source;
  }

  // ===Phase 4. Fill in details and validate endpoints. We run the check for ALL endpoints - we think it's useful for
  // validations to fail even for endpoints that aren't being deployed so any errors are caught early.
  payload.functions = {};
  // Resolve default regions for backends we want before grouping endpoints by codebase.
  // This way, endpoints aren't incorrectly grouped together under the REGION_TBD region if the
  // region is unresolved for multiple codebases.

  const haveBackends = groupEndpointsByCodebase(
    wantBackends,
    backend.allEndpoints(existingBackend),
  );
  for (const [codebase, wantBackend] of Object.entries(wantBackends)) {
    const haveBackend = haveBackends[codebase] || backend.empty();
    const security = await discoverSecurityDetails(
      codebase,
      wantBackend,
      haveBackend,
      projectId,
      context.filters,
    );
    payload.functions[codebase] = { wantBackend, haveBackend, ...security };
  }

  for (const [codebase, { wantBackend, haveBackend }] of Object.entries(payload.functions)) {
    inferDetailsFromExisting(wantBackend, haveBackend, codebaseUsesEnvs.includes(codebase));
    await ensureTriggerRegions(wantBackend);
    resolveCpuAndConcurrency(wantBackend);
    resolveDefaultTimeout(wantBackend);
    validate.endpointsAreValid(wantBackend, codebase);
    inferBlockingDetails(wantBackend);
  }

  // ===Phase 5. Enable APIs required by the deploying backends.
  const wantBackend = backend.merge(...Object.values(wantBackends));
  const haveBackend = backend.merge(...Object.values(haveBackends));

  await ensureAllRequiredAPIsEnabled(projectNumber, wantBackend, options);
  await warnIfNewGenkitFunctionIsMissingSecrets(wantBackend, haveBackend, options);
  warnIfDartBackendHasUnsupportedTriggers(wantBackend);

  // ===Phase 6. Ask for user prompts for things might warrant user attentions.
  // We limit the scope endpoints being deployed.
  const matchingBackend = backend.matchingBackend(wantBackend, (endpoint) => {
    return endpointMatchesAnyFilter(endpoint, context.filters);
  });
  await ensureScheduleRegionsSupported(projectId, matchingBackend);
  await promptForFailurePolicies(options, matchingBackend, haveBackend);
  await promptForMinInstances(options, matchingBackend, haveBackend);

  // ===Phase 7. Finalize preparation by "fixing" all extraneous environment issues like IAM policies.
  // We limit the scope endpoints being deployed.
  await backend.checkAvailability(context, matchingBackend);
  await validate.secretsAreValid(projectId, matchingBackend);
  await ensureServiceAgentRoles(
    projectId,
    projectNumber,
    matchingBackend,
    haveBackend,
    options.dryRun,
  );
  await ensureGenkitMonitoringRoles(
    projectId,
    projectNumber,
    matchingBackend,
    haveBackend,
    options.dryRun,
  );
  // Actual granting of secret access permissions has been moved to the fabricator in release because declarative security may mean that the desired service account hasn't been created
  if (options.dryRun) {
    const secretAccessDelta = await ensure.secretsAccessDelta({
      projectId,
      wantBackend: matchingBackend,
      haveBackend,
    });
    await ensure.checkSecretAccess(projectId, secretAccessDelta);
  }
  /**
   * ===Phase 8 Generates the hashes for each of the functions now that secret versions have been resolved.
   * This must be called after `await validate.secretsAreValid`.
   */
  updateEndpointTargetedStatus(wantBackends, context.filters || []);
  validate.checkFiltersIntegrity(wantBackends, context.filters);
  applyBackendHashToBackends(wantBackends, context);
}

/**
 * Resolves default regions for endpoints in a Build before it is converted to a Backend.
 * This allows the VPC connector string to be built with the correct region in build.ts (PR #10471).
 *
 * Parameter values are accepted here to substitute CEL expressions in trigger event filters
 * (e.g., parameterized Firestore database or Storage bucket) prior to querying GCP resource APIs (see #11020).
 * Note that endpoints are not mutated in-place; trigger event filters are resolved ephemerally for service
 * calls, and build.toBackend remains the sole place where expressions are converted to backend strings.
 */
export async function resolveDefaultRegionsForBuild(
  buildObj: build.Build,
  have: backend.Backend,
  paramValues: Record<string, params.ParamValue> = {},
): Promise<void> {
  for (const [id, endpoint] of Object.entries(buildObj.endpoints)) {
    if (!endpoint.region?.length || endpoint.region.includes(build.REGION_TBD)) {
      let resolvedRegion = FALLBACK_DEPLOYMENT_REGION;

      // Match existing endpoints.
      let matching: backend.Endpoint | undefined;
      for (const region of Object.keys(have.endpoints)) {
        if (have.endpoints[region][id]) {
          if (matching) {
            throw new FirebaseError(
              `Cannot resolve default region for function ${id}. It exists in multiple regions. The region must be specified to continue.`,
            );
          }
          matching = have.endpoints[region][id];
        }
      }

      if (matching) {
        resolvedRegion = matching.region;
      } else {
        // Match triggers.
        try {
          resolvedRegion = await resolveRegionForTrigger(endpoint, paramValues);
        } catch (err) {
          logger.debug(
            `Failed to resolve region for endpoint ${id}. Defaulting to ${FALLBACK_DEPLOYMENT_REGION}.`,
            getErrStack(err),
          );
        }
      }

      endpoint.region = [resolvedRegion];
    }
  }
}

/**
 * Resolves the default region for an endpoint's trigger by calling the appropriate service.
 * If the endpoint is event-triggered and paramValues are provided, an ephemeral copy with resolved
 * trigger event filters is passed to the service so that GCP API calls receive concrete values.
 * The endpoint on the Build object is not mutated; build.toBackend remains the sole place where
 * expressions are converted to backend strings.
 */
async function resolveRegionForTrigger(
  endpoint: build.Endpoint,
  paramValues: Record<string, params.ParamValue> = {},
): Promise<string> {
  let targetEndpoint = endpoint;
  if (Object.keys(paramValues).length > 0 && build.isEventTriggered(endpoint)) {
    targetEndpoint = {
      ...endpoint,
      eventTrigger: {
        ...endpoint.eventTrigger,
        ...(endpoint.eventTrigger.eventFilters && {
          eventFilters: mapObject(endpoint.eventTrigger.eventFilters, (v) =>
            params.resolveString(v, paramValues),
          ),
        }),
        ...(endpoint.eventTrigger.eventFilterPathPatterns && {
          eventFilterPathPatterns: mapObject(endpoint.eventTrigger.eventFilterPathPatterns, (v) =>
            params.resolveString(v, paramValues),
          ),
        }),
      },
    };
  }
  const service = serviceForEndpoint(targetEndpoint);
  return await service.getDefaultRegion(targetEndpoint);
}

/**
 * Adds information to the want backend types based on what we can infer from prod.
 * This can help us preserve environment variables set out of band, remember the
 * location of a trigger w/o lookup, etc.
 */
export function inferDetailsFromExisting(
  want: backend.Backend,
  have: backend.Backend,
  usedDotenv: boolean,
): void {
  for (const wantE of backend.allEndpoints(want)) {
    const haveE = have.endpoints[wantE.region]?.[wantE.id];
    if (!haveE) {
      continue;
    }

    // Copy the service id over to the new endpoint.
    wantE.runServiceId = haveE.runServiceId;

    // By default, preserve existing environment variables.
    // Only overwrite environment variables when there are user specified environment variables.
    if (!usedDotenv) {
      wantE.environmentVariables = {
        ...haveE.environmentVariables,
        ...wantE.environmentVariables,
      };
    }

    // If the instance size is set out of bounds or was previously set and is now
    // unset we still need to remember it so that the min instance price estimator
    // is accurate. If, on the other hand, we have a null value for availableMemoryMb
    // we need to keep that null (meaning "use defaults").
    if (typeof wantE.availableMemoryMb === "undefined" && haveE.availableMemoryMb) {
      wantE.availableMemoryMb = haveE.availableMemoryMb;
    }

    if (typeof wantE.cpu === "undefined" && haveE.cpu) {
      wantE.cpu = haveE.cpu;
    }

    if (typeof wantE.timeoutSeconds === "undefined" && haveE.timeoutSeconds) {
      wantE.timeoutSeconds = haveE.timeoutSeconds;
    }

    // N.B. concurrency has different defaults based on CPU. If the customer
    // only specifies CPU and they change that specification to < 1, we should
    // turn off concurrency.
    // We'll handle this in setCpuAndConcurrency

    wantE.securityLevel = haveE.securityLevel ? haveE.securityLevel : "SECURE_ALWAYS";

    maybeCopyTriggerRegion(wantE, haveE);
  }
}

function maybeCopyTriggerRegion(wantE: backend.Endpoint, haveE: backend.Endpoint): void {
  if (!backend.isEventTriggered(wantE) || !backend.isEventTriggered(haveE)) {
    return;
  }
  if (wantE.eventTrigger.region || !haveE.eventTrigger.region) {
    return;
  }

  // Don't copy the region if anything about the trigger resource changed. It's possible
  // they changed the region
  if (
    JSON.stringify(haveE.eventTrigger.eventFilters) !==
    JSON.stringify(wantE.eventTrigger.eventFilters)
  ) {
    return;
  }
  wantE.eventTrigger.region = haveE.eventTrigger.region;
}

/**
 * Determines whether endpoints are targeted by an --only flag.
 */
export function updateEndpointTargetedStatus(
  wantBackends: Record<string, Backend>,
  endpointFilters: EndpointFilter[],
): void {
  for (const wantBackend of Object.values(wantBackends)) {
    for (const endpoint of allEndpoints(wantBackend)) {
      endpoint.targetedByOnly = endpointMatchesAnyFilter(endpoint, endpointFilters);
    }
  }
}

/** Figures out the blocking endpoint options by taking the OR of every trigger option and reassigning that value back to the endpoint. */
export function inferBlockingDetails(want: backend.Backend): void {
  const authBlockingEndpoints = backend
    .allEndpoints(want)
    .filter(
      (ep) =>
        backend.isBlockingTriggered(ep) &&
        AUTH_BLOCKING_EVENTS.includes(ep.blockingTrigger.eventType as any),
    ) as (backend.Endpoint & backend.BlockingTriggered)[];

  if (authBlockingEndpoints.length === 0) {
    return;
  }

  let accessToken = false;
  let idToken = false;
  let refreshToken = false;
  for (const blockingEp of authBlockingEndpoints) {
    accessToken ||= !!blockingEp.blockingTrigger.options?.accessToken;
    idToken ||= !!blockingEp.blockingTrigger.options?.idToken;
    refreshToken ||= !!blockingEp.blockingTrigger.options?.refreshToken;
  }
  for (const blockingEp of authBlockingEndpoints) {
    if (!blockingEp.blockingTrigger.options) {
      blockingEp.blockingTrigger.options = {};
    }
    blockingEp.blockingTrigger.options.accessToken = accessToken;
    blockingEp.blockingTrigger.options.idToken = idToken;
    blockingEp.blockingTrigger.options.refreshToken = refreshToken;
  }
}

/**
 * Assigns the CPU level to a function based on its memory if CPU is not
 * provided and sets concurrency based on the CPU level if not provided.
 * After this function, CPU will be a real number and not "gcf_gen1".
 */
export function resolveCpuAndConcurrency(want: backend.Backend): void {
  for (const e of backend.allEndpoints(want)) {
    if (e.platform === "gcfv1") {
      continue;
    }
    if (e.cpu === "gcf_gen1") {
      e.cpu = backend.memoryToGen1Cpu(e.availableMemoryMb || backend.DEFAULT_MEMORY);
    } else if (!e.cpu) {
      e.cpu = backend.memoryToGen2Cpu(e.availableMemoryMb || backend.DEFAULT_MEMORY);
    }

    if (!e.concurrency) {
      e.concurrency = e.cpu >= 1 ? backend.DEFAULT_CONCURRENCY : 1;
    }
  }
}

/**
 * Assigns the default timeout to a function if it is deployed to Cloud Run
 * and no timeout was specified.
 */
export function resolveDefaultTimeout(want: backend.Backend): void {
  for (const e of backend.allEndpoints(want)) {
    if (e.platform === "run" && e.timeoutSeconds === undefined) {
      e.timeoutSeconds = backend.DEFAULT_TIMEOUT_SECONDS;
    }
  }
}

/**
 * Exported for use by an internal command (internaltesting:functions:discover) only.
 * @internal
 */
export async function loadCodebases(
  config: ValidatedConfig,
  options: Options,
  firebaseConfig: args.FirebaseConfig,
  runtimeConfig: Record<string, unknown>,
  filters?: EndpointFilter[],
): Promise<Record<string, build.Build>> {
  const codebases = targetCodebases(config, filters);
  const projectId = needProjectId(options);

  const wantBuilds: Record<string, build.Build> = {};
  for (const codebase of codebases) {
    const codebaseConfig = configForCodebase(config, codebase);
    const sourceDirName = codebaseConfig.source;
    if (!sourceDirName) {
      throw new FirebaseError(
        `No functions code detected at default location (./functions), and no functions source defined in firebase.json`,
      );
    }
    const sourceDir = options.config.path(sourceDirName);
    const delegateContext: runtimes.DelegateContext = {
      projectId,
      sourceDir,
      projectDir: options.config.projectDir,
      runtime: codebaseConfig.runtime,
    };
    const firebaseJsonRuntime = codebaseConfig.runtime;
    if (firebaseJsonRuntime && !supported.isRuntime(firebaseJsonRuntime as string)) {
      throw new FirebaseError(
        `Functions codebase ${codebase} has invalid runtime ` +
          `${firebaseJsonRuntime} specified in firebase.json. Valid values are: \n` +
          (Object.keys(supported.RUNTIMES) as supported.Runtime[])
            .filter((runtime) => !supported.isDecommissioned(runtime))
            .map((s) => `- ${s}`)
            .join("\n"),
      );
    }
    const runtimeDelegate = await runtimes.getRuntimeDelegate(delegateContext);
    logger.debug(`Validating ${runtimeDelegate.language} source`);
    if (!experiments.isEnabled("bypassfunctionsdeprecationcheck")) {
      supported.guardVersionSupport(runtimeDelegate.runtime);
    }
    await runtimeDelegate.validate();
    logger.debug(`Building ${runtimeDelegate.language} source`);
    await runtimeDelegate.build();

    const userEnvOpt: functionsEnv.UserEnvsOpts = {
      functionsSource: sourceDir,
      projectId: projectId,
      projectAlias: options.projectAlias,
      projectDir: options.config.projectDir,
    };
    const configDir = resolveConfigDir(codebaseConfig, codebase);
    if (configDir) {
      userEnvOpt.configDir = options.config.path(configDir);
    }
    const userEnvs = functionsEnv.loadUserEnvs(userEnvOpt);

    const firebaseEnvs = functionsEnv.loadFirebaseEnvs(
      firebaseConfig,
      projectId,
      isKitConfig(codebaseConfig) ? codebase : undefined,
    );
    logLabeledBullet(
      "functions",
      `Loading and analyzing source code for codebase ${codebase} to determine what to deploy`,
    );

    const codebaseRuntimeConfig = shouldUseRuntimeConfig(codebaseConfig)
      ? runtimeConfig
      : { firebase: firebaseConfig };

    const discoveredBuild = await runtimeDelegate.discoverBuild(codebaseRuntimeConfig, {
      ...userEnvs,
      ...firebaseEnvs,
      // Quota project is required when using GCP's Client-based APIs
      // Some GCP client SDKs, like Vertex AI, requires appropriate quota project setup
      // in order for .init() calls to succeed.
      GOOGLE_CLOUD_QUOTA_PROJECT: projectId,
    });
    discoveredBuild.runtime = codebaseConfig.runtime;
    // Mutate discoveredBuild to prevent collisions for functions kits:
    // - Endpoint names are prefixed with the kit instance ID
    // - The default resource ID a secret expects to find its backing Cloud Secret is prefixed with the kit instance ID
    if (isKitConfig(codebaseConfig)) {
      build.applyEndpointPrefix(discoveredBuild, addKitPrefix(codebase));
      build.applyKitSecretRefPrefix(discoveredBuild, codebase);
    }
    wantBuilds[codebase] = discoveredBuild;
  }
  return wantBuilds;
}

/**
 * Fails the deploy before anything is created when a 2nd gen scheduled function targets a
 * region without Cloud Scheduler, since its job is created in the function's own region.
 * If the regions can't be listed, or none come back, the deploy goes ahead.
 */
export async function ensureScheduleRegionsSupported(
  projectId: string,
  want: backend.Backend,
): Promise<void> {
  const scheduled = backend
    .allEndpoints(want)
    .filter((ep) => backend.isScheduleTriggered(ep) && ep.platform === "gcfv2");
  if (scheduled.length === 0) {
    return;
  }

  let supported: string[];
  try {
    supported = await scheduler.listLocations(projectId);
  } catch (err: unknown) {
    logger.debug(`Failed to list Cloud Scheduler locations: ${getErrMsg(err)}`);
    return;
  }
  if (supported.length === 0) {
    return;
  }

  const unsupported = scheduled.filter((ep) => !supported.includes(ep.region));
  if (unsupported.length > 0) {
    const fns = unsupported.map((ep) => `${ep.id}(${ep.region})`).join(", ");
    throw new FirebaseError(
      `Cloud Scheduler is not available in the region of these scheduled functions: ${fns}. ` +
        `Deploy them to a region that supports Cloud Scheduler: ${[...supported].sort().join(", ")}.`,
    );
  }
}

/**
 * Warns when a Dart backend contains triggers that are not yet
 * production-ready. Classification is owned by the shared
 * `dart/triggerSupport` module.
 */
function warnIfDartBackendHasUnsupportedTriggers(want: backend.Backend): void {
  const dartEndpoints = backend.allEndpoints(want).filter(isDartEndpoint);
  if (dartEndpoints.length === 0) {
    return;
  }

  const { emulatorOnly, experimental } = classifyNonProductionEndpoints(dartEndpoints);
  const unsupported = [...emulatorOnly, ...experimental];
  if (unsupported.length > 0) {
    logLabeledWarning(
      "functions",
      `The following Dart functions use triggers that are not yet supported for production deployment: ${unsupported.map((ep) => ep.id).join(", ")}. ` +
        "They will be deployed but may not work as expected. " +
        "See https://github.com/firebase/firebase-functions-dart for current trigger support.",
    );
  }
}

/**
 * Returns the executable paths to mark as executable when packaging a codebase's source,
 * relative to the runtime in use.
 */
export function getExecutablePaths(runtime: supported.Runtime | undefined): string[] {
  return supported.runtimeIsLanguage(runtime, "dart") ? [DART_BUNDLE_EXECUTABLE_PATH] : [];
}

/**
 * Strips a stale "build" ignore entry from a Dart codebase's local config.
 *
 * Before the switch to `dart build cli`, `firebase init` seeded Dart codebases with
 * `functions.ignore` including "build", which was harmless since the compiled executable
 * lived at `bin/server`. The bundle now lives under `build/` (see
 * DART_BUNDLE_EXECUTABLE_PATH), so honoring that stale entry for codebases configured
 * before this fix would silently strip the executable from the deploy archive.
 */
export function stripStaleDartBuildIgnore<T extends { ignore?: string[] }>(
  runtime: supported.Runtime | undefined,
  localCfg: T,
): T {
  if (
    !supported.runtimeIsLanguage(runtime, "dart") ||
    !localCfg.ignore?.some((i) => i === "build" || i === "build/")
  ) {
    return localCfg;
  }
  return {
    ...localCfg,
    ignore: localCfg.ignore.filter((i) => i !== "build" && i !== "build/"),
  };
}

/**
 * Genkit almost always requires an API key, so warn if the customer is about to deploy
 * a function and doesn't have one. To avoid repetitive nagging, only warn on the first
 * deploy of the function.
 */
export async function warnIfNewGenkitFunctionIsMissingSecrets(
  have: backend.Backend,
  want: backend.Backend,
  options: DeployOptions,
) {
  if (options.force) {
    return;
  }

  const newAndMissingSecrets = backend.allEndpoints(
    backend.matchingBackend(want, (e) => {
      if (!backend.isCallableTriggered(e) || !e.callableTrigger.genkitAction) {
        return false;
      }
      if (e.secretEnvironmentVariables?.length) {
        return false;
      }
      return !backend.hasEndpoint(have)(e);
    }),
  );

  if (newAndMissingSecrets.length) {
    const message =
      `The function(s) ${newAndMissingSecrets.map((e) => e.id).join(", ")} use Genkit but do not have access to a secret. ` +
      "This may cause the function to fail if it depends on an API key. To learn more about granting a function access to " +
      "secrets, see https://firebase.google.com/docs/functions/config-env?gen=2nd#secret_parameters. Continue?";
    if (!(await prompt.confirm({ message, nonInteractive: options.nonInteractive }))) {
      throw new FirebaseError("Aborted");
    }
  }
}

// Standard built-in Google Cloud APIs that the CLI inherently relies upon or ensures
// enabled during the normal Cloud Functions deployment lifecycle. This covers:
// - Core compute & build: cloudfunctions, run, cloudbuild, artifactregistry
// - Configuration & secrets: runtimeconfig, secretmanager
// - Async triggers & events: pubsub, eventarc, storage, cloudscheduler, cloudtasks
const STANDARD_APIS = [
  "cloudfunctions.googleapis.com",
  "runtimeconfig.googleapis.com",
  "cloudbuild.googleapis.com",
  "artifactregistry.googleapis.com",
  "run.googleapis.com",
  "eventarc.googleapis.com",
  "pubsub.googleapis.com",
  "storage.googleapis.com",
  "secretmanager.googleapis.com",
  "cloudscheduler.googleapis.com",
  "cloudtasks.googleapis.com",
];

/**
 * Enable required APIs. This may come implicitly from triggers (e.g. scheduled triggers
 * require cloudscheduler and, in v1, require pub/sub), use of features (secrets), or explicit dependencies.
 * @param projectNumber The GCP project number to inspect and enable APIs on.
 * @param wantBackend The expected Backend spec containing manifest-declared required APIs.
 * @param options Deploy execution options for prompting configuration.
 * @param [options.force] Whether to force confirm interactive prompts.
 * @param [options.nonInteractive] Whether the CLI is running in non-interactive mode.
 */
export async function ensureAllRequiredAPIsEnabled(
  projectNumber: string,
  wantBackend: backend.Backend = backend.empty(),
  options: { force?: boolean; nonInteractive?: boolean } = {},
): Promise<void> {
  const requiredApis = Object.values(wantBackend?.requiredAPIs ?? {});
  const [standardApis, additionalApis] = partition(requiredApis, ({ api }) =>
    STANDARD_APIS.includes(api),
  );

  if (additionalApis.length > 0) {
    const checks = await Promise.all(
      additionalApis.map(({ api }) =>
        ensureApiEnabled.check(projectNumber, api, "functions", /* silent=*/ true),
      ),
    );
    const missingApis = additionalApis.filter((_, i) => !checks[i]);

    if (missingApis.length > 0) {
      const apiList = missingApis
        .map(({ api, reason }) => ` - ${api}${reason ? `: ${reason}` : ""}`)
        .join("\n");
      const confirm = await prompt.confirm({
        message: `This codebase depends on the following additional API(s) which are currently disabled:\n${apiList}\nWould you like to enable them?`,
        default: false,
        force: options.force,
        nonInteractive: options.nonInteractive,
      });

      if (!confirm) {
        throw new FirebaseError("Must enable required APIs to deploy.");
      }

      await Promise.all(
        missingApis.map(({ api }) => {
          return ensureApiEnabled.ensure(projectNumber, api, "functions", /* silent=*/ false);
        }),
      );
    }
  }

  await Promise.all(
    standardApis.map(({ api }) => {
      return ensureApiEnabled.ensure(projectNumber, api, "functions", /* silent=*/ false);
    }),
  );
  if (backend.someEndpoint(wantBackend, (e) => e.platform === "gcfv2")) {
    // Note: Some of these are premium APIs that require billing to be enabled.
    // We'd eventually have to add special error handling for billing APIs, but
    // enableCloudBuild is called above and has this special casing already.
    const V2_APIS = [cloudRunApiOrigin(), eventarcOrigin(), pubsubOrigin(), storageOrigin()];
    const enablements = V2_APIS.map((api) => {
      return ensureApiEnabled.ensure(projectNumber, api, "functions");
    });
    await Promise.all(enablements);
    // Need to manually kick off the p4sa activation of services
    // that we use with IAM roles assignment.
    const services = ["pubsub.googleapis.com", "eventarc.googleapis.com"];
    const generateServiceAccounts = services.map((service) => {
      return generateServiceIdentity(projectNumber, service, "functions");
    });
    await Promise.all(generateServiceAccounts);
  }

  // If function is making use of secrets, go ahead and enable Secret Manager API.
  if (
    backend.someEndpoint(
      wantBackend,
      (e) => !!(e.secretEnvironmentVariables && e.secretEnvironmentVariables.length > 0),
    )
  ) {
    await ensureApiEnabled.ensure(
      projectNumber,
      secretManagerOrigin(),
      "functions",
      /* silent=*/ false,
    );
  }
}

/**
 * Divides the environment variables between normal envs and references to a Secret resource.
 * Secret references begin with FIREBASE_SECRET_REF_ and are not provided directly in process.env,
 * but the Cloud Secret Manager resource they reference is loaded through SecretEnvVars.
 */
export function partitionUserEnvs(allEnvs: Record<string, string>): {
  userEnvs: Record<string, string>;
  secretRefs: Record<string, string>;
} {
  const [secretRefs, userEnvs] = Object.entries(allEnvs).reduce(
    (accumulatedSplit, [k, v]) => {
      if (k.startsWith(build.SECRET_REF_PREFIX)) {
        accumulatedSplit[0][k.replace(build.SECRET_REF_PREFIX, "")] = v;
      } else {
        accumulatedSplit[1][k] = v;
      }
      return accumulatedSplit;
    },
    [{}, {}] as [Record<string, string>, Record<string, string>],
  );
  return { userEnvs: userEnvs, secretRefs: secretRefs };
}

/**
 * Validates that a function kit codebase does not contain any gen1 functions.
 * Throws a FirebaseError if a gen1 function is found.
 */
export function checkKitForGen1(localCfg: ValidatedSingle, wantBuild: build.Build): void {
  if (
    isKitConfig(localCfg) &&
    Object.values(wantBuild.endpoints).some((e) => e.platform === "gcfv1")
  ) {
    throw new FirebaseError(
      `Function kit "${localCfg.kit}" contains gen1 functions, which are not supported in kits. Please remove this kit or upgrade these functions to gen2.`,
    );
  }
}
