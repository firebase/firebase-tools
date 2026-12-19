import { URL, URLSearchParams } from "url";
import { Readable } from "stream";
import { ProxyAgent, request } from "undici";
import type { Dispatcher } from "undici";
import * as retry from "retry";
import * as http from "http";
import * as https from "https";
import util from "util";

import * as auth from "./auth";
import { FirebaseError } from "./error";
import { isFirebaseMcp, detectAIAgent } from "./env";
import { logger } from "./logger";
import { responseToError } from "./responseToError";
import { streamToString } from "./streamUtils";
import * as FormData from "form-data";

// Using import would require resolveJsonModule, which seems to break the
// build/output format.
const pkg = require("../package.json");
const CLI_VERSION: string = pkg.version;

export const standardHeaders: () => Record<string, string> = () => {
  const agent = detectAIAgent();
  const agentStr = agent === "unknown" ? "" : ` agent-name/${agent}`;
  const platform = isFirebaseMcp() ? "FirebaseMCP" : "FirebaseCLI";
  const clientVersion = `${platform}/${CLI_VERSION}${agentStr}`;
  return {
    Connection: "keep-alive",
    "User-Agent": clientVersion,
    "X-Client-Version": clientVersion,
  };
};

// Don't use this one.
const GOOG_QUOTA_USER_HEADER = "x-goog-quota-user";

// Header for specifying a quota project. See https://cloud.google.com/apis/docs/system-parameters#project-header
export const GOOG_USER_PROJECT_HEADER = "x-goog-user-project";
export const CLI_OAUTH_PROJECT_NUMBER = "563584335869";

export type HttpMethod =
  | "GET"
  | "PUT"
  | "POST"
  | "DELETE"
  | "PATCH"
  | "OPTIONS"
  | "HEAD"
  | "CONNECT"
  | "TRACE";

interface BaseRequestOptions<T> extends VerbOptions {
  method: HttpMethod;
  path: string;
  body?: T | string | NodeJS.ReadableStream;
  responseType?: "json" | "xml" | "stream" | "arraybuffer" | "blob" | "text" | "unknown";
  redirect?: "error" | "follow" | "manual";
  compress?: boolean;
}

interface RequestOptionsWithSignal<T> extends BaseRequestOptions<T> {
  // Signal is used to cancel a request. Cannot be used with `timeout`.
  signal?: AbortSignal;
  timeout?: never;
}

interface RequestOptionsWithTimeout<T> extends BaseRequestOptions<T> {
  signal?: never;
  // Timeout, in ms. 0 is no timeout. Cannot be used with `signal`.
  timeout?: number;
}

type RequestOptions<T> = RequestOptionsWithSignal<T> | RequestOptionsWithTimeout<T>;

interface VerbOptions {
  method?: HttpMethod;
  headers?: HeadersInit;
  queryParams?: URLSearchParams | { [key: string]: string | number };
}

interface ClientHandlingOptions {
  skipLog?: {
    queryParams?: boolean;
    body?: boolean;
    resBody?: boolean;
  };
  resolveOnHTTPError?: boolean;
  /** Codes on which to retry. Defaults to none. */
  retryCodes?: number[];
  /** Number of retries. Defaults to 0 (one attempt) with no retryCodes, 1 with retryCodes. */
  retries?: number;
  /** Minimum timeout between retries. Defaults to 1s. */
  retryMinTimeout?: number;
  /** Maximum timeout between retries. Defaults to 5s. */
  retryMaxTimeout?: number;
  /** Do not automatically attach the `x-goog-user-project` quota project header. */
  ignoreQuotaProject?: boolean;
  /**
   * Per-request default quota project (`x-goog-user-project`) to use when
   * `GOOGLE_CLOUD_QUOTA_PROJECT` and an explicit `x-goog-user-project` header
   * are not set. Takes precedence over the global `defaultQuotaProject` and
   * shares its `USER_PROJECT_DENIED` session fallback.
   */
  defaultQuotaProject?: string;
}

export type ClientRequestOptions<T> = RequestOptions<T> & ClientVerbOptions;

interface BaseInternalClientRequestOptions {
  headers?: Headers;
  usedDefaultQuotaProject?: string;
}

type InternalClientRequestOptions<T> = BaseInternalClientRequestOptions & ClientRequestOptions<T>;

export type ClientVerbOptions = VerbOptions & ClientHandlingOptions;

export type ClientResponse<T> = {
  status: number;
  response: Response;
  body: T;
};

let accessToken = "";
let refreshToken = "";
let defaultQuotaProject = "";
const deniedQuotaProjects = new Set<string>();

/**
 * Sets the default quota project (`x-goog-user-project` header) for authenticated
 * API requests when `GOOGLE_CLOUD_QUOTA_PROJECT` is not set and the request does
 * not specify its own header or `ignoreQuotaProject: true`.
 * @param projectId project ID or project number. Pass `""` to clear.
 */
export function setDefaultQuotaProject(projectId = ""): void {
  defaultQuotaProject = projectId;
  if (!projectId) {
    deniedQuotaProjects.clear();
  }
}

/**
 * Returns true if an HTTP 403 response indicates the caller lacks
 * `serviceusage.services.use` on the `x-goog-user-project` quota project.
 */
export function isUserProjectDeniedError(status: number, body: unknown): boolean {
  if (status !== 403 || !body) {
    return false;
  }
  if (typeof body === "string") {
    return body.includes("serviceusage.services.use") || body.includes("USER_PROJECT_DENIED");
  }
  if (typeof body !== "object") {
    return false;
  }
  const record = body as Record<string, unknown>;
  const errObj =
    record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>)
      : record;
  if (Array.isArray(errObj.details)) {
    for (const detail of errObj.details) {
      if (
        detail &&
        typeof detail === "object" &&
        (detail as Record<string, unknown>).reason === "USER_PROJECT_DENIED"
      ) {
        return true;
      }
    }
  }
  if (typeof errObj.message === "string") {
    return (
      errObj.message.includes("serviceusage.services.use") ||
      errObj.message.includes("USER_PROJECT_DENIED")
    );
  }
  return false;
}

/**
 * Gets the default quota project currently configured for API requests.
 */
export function getDefaultQuotaProject(): string {
  return defaultQuotaProject;
}

/**
 * Returns true if the given quota project was previously rejected with
 * `USER_PROJECT_DENIED` in this session.
 */
export function isQuotaProjectDenied(projectId: string): boolean {
  return deniedQuotaProjects.has(projectId);
}

/**
 * Records a quota project as rejected with `USER_PROJECT_DENIED` for the
 * remainder of this session so subsequent requests omit `x-goog-user-project`.
 */
export function markQuotaProjectDenied(projectId: string): void {
  if (projectId) {
    deniedQuotaProjects.add(projectId);
  }
}

/**
 * Sets the refresh token.
 * @param token refresh token.
 */
export function setRefreshToken(token = ""): void {
  refreshToken = token;
}

/**
 * Sets the access token.
 * @param token access token.
 */
export function setAccessToken(token = ""): void {
  accessToken = token;
}

/**
 * Gets a singleton access token
 * @return An access token
 */
export async function getAccessToken(): Promise<string> {
  const valid = auth.haveValidTokens(refreshToken, []);
  const usingADC = !auth.loggedIn();
  if (accessToken && (valid || usingADC)) {
    return accessToken;
  }

  const data = await auth.getAccessToken(refreshToken, []);
  return data.access_token;
}

function proxyURIFromEnv(): string | undefined {
  const uri =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    undefined;
  if (uri === "undefined" || uri === "null") {
    return undefined;
  }
  return uri;
}

const DEFAULT_PORTS: Readonly<Record<string, number>> = { "http:": 80, "https:": 443 };

/** Removes the brackets around an IPv6 address, e.g. "[::1]" -> "::1". */
function unbracket(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * Whether NO_PROXY (or no_proxy) says requests to this URL should skip the
 * proxy. Entries are separated by commas or whitespace and are matched the way
 * undici's EnvHttpProxyAgent matches them:
 *   - "*" bypasses the proxy for every host.
 *   - "example.com" matches that host exactly.
 *   - ".example.com" or "*.example.com" matches any subdomain of example.com,
 *     but not example.com itself (unlike curl).
 *   - A ":port" suffix limits the entry to that port. Entries with a malformed,
 *     empty or zero port are ignored.
 *   - IPv6 addresses may be written with or without brackets ("[::1]:8080", "::1").
 */
export function bypassesProxy(
  url: URL,
  noProxy = process.env.no_proxy ?? process.env.NO_PROXY,
): boolean {
  if (!noProxy) {
    return false;
  }
  const hostname = unbracket(url.hostname.toLowerCase());
  const port = Number(url.port) || DEFAULT_PORTS[url.protocol] || 0;

  for (const raw of noProxy.split(/[,\s]+/)) {
    let entry = raw.trim().toLowerCase();
    if (!entry) {
      continue;
    }
    if (entry === "*") {
      return true;
    }

    let entryPort: string | undefined;
    const bracketed = /^\[([^\]]+)\](?::(.*))?$/.exec(entry);
    if (bracketed) {
      entry = bracketed[1];
      entryPort = bracketed[2];
    } else if ((entry.match(/:/g) || []).length === 1) {
      // A single colon separates a port. More than one means a bare IPv6 address.
      [entry, entryPort] = entry.split(":");
    }
    if (entryPort !== undefined) {
      // Skip entries with a malformed, empty or zero port rather than letting
      // them match every port on the host.
      if (!/^\d+$/.test(entryPort) || Number(entryPort) === 0) {
        continue;
      }
      if (Number(entryPort) !== port) {
        continue;
      }
    }

    entry = entry.replace(/^\*/, "");
    if (entry.startsWith(".") ? hostname.endsWith(entry) : hostname === entry) {
      return true;
    }
  }
  return false;
}

/** The proxy to send a request for this URL through, if any. */
function proxyURIForURL(url: URL): string | undefined {
  const proxyURI = proxyURIFromEnv();
  if (!proxyURI || bypassesProxy(url)) {
    return undefined;
  }
  return proxyURI;
}

// Some networks (and recent Node.js security releases) interact badly with
// node-fetch's keep-alive handling: a reused/closed keep-alive socket surfaces
// as an "Invalid response body ...: Premature close" error while the response
// body is being read, even though the response is otherwise valid. Retrying the
// request once without keep-alive (Connection: close) reliably works around it.
// See https://github.com/firebase/firebase-tools/issues/10692 and
// https://github.com/node-fetch/node-fetch/issues/1767.
const httpAgentNoKeepAlive = new http.Agent({ keepAlive: false });
const httpsAgentNoKeepAlive = new https.Agent({ keepAlive: false });
export function noKeepAliveAgent(parsedURL: URL): http.Agent | https.Agent {
  return parsedURL.protocol === "https:" ? httpsAgentNoKeepAlive : httpAgentNoKeepAlive;
}

/**
 * The agent for the GoogleAuth transporter, which fetches OAuth tokens. When a
 * proxy is set in the environment, this returns undefined so gaxios can route
 * the request through the proxy: a custom agent makes gaxios skip its proxy
 * handling, and Node.js does not apply NODE_USE_ENV_PROXY to custom agents.
 */
export function authTransporterAgent(): typeof noKeepAliveAgent | undefined {
  return proxyURIFromEnv() ? undefined : noKeepAliveAgent;
}

const TLS_CERT_ERROR_CODES: readonly string[] = [
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "CERT_REVOKED",
  "CERT_SIGNATURE_FAILURE",
  "CERT_REJECTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "INVALID_CA",
];

/**
 * Returns true if the error (or a nested `cause`/`original` error) has a
 * Node.js/OpenSSL TLS certificate verification error code.
 */
export function isTlsCertificateError(err: unknown): boolean {
  const queue: unknown[] = [err];
  for (let i = 0; i < queue.length && i < 10; i++) {
    const current = queue[i];
    if (!current || typeof current !== "object") {
      continue;
    }
    const candidate = current as { code?: unknown; cause?: unknown; original?: unknown };
    if (typeof candidate.code === "string" && TLS_CERT_ERROR_CODES.includes(candidate.code)) {
      return true;
    }
    if (candidate.cause && !queue.includes(candidate.cause)) {
      queue.push(candidate.cause);
    }
    if (candidate.original && !queue.includes(candidate.original)) {
      queue.push(candidate.original);
    }
  }
  return false;
}

/**
 * Formats an actionable error message for TLS certificate verification failures,
 * including `NODE_EXTRA_CA_CERTS` guidance for proxies and custom CAs.
 */
export function tlsCertificateErrorMessage(prefix: string, err: unknown): string {
  const detail = err instanceof Error && err.message ? ` (${err.message})` : "";
  return (
    `${prefix}: SSL/TLS certificate error${detail}. ` +
    "If you are behind a proxy or using a custom CA, set the NODE_EXTRA_CA_CERTS environment variable to the path of your CA certificate."
  );
}

function isPrematureCloseError(err: unknown): boolean {
  for (const candidate of [err, (err as { original?: unknown } | undefined)?.original]) {
    if (!candidate) {
      continue;
    }
    const e = candidate as { code?: string; errno?: string; message?: string };
    const code = e.code || e.errno;
    const message = typeof e.message === "string" ? e.message : "";
    if (
      code === "ERR_STREAM_PREMATURE_CLOSE" ||
      code === "ECONNRESET" ||
      /premature close/i.test(message) ||
      /socket hang up/i.test(message)
    ) {
      return true;
    }
  }
  return false;
}

export type ClientOptions = {
  urlPrefix: string;
  apiVersion?: string;
  auth?: boolean;
  ignoreQuotaProject?: boolean;
};

interface FetchOptions extends RequestInit {
  dispatcher?: ProxyAgent;
  duplex?: "half";
  agent?: http.Agent | https.Agent | ((parsedUrl: URL) => http.Agent | https.Agent);
}

export class Client {
  constructor(private opts: ClientOptions) {
    if (this.opts.auth === undefined) {
      this.opts.auth = true;
    }
    if (this.opts.urlPrefix.endsWith("/")) {
      this.opts.urlPrefix = this.opts.urlPrefix.substring(0, this.opts.urlPrefix.length - 1);
    }
  }

  get<ResT>(path: string, options: ClientVerbOptions = {}): Promise<ClientResponse<ResT>> {
    const reqOptions: ClientRequestOptions<unknown> = Object.assign(options, {
      method: "GET",
      path,
    });
    return this.request<unknown, ResT>(reqOptions);
  }

  post<ReqT, ResT>(
    path: string,
    json?: ReqT,
    options: ClientVerbOptions = {},
  ): Promise<ClientResponse<ResT>> {
    const reqOptions: ClientRequestOptions<ReqT> = Object.assign(options, {
      method: "POST",
      path,
      body: json,
    });
    return this.request<ReqT, ResT>(reqOptions);
  }

  patch<ReqT, ResT>(
    path: string,
    json?: ReqT,
    options: ClientVerbOptions = {},
  ): Promise<ClientResponse<ResT>> {
    const reqOptions: ClientRequestOptions<ReqT> = Object.assign(options, {
      method: "PATCH",
      path,
      body: json,
    });
    return this.request<ReqT, ResT>(reqOptions);
  }

  put<ReqT, ResT>(
    path: string,
    json?: ReqT,
    options: ClientVerbOptions = {},
  ): Promise<ClientResponse<ResT>> {
    const reqOptions: ClientRequestOptions<ReqT> = Object.assign(options, {
      method: "PUT",
      path,
      body: json,
    });
    return this.request<ReqT, ResT>(reqOptions);
  }

  delete<ResT>(path: string, options: ClientVerbOptions = {}): Promise<ClientResponse<ResT>> {
    const reqOptions: ClientRequestOptions<unknown> = Object.assign(options, {
      method: "DELETE",
      path,
    });
    return this.request<unknown, ResT>(reqOptions);
  }

  options<ResT>(path: string, options: ClientVerbOptions = {}): Promise<ClientResponse<ResT>> {
    const reqOptions: ClientRequestOptions<unknown> = Object.assign(options, {
      method: "OPTIONS",
      path,
    });
    return this.request<unknown, ResT>(reqOptions);
  }
  /**
   * Makes a request as specified by the options.
   * By default, this will:
   *   - use content-type: application/json
   *   - assume the HTTP GET method
   *
   * @example
   * const res = apiv2.request<ResourceType>({
   *   method: "POST",
   *   path: "/some/resource",
   *   queryParams: { updateMask: "key" },
   *   json: { name: "resource-name", key: "updated-value" }
   * });
   * // typeof res.body === ResourceType
   * @param reqOptions request options.
   * @return the response.
   */
  async request<ReqT, ResT>(reqOptions: ClientRequestOptions<ReqT>): Promise<ClientResponse<ResT>> {
    // All requests default to JSON content types.
    if (!reqOptions.responseType) {
      reqOptions.responseType = "json";
    }

    // TODO(bkendall): stream + !resolveOnHTTPError makes for difficult handling.
    //   Figure out if there's a better way to handle streamed >=400 responses.
    if (reqOptions.responseType === "stream" && !reqOptions.resolveOnHTTPError) {
      throw new FirebaseError(
        "apiv2 will not handle HTTP errors while streaming and you must set `resolveOnHTTPError` and check for res.status >= 400 on your own",
        { exit: 2 },
      );
    }

    let internalReqOptions: InternalClientRequestOptions<ReqT> = Object.assign(reqOptions, {
      headers: new Headers(reqOptions.headers),
    });

    internalReqOptions = this.addRequestHeaders(internalReqOptions);

    if (this.opts.auth) {
      internalReqOptions = await this.addAuthHeader(internalReqOptions);
    }
    try {
      return await this.doRequest<ReqT, ResT>(internalReqOptions);
    } catch (thrown: any) {
      const originalErrorMessage = thrown.original?.message || thrown.message || "";
      if (originalErrorMessage.includes(CLI_OAUTH_PROJECT_NUMBER)) {
        // Error messages mentioning the CLI's OAuth project number should not be shared with end users,
        // since they will never be actionable for them. If we do display them, support gets a bunch of tickets asking for quota
        // increases on the wrong project.
        throw new FirebaseError(
          "An Internal error has occurred. Please try again in a few minutes. If this error persists, please open an issue at https://github.com/firebase/firebase-tools",
          { original: thrown },
        );
      }

      if (thrown instanceof FirebaseError) {
        throw thrown;
      }
      // Though it should never happen in practice, a non-Error type can be thrown
      let err: Error;
      if (thrown instanceof Error) {
        err = thrown;
      } else {
        err = new Error(thrown);
      }
      throw new FirebaseError(`Failed to make request: ${err.message}`, { original: err });
    }
  }

  private addRequestHeaders<T>(
    reqOptions: InternalClientRequestOptions<T>,
  ): InternalClientRequestOptions<T> {
    if (!reqOptions.headers) {
      reqOptions.headers = new Headers();
    }
    for (const [h, v] of Object.entries(standardHeaders())) {
      if (!reqOptions.headers.has(h)) {
        reqOptions.headers.set(h, v);
      }
    }
    if (!reqOptions.headers.has("Content-Type")) {
      if (reqOptions.responseType === "json") {
        reqOptions.headers.set("Content-Type", "application/json");
      }
    }
    const ignoreQuotaProject = reqOptions.ignoreQuotaProject ?? this.opts.ignoreQuotaProject;
    if (!ignoreQuotaProject) {
      const candidateQuotaProject = reqOptions.defaultQuotaProject || defaultQuotaProject;
      if (process.env.GOOGLE_CLOUD_QUOTA_PROJECT && process.env.GOOGLE_CLOUD_QUOTA_PROJECT !== "") {
        reqOptions.headers.set(GOOG_USER_PROJECT_HEADER, process.env.GOOGLE_CLOUD_QUOTA_PROJECT);
      } else if (
        this.opts.auth &&
        !isLocalInsecureRequest(this.opts.urlPrefix) &&
        candidateQuotaProject &&
        !deniedQuotaProjects.has(candidateQuotaProject) &&
        !reqOptions.headers.has(GOOG_USER_PROJECT_HEADER)
      ) {
        reqOptions.headers.set(GOOG_USER_PROJECT_HEADER, candidateQuotaProject);
        reqOptions.usedDefaultQuotaProject = candidateQuotaProject;
      }
    }
    return reqOptions;
  }

  private async addAuthHeader<T>(
    reqOptions: InternalClientRequestOptions<T>,
  ): Promise<InternalClientRequestOptions<T>> {
    if (!reqOptions.headers) {
      reqOptions.headers = new Headers();
    }
    let token: string;
    if (isLocalInsecureRequest(this.opts.urlPrefix)) {
      token = "owner";
    } else {
      token = await getAccessToken();
    }
    reqOptions.headers.set("Authorization", `Bearer ${token}`);
    return reqOptions;
  }

  private requestURL(options: InternalClientRequestOptions<unknown>): string {
    const versionPath = this.opts.apiVersion ? `/${this.opts.apiVersion}` : "";
    return `${this.opts.urlPrefix}${versionPath}${options.path}`;
  }

  private async doRequest<ReqT, ResT>(
    options: InternalClientRequestOptions<ReqT>,
  ): Promise<ClientResponse<ResT>> {
    if (!options.path.startsWith("/")) {
      options.path = "/" + options.path;
    }

    let fetchURL = this.requestURL(options);
    if (options.queryParams) {
      if (!(options.queryParams instanceof URLSearchParams)) {
        const sp = new URLSearchParams();
        for (const key of Object.keys(options.queryParams)) {
          const value = options.queryParams[key];
          sp.append(key, `${value}`);
        }
        options.queryParams = sp;
      }
      const queryString = options.queryParams.toString();
      if (queryString) {
        fetchURL += `?${queryString}`;
      }
    }
    const loggedURL = options.skipLog?.queryParams ? this.requestURL(options) : fetchURL;

    const fetchOptions: FetchOptions = {
      headers: options.headers,
      method: options.method,
      redirect: options.redirect,
    };

    // NO_PROXY is checked once, for the request URL: a redirect to another
    // host reuses this choice. EnvHttpProxyAgent would check every hop, but
    // undici 6 prints an "experimental" warning for it on each proxied run.
    const proxyURI = proxyURIForURL(new URL(fetchURL));
    if (proxyURI) {
      fetchOptions.dispatcher = new ProxyAgent({ uri: proxyURI });
    }

    if (options.signal) {
      fetchOptions.signal = options.signal;
    }

    let reqTimeout: NodeJS.Timeout | undefined;
    if (options.timeout) {
      const controller = new AbortController();
      reqTimeout = setTimeout(() => {
        controller.abort();
      }, options.timeout);
      fetchOptions.signal = controller.signal;
    }

    // A request can only be safely retried if its body can be sent again.
    // FormData is a single-use stream, so serialize it to a Buffer up front (the
    // CLI only sends small string forms this way, e.g. the OAuth token request).
    // Raw streams cannot be replayed and therefore disable the keep-alive retry.
    let bodyReplayable = true;
    if (typeof options.body === "string" || Buffer.isBuffer(options.body)) {
      fetchOptions.body = options.body as any;
    } else if (options.body instanceof FormData) {
      fetchOptions.body = options.body.getBuffer() as any;
    } else if (isStream(options.body)) {
      fetchOptions.body = options.body as any;
      fetchOptions.duplex = "half";
      bodyReplayable = false;
    } else if (options.body !== undefined) {
      fetchOptions.body = JSON.stringify(options.body);
    }

    // TODO(bkendall): Refactor this to use Throttler _or_ refactor Throttle to use `retry`.
    const operationOptions: retry.OperationOptions = {
      retries: options.retryCodes?.length ? 1 : 2,
      minTimeout: 1 * 1000,
      maxTimeout: 5 * 1000,
    };
    if (typeof options.retries === "number") {
      operationOptions.retries = options.retries;
    }
    if (typeof options.retryMinTimeout === "number") {
      operationOptions.minTimeout = options.retryMinTimeout;
    }
    if (typeof options.retryMaxTimeout === "number") {
      operationOptions.maxTimeout = options.retryMaxTimeout;
    }
    const operation = retry.operation(operationOptions);

    // Tracks whether we've already downgraded this request to a non-keep-alive
    // connection in response to a "Premature close" error (retried at most once).
    let disabledKeepAlive = false;

    return await new Promise<ClientResponse<ResT>>((resolve, reject) => {
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      operation.attempt(async (currentAttempt): Promise<void> => {
        let res: Response;
        let body: ResT;
        try {
          if (currentAttempt > 1) {
            logger.debug(
              `*** [apiv2] Attempting the request again. Attempt number ${currentAttempt}`,
            );
          }
          this.logRequest(options);
          try {
            if (options.compress === false) {
              const undiciOptions: any = {
                method: fetchOptions.method,
                headers: {},
                decompress: false,
              };
              if (fetchOptions.dispatcher) {
                undiciOptions.dispatcher = fetchOptions.dispatcher;
              }
              if (fetchOptions.signal) {
                undiciOptions.signal = fetchOptions.signal;
              }
              if (fetchOptions.body) {
                undiciOptions.body = fetchOptions.body;
              }
              if (fetchOptions.headers) {
                for (const [key, value] of (fetchOptions.headers as any).entries()) {
                  undiciOptions.headers[key] = value;
                }
              }
              const undiciRes = await request(fetchURL, undiciOptions);
              res = new UndiciResponseCompat(undiciRes) as any;
            } else {
              res = await fetch(fetchURL, fetchOptions);
            }
          } catch (thrown: any) {
            const err =
              thrown && typeof thrown === "object" && thrown.cause instanceof Error
                ? thrown.cause
                : thrown instanceof Error
                  ? thrown
                  : new Error(thrown);
            const loggedOptions = options.skipLog?.body
              ? { ...fetchOptions, body: "[omitted]" }
              : fetchOptions;
            logger.debug(
              `*** [apiv2] error from fetch(${loggedURL}, ${JSON.stringify(loggedOptions)}): ${err}`,
            );
            const isAbortError = err.name.includes("AbortError");
            if (isAbortError) {
              throw new FirebaseError(`Timeout reached making request to ${loggedURL}`, {
                original: err,
              });
            }
            if (isTlsCertificateError(err)) {
              throw new FirebaseError(
                tlsCertificateErrorMessage(`Failed to make request to ${loggedURL}`, err),
                { original: err },
              );
            }
            throw new FirebaseError(`Failed to make request to ${loggedURL}`, { original: err });
          } finally {
            // If we succeed or failed, clear the timeout.
            if (reqTimeout) {
              clearTimeout(reqTimeout);
            }
          }

          if (options.responseType === "json") {
            const text = await res.text();
            // Some responses, such as 204 and occasionally 202s don't have
            // any content. We can't just rely on response code (202 may have conent)
            // and unfortuantely res.length is unreliable (many requests return zero).
            if (!text.length) {
              body = undefined as unknown as ResT;
            } else {
              try {
                body = JSON.parse(text) as ResT;
              } catch (err: unknown) {
                // JSON-parse errors are useless. Log the response for better debugging.
                this.logResponse(res, text, options);
                throw new FirebaseError(`Unable to parse JSON: ${err}`);
              }
            }
          } else if (options.responseType === "xml") {
            body = (await res.text()) as unknown as ResT;
          } else if (options.responseType === "stream") {
            if (res.body) {
              if (typeof (res.body as any).getReader === "function") {
                body = Readable.fromWeb(res.body as any) as unknown as ResT;
              } else {
                body = res.body as unknown as ResT;
              }
            } else {
              const emptyStream = new Readable();
              emptyStream.push(null);
              body = emptyStream as unknown as ResT;
            }
          } else {
            throw new FirebaseError(`Unable to interpret response. Please set responseType.`, {
              exit: 2,
            });
          }
        } catch (err: unknown) {
          // Work around a node-fetch/Node.js keep-alive bug that surfaces as a
          // "Premature close" error: retry the request once without keep-alive.
          if (!disabledKeepAlive && bodyReplayable && !proxyURI && isPrematureCloseError(err)) {
            disabledKeepAlive = true;
            fetchOptions.agent = noKeepAliveAgent;
            // Use a fresh Headers instance so we don't mutate the shared options.
            const closeHeaders = new Headers(fetchOptions.headers);
            closeHeaders.set("Connection", "close");
            fetchOptions.headers = closeHeaders;
            logger.debug(
              `*** [apiv2] retrying ${loggedURL} without keep-alive after a premature close error`,
            );
            if (operation.retry(err instanceof Error ? err : new Error(`${err}`))) {
              return;
            }
          }
          return err instanceof FirebaseError ? reject(err) : reject(new FirebaseError(`${err}`));
        }

        this.logResponse(res, body, options);

        if (res.status >= 400) {
          if (options.usedDefaultQuotaProject && isUserProjectDeniedError(res.status, body)) {
            const deniedProject = options.usedDefaultQuotaProject;
            deniedQuotaProjects.add(deniedProject);
            if (bodyReplayable) {
              logger.debug(
                `*** [apiv2] ${GOOG_USER_PROJECT_HEADER} (${deniedProject}) was denied ` +
                  `(missing serviceusage.services.use); retrying without ${GOOG_USER_PROJECT_HEADER} ` +
                  `and omitting it for subsequent requests in this session.`,
              );
              const retryHeaders = new Headers(options.headers);
              retryHeaders.delete(GOOG_USER_PROJECT_HEADER);
              return resolve(
                this.doRequest<ReqT, ResT>({
                  ...options,
                  headers: retryHeaders,
                  usedDefaultQuotaProject: undefined,
                }),
              );
            }
          }
          if (res.status === 401 && this.opts.auth) {
            // If we get a 401, access token is expired or otherwise invalid.
            // Throw it away and get a new one. We check for validity before using
            // tokens, so this should not happen.
            logger.debug(
              "Got a 401 Unauthenticated error for a call that required authentication. Refreshing tokens.",
            );
            setAccessToken();
            setAccessToken(await getAccessToken());
          }
          if (options.retryCodes?.includes(res.status)) {
            const err = responseToError({ statusCode: res.status }, body, loggedURL) || undefined;
            if (operation.retry(err)) {
              return;
            }
          }
          if (!options.resolveOnHTTPError) {
            return reject(responseToError({ statusCode: res.status }, body, loggedURL));
          }
        }

        resolve({
          status: res.status,
          response: res,
          body,
        });
      });
    });
  }

  private logRequest(options: InternalClientRequestOptions<unknown>): void {
    let queryParamsLog = "[none]";
    if (options.queryParams) {
      queryParamsLog = "[omitted]";
      if (!options.skipLog?.queryParams) {
        queryParamsLog =
          options.queryParams instanceof URLSearchParams
            ? options.queryParams.toString()
            : JSON.stringify(options.queryParams);
      }
    }
    const logURL = this.requestURL(options);
    logger.debug(`>>> [apiv2][query] ${options.method} ${logURL} ${queryParamsLog}`);
    const headers = options.headers;
    if (headers && (headers.has(GOOG_QUOTA_USER_HEADER) || headers.has(GOOG_USER_PROJECT_HEADER))) {
      const userHeader = headers.has(GOOG_QUOTA_USER_HEADER)
        ? `${GOOG_QUOTA_USER_HEADER}=${headers.get(GOOG_QUOTA_USER_HEADER)}`
        : "";
      const projectHeader = headers.has(GOOG_USER_PROJECT_HEADER)
        ? `${GOOG_USER_PROJECT_HEADER}=${headers.get(GOOG_USER_PROJECT_HEADER)}`
        : "";
      logger.debug(
        `>>> [apiv2][(partial)header] ${options.method} ${logURL} ${userHeader} ${projectHeader}`,
      );
    }
    if (options.body !== undefined) {
      let logBody = "[omitted]";
      if (!options.skipLog?.body) {
        logBody = bodyToString(options.body);
      }
      logger.debug(`>>> [apiv2][body] ${options.method} ${logURL} ${logBody}`);
    }
  }

  private logResponse(
    res: Response,
    body: unknown,
    options: InternalClientRequestOptions<unknown>,
  ): void {
    const logURL = this.requestURL(options);
    logger.debug(`<<< [apiv2][status] ${options.method} ${logURL} ${res.status}`);
    let logBody = "[omitted]";
    if (!options.skipLog?.resBody) {
      logBody = bodyToString(body);
    }
    logger.debug(`<<< [apiv2][body] ${options.method} ${logURL} ${logBody}`);
  }
}

function isLocalInsecureRequest(urlPrefix: string): boolean {
  const u = new URL(urlPrefix);
  return u.protocol === "http:";
}

class UndiciResponseCompat {
  readonly status: number;
  readonly headers: Headers;
  readonly body: any;
  readonly ok: boolean;

  constructor(undiciRes: Dispatcher.ResponseData) {
    this.status = undiciRes.statusCode;
    this.ok = undiciRes.statusCode >= 200 && undiciRes.statusCode < 300;
    this.headers = new Headers();
    for (const [key, value] of Object.entries(undiciRes.headers)) {
      if (Array.isArray(value)) {
        for (const v of value) {
          this.headers.append(key, v);
        }
      } else if (value !== undefined) {
        this.headers.set(key, String(value));
      }
    }
    this.body = undiciRes.body;
  }

  async text(): Promise<string> {
    if (!this.body) {
      return "";
    }
    return streamToString(this.body);
  }
}

function bodyToString(body: unknown): string {
  if (isStream(body)) {
    // Don't attempt to read any stream type, in case the caller needs it.
    return "[stream]";
  } else {
    try {
      return JSON.stringify(body);
    } catch (_) {
      return util.inspect(body);
    }
  }
}

function isStream(o: unknown): o is NodeJS.ReadableStream {
  return o instanceof Readable || o instanceof FormData;
}
