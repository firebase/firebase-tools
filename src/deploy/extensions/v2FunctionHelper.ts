import { getProjectNumber } from "../../getProjectNumber";
import * as resourceManager from "../../gcp/resourceManager";
import { logger } from "../../logger";
import { FirebaseError } from "../../error";
import { ensure } from "../../ensureApiEnabled";
import * as planner from "./planner";
import { needProjectId } from "../../projectUtils";
import { computeOrigin } from "../../api";
import { getDefaultServiceAccount } from "../../gcp/computeEngine";
import { Binding, mergeBindings, Policy } from "../../gcp/iam";
import { RC } from "../../rc";

const SERVICE_AGENT_ROLES: readonly string[] = [
  "roles/eventarc.eventReceiver",
  "roles/run.invoker",
];

export interface V2ApisAndRolesOptions {
  projectId?: string;
  project?: string;
  rc?: RC;
  markdown?: boolean;
}

/**
 * Checks whether spec contains v2 function resource.
 */
export async function checkSpecForV2Functions(i: planner.InstanceSpec): Promise<boolean> {
  const extensionSpec = await planner.getExtensionSpec(i);
  return extensionSpec.resources.some((r) => r.type === "firebaseextensions.v1beta.v2function");
}

/**
 * Enables APIs and grants roles necessary for running v2 functions.
 */
export async function ensureNecessaryV2ApisAndRoles(options: V2ApisAndRolesOptions): Promise<void> {
  const projectId = needProjectId(options);
  await ensure(projectId, computeOrigin(), "extensions", options.markdown);
  await ensureComputeP4SARole(projectId);
}

async function ensureComputeP4SARole(projectId: string): Promise<void> {
  const projectNumber = await getProjectNumber({ projectId });
  const saEmail = await getDefaultServiceAccount(projectNumber);
  const member = `serviceAccount:${saEmail}`;

  let policy: Policy;
  try {
    policy = await resourceManager.getIamPolicy(projectId);
  } catch (e) {
    if (e instanceof FirebaseError && e.status === 403) {
      throw new FirebaseError(
        "Unable to get project IAM policy, permission denied (403). Please " +
          "make sure you have sufficient project privileges or if this is a brand new project " +
          "try again in a few minutes.",
        { original: e },
      );
    }
    throw e;
  }

  const requiredBindings: Binding[] = SERVICE_AGENT_ROLES.map((role) => ({
    role,
    members: [member],
  }));

  if (!mergeBindings(policy, requiredBindings)) {
    logger.debug("Compute Service API Agent IAM policy OK");
    return;
  }

  logger.debug(
    "Compute Service Agent is missing required IAM roles for v2 functions. Updating project IAM policy.",
  );
  await resourceManager.setIamPolicy(projectId, policy, "bindings");
  logger.debug("Compute Service API Agent IAM policy updated successfully");
}
