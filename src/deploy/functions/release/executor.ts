import { Queue } from "../../../throttler/queue";
import { ThrottlerOptions } from "../../../throttler/throttler";

/**
 * An Executor runs lambdas (which may be async).
 */
export interface Executor {
  run<T>(func: () => Promise<T>, opts?: RunOptions): Promise<T>;
}

export type RetryPredicate = (err: any) => boolean;

export function parseErrorCode(err: any): number {
  return (
    err.status ||
    err.code ||
    err.context?.response?.statusCode ||
    err.original?.code ||
    err.original?.context?.response?.statusCode
  );
}

export function hasErrorCode(...codes: number[]): RetryPredicate {
  return (err: any): boolean => codes.includes(parseErrorCode(err));
}

export const isQuotaExhaustion: RetryPredicate = (err: any): boolean => parseErrorCode(err) === 429;
export const isConflict: RetryPredicate = (err: any): boolean => parseErrorCode(err) === 409;
export const isServiceUnavailable: RetryPredicate = (err: any): boolean =>
  parseErrorCode(err) === 503;

export const isTransientError: RetryPredicate = (err: any): boolean =>
  isQuotaExhaustion(err) || isConflict(err) || isServiceUnavailable(err);

// Matches dynamically provisioned declarative security SAs (firebase-fn-*) and
// GCP per-product service agents (P4SAs, e.g. service-<num>@gcp-sa-*.iam.gserviceaccount.com).
const PROVISIONED_SERVICE_ACCOUNT_REGEX =
  /\b(?:firebase-fn-[0-9]+@|service-[0-9]+@gcp-sa-[a-z0-9-]+\.iam\.gserviceaccount\.com\b)/i;

export const isServiceAccountPropagationError: RetryPredicate = (err: any): boolean => {
  const code = parseErrorCode(err);
  // Newly created service accounts and P4SAs take time to propagate across IAM systems.
  // When downstream services (such as Eventarc trigger creation, Cloud Run service creation,
  // or Cloud Run setIamPolicy) validate the request, an unpropagated service account fails
  // validation and is reported as:
  // - HTTP 400 (INVALID_ARGUMENT: "invalid service account ... provided" or "Service account ... does not exist")
  // - HTTP 403 (PERMISSION_DENIED: "Permission 'iam.serviceaccounts.actAs' denied on service account ... (or it may not exist)")
  // - HTTP 404 (NOT_FOUND: service account not found)
  //
  // To avoid false positives on user typos or real permission errors with custom service accounts,
  // retries are restricted to dynamically provisioned declarative security SAs and GCP P4SAs.
  if (code !== 404 && code !== 400 && code !== 403) {
    return false;
  }
  let message = "";
  try {
    message = [
      err?.message,
      err?.original?.message,
      err?.context?.body?.error?.message,
      err?.original?.context?.body?.error?.message,
      String(err),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
  } catch {
    message = String(err).toLowerCase();
  }
  const hasSa = message.includes("serviceaccount") || message.includes("service account");

  if (!hasSa || !PROVISIONED_SERVICE_ACCOUNT_REGEX.test(message)) {
    return false;
  }

  if (code === 404) {
    return true;
  }

  // Eventarc trigger validation reports an unpropagated service account as HTTP 400
  // ("The request was invalid: invalid service account ... provided"), and Cloud Run
  // setIamPolicy reports an unpropagated P4SA as HTTP 400 ("Service account ... does not exist").
  if (code === 400) {
    return message.includes("invalid service account") || message.includes("does not exist");
  }

  // Cloud Run service validation reports an unpropagated service account as HTTP 403
  // ("Permission 'iam.serviceaccounts.actAs' denied on service account ... (or it may not exist)").
  return message.includes("or it may not exist");
};

export const isCloudRunResourceExhausted: RetryPredicate = (err: any): boolean =>
  parseErrorCode(err) === 8;

export interface RunOptions {
  retryPredicates?: RetryPredicate[];
}

interface Operation {
  func: () => any;
  retryPredicates: RetryPredicate[];
  result?: any;
  error?: any;
}

async function handler(op: Operation): Promise<void> {
  try {
    op.result = await op.func();
  } catch (err: any) {
    // Throw retry functions back to the queue where they will be retried
    // with backoffs.
    const shouldRetry = op.retryPredicates.some((predicate) => predicate(err));
    if (shouldRetry) {
      throw err;
    }
    err.code = parseErrorCode(err);
    op.error = err;
  }
  return;
}

export interface QueueExecutorOptions extends Omit<ThrottlerOptions<Operation, void>, "handler"> {
  defaultRetryPredicates?: RetryPredicate[];
}

/**
 * A QueueExecutor implements the executor interface on top of a throttler queue.
 * Transient errors (429, 409, 503) will be retried within the ThrottlerOptions parameters by default,
 * but all other errors are rethrown unless custom retryPredicates are supplied.
 */
export class QueueExecutor implements Executor {
  private readonly queue: Queue<Operation, void>;
  private readonly defaultRetryPredicates: RetryPredicate[];

  constructor(options: QueueExecutorOptions) {
    const { defaultRetryPredicates, ...throttlerOptions } = options;
    this.defaultRetryPredicates = defaultRetryPredicates || [isTransientError];
    this.queue = new Queue({ ...throttlerOptions, handler });
  }

  async run<T>(func: () => Promise<T>, opts?: RunOptions): Promise<T> {
    const retryPredicates: RetryPredicate[] = opts?.retryPredicates
      ? [...opts.retryPredicates]
      : [...this.defaultRetryPredicates];

    const op: Operation = {
      func,
      retryPredicates,
    };
    await this.queue.run(op);
    if (op.error) {
      throw op.error;
    }
    return op.result as T;
  }
}

/**
 * Inline executors run their functions right away.
 * Useful for testing.
 */
export class InlineExecutor implements Executor {
  run<T>(func: () => Promise<T>): Promise<T> {
    return func();
  }
}
