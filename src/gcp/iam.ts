import { resourceManagerOrigin, iamOrigin } from "../api";
import { logger } from "../logger";
import { Client } from "../apiv2";
import * as utils from "../utils";
import { FirebaseError, getErrMsg, getErrStatus } from "../error";
// Note: build configuration does not support synthetic default imports for JSON files at runtime.
import * as knownRoles from "./knownRoles.json";
import * as crypto from "crypto";

const apiClient = new Client({ urlPrefix: iamOrigin(), apiVersion: "v1" });

const IAM_RETRY_COUNT = 7;
const IAM_RETRY_INITIAL_DELAY_MS = 1000;
const IAM_RETRY_MAX_DELAY_MS = 5000;

// IAM Policy
// https://cloud.google.com/resource-manager/reference/rest/Shared.Types/Policy
export interface Binding {
  role: string;
  members: string[];
  condition?: { [key: string]: string };
}

export interface Policy {
  bindings: Binding[];
  etag: string;
  version: number;
}

export interface ServiceAccount {
  name: string;
  projectId: string;
  uniqueId: string;
  email: string;
  displayName: string;
  etag: string;
  description: string;
  oauth2ClientId: string;
  disabled: boolean;
}

export interface Role {
  name: string;
  title?: string;
  description?: string;
}

export interface ServiceAccountKey {
  name: string;
  privateKeyType: string;
  keyAlgorithm: string;
  privateKeyData: string;
  publicKeyData: string;
  validAfterTime: string;
  validBeforeTime: string;
  keyOrigin: string;
  keyType: string;
}

export interface TestIamResult {
  allowed: string[];
  missing: string[];
  passed: boolean;
}

/**
 * Creates a new the service account with the given parameters.
 * @param projectId the id of the project where the service account will be created
 * @param accountId the id to use for the account
 * @param description a brief description of the account
 * @param displayName a user-friendly name to be displayed on the console
 */
export async function createServiceAccount(
  projectId: string,
  accountId: string,
  description: string,
  displayName: string,
): Promise<ServiceAccount> {
  const response = await apiClient.post<
    { accountId: string; serviceAccount: { displayName: string; description: string } },
    ServiceAccount
  >(
    `/projects/${projectId}/serviceAccounts`,
    {
      accountId,
      serviceAccount: {
        displayName,
        description,
      },
    },
    { skipLog: { resBody: true } },
  );
  return response.body;
}

/**
 * Retrieves a service account with the given parameters.
 * @param projectId the id of the project where the service account will be created
 * @param serviceAccountName the name of the service account
 */
export async function getServiceAccount(
  projectId: string,
  serviceAccountName: string,
): Promise<ServiceAccount> {
  const email = serviceAccountName.includes("@")
    ? serviceAccountName
    : `${serviceAccountName}@${projectId}.iam.gserviceaccount.com`;
  const response = await apiClient.get<ServiceAccount>(
    `/projects/${projectId}/serviceAccounts/${email}`,
  );
  return response.body;
}

export interface CreateServiceAccountKeyOptions {
  /**
   * Retry when the service account is not found. IAM is eventually consistent, so a service
   * account that was just created can return 404 for a while.
   */
  retryOnNotFound?: boolean;
}

/**
 * Creates a key for a given service account.
 * @param projectId the id of the project containing the service account
 * @param serviceAccountName the name or email of the service account
 * @param options options for the request
 */
export async function createServiceAccountKey(
  projectId: string,
  serviceAccountName: string,
  options: CreateServiceAccountKeyOptions = {},
): Promise<ServiceAccountKey> {
  const email = serviceAccountName.includes("@")
    ? serviceAccountName
    : `${serviceAccountName}@${projectId}.iam.gserviceaccount.com`;
  return utils.retryWithBackoff(
    async () => {
      const response = await apiClient.post<
        { keyAlgorithm: string; privateKeyType: string },
        ServiceAccountKey
      >(`/projects/${projectId}/serviceAccounts/${email}/keys`, {
        keyAlgorithm: "KEY_ALG_UNSPECIFIED",
        privateKeyType: "TYPE_GOOGLE_CREDENTIALS_FILE",
      });
      return response.body;
    },
    {
      retries: IAM_RETRY_COUNT,
      delay: IAM_RETRY_INITIAL_DELAY_MS,
      maxDelay: IAM_RETRY_MAX_DELAY_MS,
      retryPredicate: (err) => !!options.retryOnNotFound && getErrStatus(err) === 404,
    },
  );
}

/**
 * @param projectId the id of the project containing the service account
 * @param accountEmail the email of the service account to delete
 */
export async function deleteServiceAccount(projectId: string, accountEmail: string): Promise<void> {
  await apiClient.delete(`/projects/${projectId}/serviceAccounts/${accountEmail}`, {
    resolveOnHTTPError: true,
  });
}

/**
 * Lists every key for a given service account.
 */
export async function listServiceAccountKeys(
  projectId: string,
  serviceAccountName: string,
): Promise<ServiceAccountKey[]> {
  const response = await apiClient.get<{ keys?: ServiceAccountKey[] }>(
    `/projects/${projectId}/serviceAccounts/${serviceAccountName}@${projectId}.iam.gserviceaccount.com/keys`,
  );
  // The API leaves out `keys` when the service account has none.
  return response.body.keys ?? [];
}

/**
 * Given a name, returns corresponding Role, see
 * https://cloud.google.com/iam/reference/rest/v1/organizations.roles#Role
 * for more details.
 * @param role The IAM role to get, e.g. "editor".
 * @return Details about the IAM role.
 */
export async function getRole(role: string): Promise<Role> {
  const response = await apiClient.get<Role>(`/roles/${role}`, {
    retryCodes: [500, 503],
  });
  return response.body;
}

/**
 * List permissions not held by an arbitrary resource implementing the IAM APIs.
 * @param origin Resource origin e.g. `https:// iam.googleapis.com`.
 * @param apiVersion API version e.g. `v1`.
 * @param resourceName Resource name e.g. `projects/my-projct/widgets/abc`
 * @param permissions An array of string permissions, e.g. `["iam.serviceAccounts.actAs"]`
 */
export async function testResourceIamPermissions(
  origin: string,
  apiVersion: string,
  resourceName: string,
  permissions: string[],
  quotaUser = "",
): Promise<TestIamResult> {
  const localClient = new Client({ urlPrefix: origin, apiVersion });
  if (process.env.FIREBASE_SKIP_INFORMATIONAL_IAM) {
    logger.debug(
      `[iam] skipping informational check of permissions ${JSON.stringify(
        permissions,
      )} on resource ${resourceName}`,
    );
    return { allowed: Array.from(permissions).sort(), missing: [], passed: true };
  }
  const headers: Record<string, string> = {};
  if (quotaUser) {
    headers["x-goog-user-project"] = quotaUser;
  }
  const response = await localClient.post<{ permissions: string[] }, { permissions: string[] }>(
    `/${resourceName}:testIamPermissions`,
    { permissions },
    { headers },
  );

  const allowed = new Set(response.body.permissions || []);
  const missing = new Set(permissions);
  for (const p of allowed) {
    missing.delete(p);
  }

  return {
    allowed: Array.from(allowed).sort(),
    missing: Array.from(missing).sort(),
    passed: missing.size === 0,
  };
}

/**
 * List permissions not held by the authenticating credential on the given project.
 * @param projectId The project against which to test permissions.
 * @param permissions An array of string permissions, e.g. `["cloudfunctions.functions.create"]`.
 */
export async function testIamPermissions(
  projectId: string,
  permissions: string[],
): Promise<TestIamResult> {
  return testResourceIamPermissions(
    resourceManagerOrigin(),
    "v1",
    `projects/${projectId}`,
    permissions,
    `${projectId}`,
  );
}

/**
 * Determines whether an IAM policy modification error is transient and safe to retry
 * (HTTP 409 concurrent policy etag conflict, or HTTP 400 service account replication lag).
 */
export function isRetryableIamError(err: unknown): boolean {
  const status = getErrStatus(err);
  if (status === 409) {
    return true;
  }
  const msg = getErrMsg(err).toLowerCase();
  const hasSa = msg.includes("service account") || msg.includes("serviceaccount");
  if (status === 400 && hasSa && msg.includes("does not exist")) {
    return true;
  }
  return false;
}

/** Helper to merge all required bindings into the IAM policy, returns boolean if the policy has been updated */
export function mergeBindings(policy: Policy, requiredBindings: Binding[]): boolean {
  let updated = false;
  policy.bindings = policy.bindings || [];
  for (const requiredBinding of requiredBindings) {
    const match = policy.bindings.find(
      (b) => b.role === requiredBinding.role && !b.condition && !requiredBinding.condition,
    );
    if (!match) {
      updated = true;
      policy.bindings.push(requiredBinding);
      continue;
    }
    for (const requiredMember of requiredBinding.members) {
      if (!match.members.find((m) => m === requiredMember)) {
        updated = true;
        match.members.push(requiredMember);
      }
    }
  }
  return updated;
}

/** Utility to print the required binding commands */
export function printManualIamConfig(
  requiredBindings: Binding[],
  projectId: string,
  prefix: string,
) {
  utils.logLabeledBullet(
    prefix,
    "Failed to verify the project has the correct IAM bindings for a successful deployment.",
    "warn",
  );
  utils.logLabeledBullet(
    prefix,
    "You can either re-run this command as a project owner or manually run the following set of `gcloud` commands:",
    "warn",
  );
  for (const binding of requiredBindings) {
    for (const member of binding.members) {
      utils.logLabeledBullet(
        prefix,
        `\`gcloud projects add-iam-policy-binding ${projectId} ` +
          `--member=${member} ` +
          `--role=${binding.role}\``,
        "warn",
      );
    }
  }
}

/**
 * Returns the human-readable title of an IAM role.
 * Short-circuits using a local map of known roles for speed, and falls back to the GCP API.
 */
export async function getRoleName(role: string): Promise<string> {
  const map: Record<string, string | undefined> = knownRoles;
  const title = map[role];
  if (title) {
    return title;
  }
  try {
    const roleDetails = await getRole(role);
    return roleDetails.title || role;
  } catch (err) {
    return role;
  }
}

/**
 * Generates a unique managed service account name by appending a random number
 * and checking against GCP until an unused name is found.
 */
export async function generateManagedServiceAccountName(
  projectId: string,
  prefix: string,
): Promise<string> {
  const maxAttempts = 10;
  for (let i = 0; i < maxAttempts; i++) {
    const randomSuffix = Math.floor(Math.random() * 10000000000)
      .toString()
      .padStart(10, "0");

    const accountId = `${prefix}-${randomSuffix}`;
    try {
      await getServiceAccount(projectId, accountId);
      // If it succeeds, the account exists, so try another
    } catch (err) {
      if (getErrStatus(err) === 404) {
        return accountId;
      }
      throw err;
    }
    await utils.sleep(200);
  }
  throw new FirebaseError("Failed to generate a unique service account name after 10 attempts.");
}

/** Computes a deterministic base38 label etag from required roles, starting with [a-z]. */
export function computeRolesEtag(roles: string[]): string {
  const ALPHA_CHARS = "abcdefghijklmnopqrstuvwxyz";
  const BASE38_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789-_";
  const sorted = Array.from(new Set(roles)).sort();
  const hashBuffer = crypto.createHash("sha256").update(sorted.join(",")).digest();
  let hashStr = ALPHA_CHARS[hashBuffer[0] % ALPHA_CHARS.length];
  for (let i = 1; i < hashBuffer.length; i++) {
    hashStr += BASE38_CHARS[hashBuffer[i] % BASE38_CHARS.length];
  }
  return hashStr;
}
