import { GoogleAuth, GoogleAuthOptions } from "google-auth-library";
import * as clc from "colorette";

import * as api from "./api";
import * as apiv2 from "./apiv2";
import { FirebaseError } from "./error";
import { logger } from "./logger";
import * as utils from "./utils";
import * as scopes from "./scopes";
import { Tokens, TokensWithExpiration, User } from "./types/auth";
import { setRefreshToken, setActiveAccount, setGlobalDefaultAccount, isExpired } from "./auth";
import type { Options } from "./options";
import { isFirebaseMcp, isFirebaseStudio } from "./env";
import { timeoutError } from "./timeout";

const AUTH_ERROR_MESSAGE = `Command requires authentication, please run ${clc.bold(
  "firebase login",
)}`;

// Must be >= google-auth-library's default 5-minute eagerRefreshThresholdMillis
// so refreshAuth() resets the cached client if called early (e.g. after a 401).
const GOOGLE_AUTH_REFRESH_THRESHOLD_MS = 5 * 60 * 1000;

let authClient: GoogleAuth | undefined;
let lastOptions: Options;
let lastAutoAuthTokens: TokensWithExpiration | undefined;
/**
 * Returns the options for the auth client: `config` with the transporter agent
 * from `apiv2.authTransporterAgent()`, so OAuth token requests use a proxy set
 * in the environment.
 * @param config options for the auth client.
 */
export function authClientOptions(config: GoogleAuthOptions): GoogleAuthOptions {
  const agent = apiv2.authTransporterAgent();
  const existingTransporterOptions =
    config.clientOptions && "transporterOptions" in config.clientOptions
      ? config.clientOptions.transporterOptions
      : undefined;
  return {
    ...config,
    clientOptions: {
      ...config.clientOptions,
      transporterOptions: {
        ...existingTransporterOptions,
        ...(agent !== undefined ? { agent } : {}),
      },
    },
  };
}

/**
 * Returns the auth client.
 * @param config options for the auth client.
 */
function getAuthClient(config: GoogleAuthOptions): GoogleAuth {
  if (authClient) {
    return authClient;
  }

  authClient = new GoogleAuth(authClientOptions(config));
  return authClient;
}

/**
 * Retrieves and sets the access token for the current user.
 * Returns account email if found.
 * @param options CLI options.
 * @param authScopes scopes to be obtained.
 */
async function autoAuth(options: Options, authScopes: string[]): Promise<null | string> {
  const client = getAuthClient({ scopes: authScopes, projectId: options.project });
  const token = await client.getAccessToken();
  const expiresAt = client.cachedCredential?.credentials.expiry_date ?? undefined;
  if (token) {
    apiv2.setAccessToken(token, expiresAt);
    lastAutoAuthTokens = {
      access_token: token,
      expires_at: expiresAt,
    };
  } else {
    lastAutoAuthTokens = undefined;
  }
  logger.debug(`Running auto auth`);

  let clientEmail;
  try {
    const timeoutMillis = isFirebaseMcp() ? 5000 : 15000;
    const credentials = await timeoutError(
      client.getCredentials(),
      new FirebaseError(
        `Authenticating with default credentials timed out after ${timeoutMillis / 1000} seconds. Please try running \`firebase login\` instead.`,
      ),
      timeoutMillis,
    );
    clientEmail = credentials.client_email;
  } catch (e) {
    // Make sure any error here doesn't block the CLI, but log it.
    logger.debug(`Error getting account credentials.`);
  }
  if (isFirebaseStudio() && token && clientEmail) {
    // Within monospace, this a OAuth token for the user, so we make it the active user.
    const activeAccount = {
      user: { email: clientEmail },
      tokens: {
        access_token: token,
        expires_at: expiresAt,
      } as TokensWithExpiration,
    };
    setActiveAccount(options, activeAccount);
    setGlobalDefaultAccount(activeAccount);

    // project is also selected in monospace auth flow
    options.projectId = await client.getProjectId();
  }
  return clientEmail || null;
}

/**
 * Refreshes authentication tokens for the active CLI session.
 */
export async function refreshAuth(): Promise<Tokens> {
  if (!lastOptions) {
    throw new FirebaseError("Unable to refresh auth: not yet authenticated.");
  }
  const existingTokens = lastOptions.tokens as Tokens | undefined;
  if (lastOptions.user && existingTokens?.refresh_token) {
    await requireAuth(lastOptions);
    return lastOptions.tokens as Tokens;
  }

  // If the cached ADC token is not yet within google-auth-library's refresh window
  // (e.g., after an unexpected 401) or has no known expiry, drop the cached client
  // so GoogleAuth fetches a fresh token instead of returning the rejected one.
  const cachedExpiresAt = lastAutoAuthTokens?.expires_at;
  if (
    cachedExpiresAt === undefined ||
    Date.now() < cachedExpiresAt - GOOGLE_AUTH_REFRESH_THRESHOLD_MS
  ) {
    authClient = undefined;
  }

  const authScopes = (lastOptions.authScopes as string[] | undefined) ?? api.getScopes();
  try {
    await autoAuth(lastOptions, authScopes);
  } catch (err: unknown) {
    throw new FirebaseError(`Failed to authenticate, have you run ${clc.bold("firebase login")}?`, {
      original: err instanceof Error ? err : undefined,
    });
  }
  if (!lastAutoAuthTokens) {
    throw new FirebaseError("Unable to refresh auth: no access token returned.");
  }
  return lastAutoAuthTokens;
}

/**
 * Ensures that the user can make authenticated calls. Returns the email if the user is logged in,
 * returns null if the user has Applciation Default Credentials set up, and errors out
 * if the user is not authenticated
 * @param options CLI options.
 */
export async function requireAuth(options: any, skipAutoAuth = false): Promise<string | null> {
  lastOptions = options;
  const requiredScopes = [scopes.CLOUD_PLATFORM];
  if (isFirebaseStudio()) {
    requiredScopes.push(scopes.USERINFO_EMAIL);
  }
  api.setScopes(requiredScopes);
  options.authScopes = api.getScopes();

  const tokens = options.tokens as Tokens | undefined;
  const user = options.user as User | undefined;
  let tokenOpt = utils.getInheritedOption(options, "token");
  if (tokenOpt) {
    logger.debug("> authorizing via --token option");
    utils.logWarning(
      "Authenticating with `--token` is deprecated and will be removed in a future major version of `firebase-tools`. " +
        "Instead, use a service account key with `GOOGLE_APPLICATION_CREDENTIALS`: https://cloud.google.com/docs/authentication/getting-started",
    );
  } else if (process.env.FIREBASE_TOKEN) {
    logger.debug("> authorizing via FIREBASE_TOKEN environment variable");
    utils.logWarning(
      "Authenticating with `FIREBASE_TOKEN` is deprecated and will be removed in a future major version of `firebase-tools`. " +
        "Instead, use a service account key with `GOOGLE_APPLICATION_CREDENTIALS`: https://cloud.google.com/docs/authentication/getting-started",
    );
  } else if (user && (!isExpired(tokens) || tokens?.refresh_token)) {
    logger.debug(`> authorizing via signed-in user (${user.email})`);
  } else if (skipAutoAuth) {
    return null;
  } else {
    try {
      return await autoAuth(options, options.authScopes);
    } catch (e: any) {
      throw new FirebaseError(
        `Failed to authenticate, have you run ${clc.bold("firebase login")}?`,
        { original: e },
      );
    }
  }

  tokenOpt = tokenOpt || process.env.FIREBASE_TOKEN;

  if (tokenOpt) {
    setRefreshToken(tokenOpt);
    return null;
  }

  if (!user || !tokens) {
    throw new FirebaseError(AUTH_ERROR_MESSAGE);
  }

  // TODO: 90 percent sure this is redundant, as the only time we hit this is if options.user/options.token is set, and
  // setActiveAccount is the only code that sets those.
  setActiveAccount(options, { user, tokens });
  return user.email;
}
