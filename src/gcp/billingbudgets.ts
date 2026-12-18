import { billingBudgetsOrigin } from "../api";
import { Client } from "../apiv2";
import { ensure } from "../ensureApiEnabled";
import * as utils from "../utils";

const API_VERSION = "v1";
const MAX_DISPLAY_NAME_LENGTH = 60;
const PAGE_SIZE = 100;
const SPEND_CAP_THRESHOLD_PERCENTS = [0.5, 0.8, 1.0] as const;

const client = new Client({ urlPrefix: billingBudgetsOrigin(), apiVersion: API_VERSION });

export const SPEND_CAP_SERVICE_IDS = {
  CLOUD_RUN: "152E-C115-5142",
  CLOUD_FUNCTIONS: "29E7-DA93-CA13",
} as const;

export type SpendCapState =
  | "STATE_UNSPECIFIED"
  | "CONFIGURED"
  | "ENFORCED"
  | "AWAITING_NEXT_PERIOD";

export interface Money {
  currencyCode?: string;
  units?: string;
  nanos?: number;
}

export interface BudgetFilter {
  projects?: string[];
  services?: string[];
  creditTypesTreatment?:
    | "CREDIT_TYPES_TREATMENT_UNSPECIFIED"
    | "INCLUDE_ALL_CREDITS"
    | "EXCLUDE_ALL_CREDITS"
    | "INCLUDE_SPECIFIED_CREDITS";
  calendarPeriod?: "CALENDAR_PERIOD_UNSPECIFIED" | "MONTH" | "QUARTER" | "YEAR";
}

export interface ThresholdRule {
  thresholdPercent: number;
  spendBasis?: "BASIS_UNSPECIFIED" | "CURRENT_SPEND" | "FORECASTED_SPEND";
}

export interface NotificationsRule {
  disableDefaultIamRecipients?: boolean;
  enableProjectLevelRecipients?: boolean;
}

export interface SpendCap {
  inputState: SpendCapState;
  outputState?: SpendCapState;
  reconciling?: boolean;
}

export interface Budget {
  name?: string;
  displayName?: string;
  budgetFilter?: BudgetFilter;
  amount: {
    specifiedAmount?: Money;
  };
  thresholdRules?: ThresholdRule[];
  notificationsRule?: NotificationsRule;
  etag?: string;
  ownershipScope?: "OWNERSHIP_SCOPE_UNSPECIFIED" | "ALL_USERS" | "BILLING_ACCOUNT";
  spendCap?: SpendCap;
}

interface ListBudgetsResponse {
  budgets?: Budget[];
  nextPageToken?: string;
}

export interface ListBudgetsOptions {
  billingAccountName: string;
  projectId: string;
  projectNumber?: string;
}

export interface CreateSpendCapOptions {
  billingAccountName: string;
  projectId: string;
  projectNumber: string;
  serviceId: string;
  serviceLabel: string;
  units: string;
  nanos: number;
  currencyCode?: string;
}

function budgetsEndpoint(billingAccountName: string): string {
  const segments = billingAccountName.split("/").filter(Boolean);
  return utils.endpoint([...segments, "budgets"]);
}

/**
 * Lists budgets scoped to a project under the given billing account.
 */
export async function listBudgets(opts: ListBudgetsOptions): Promise<Budget[]> {
  await ensure(opts.projectId, billingBudgetsOrigin(), "billing", true);
  const budgets: Budget[] = [];
  const scope = `projects/${opts.projectNumber || opts.projectId}`;
  let pageToken: string | undefined;

  do {
    const queryParams: Record<string, string> = {
      pageSize: String(PAGE_SIZE),
      scope,
    };
    if (pageToken) {
      queryParams.pageToken = pageToken;
    }
    const res = await client.get<ListBudgetsResponse>(budgetsEndpoint(opts.billingAccountName), {
      queryParams,
      retries: 3,
      retryCodes: [429, 500, 503],
      headers: { "x-goog-user-project": opts.projectId },
    });
    if (res.body.budgets) {
      budgets.push(...res.body.budgets);
    }
    pageToken = res.body.nextPageToken || undefined;
  } while (pageToken);

  return budgets;
}

/**
 * Creates a monthly spend cap budget for a single project and eligible service.
 */
export async function createSpendCap(opts: CreateSpendCapOptions): Promise<Budget> {
  await ensure(opts.projectId, billingBudgetsOrigin(), "billing", true);
  const displayName = `Spend cap: ${opts.serviceLabel} (${opts.projectId})`.slice(
    0,
    MAX_DISPLAY_NAME_LENGTH,
  );
  const specifiedAmount: Money = {
    units: opts.units,
    nanos: opts.nanos,
  };
  if (opts.currencyCode) {
    specifiedAmount.currencyCode = opts.currencyCode;
  }

  const body: Budget = {
    displayName,
    budgetFilter: {
      projects: [`projects/${opts.projectNumber}`],
      services: [`services/${opts.serviceId}`],
      creditTypesTreatment: "EXCLUDE_ALL_CREDITS",
      calendarPeriod: "MONTH",
    },
    amount: {
      specifiedAmount,
    },
    thresholdRules: SPEND_CAP_THRESHOLD_PERCENTS.map((thresholdPercent) => ({
      thresholdPercent,
      spendBasis: "CURRENT_SPEND",
    })),
    notificationsRule: {
      enableProjectLevelRecipients: true,
    },
    ownershipScope: "ALL_USERS",
    spendCap: {
      inputState: "CONFIGURED",
    },
  };

  const res = await client.post<Budget, Budget>(budgetsEndpoint(opts.billingAccountName), body, {
    retryCodes: [429, 500, 503],
    headers: { "x-goog-user-project": opts.projectId },
  });
  return res.body;
}

/**
 * Finds a budget scoped specifically to the given project and single service, preferring spend caps.
 */
export function findMatchingServiceBudget(opts: {
  budgets: readonly Budget[];
  projectId: string;
  projectNumber: string;
  serviceId: string;
}): Budget | undefined {
  const targetService = `services/${opts.serviceId}`;
  const validProjects = new Set([`projects/${opts.projectNumber}`, `projects/${opts.projectId}`]);
  let matchingAlertBudget: Budget | undefined;

  for (const budget of opts.budgets) {
    const projects = budget.budgetFilter?.projects;
    const services = budget.budgetFilter?.services;
    if (!projects || projects.length !== 1 || !validProjects.has(projects[0])) {
      continue;
    }
    if (!services || services.length !== 1 || services[0] !== targetService) {
      continue;
    }
    if (budget.spendCap) {
      return budget;
    }
    matchingAlertBudget ??= budget;
  }

  return matchingAlertBudget;
}

/**
 * Parses a positive decimal currency string into Money `{ units, nanos }`.
 */
export function parseAmountToMoney(raw: string): { units: string; nanos: number } | undefined {
  const trimmed = raw.trim();
  const match = /^(\d+)(?:\.(\d{1,9}))?$/.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const units = match[1].replace(/^0+(?=\d)/, "");
  const fracPart = (match[2] || "").padEnd(9, "0");
  const nanos = Number(fracPart);
  if (units === "0" && nanos === 0) {
    return undefined;
  }
  return { units, nanos };
}

/**
 * Formats a Money object for CLI display (e.g. `50 USD` or `25.50 USD`).
 */
export function formatMoney(money?: Money): string {
  const units = money?.units ?? "0";
  const nanos = money?.nanos ?? 0;
  let amountStr = units;
  if (nanos > 0) {
    const trimmedFrac = String(nanos).padStart(9, "0").replace(/0+$/, "");
    const paddedFrac = trimmedFrac.length === 1 ? `${trimmedFrac}0` : trimmedFrac;
    amountStr = `${units}.${paddedFrac}`;
  }
  return money?.currencyCode ? `${amountStr} ${money.currencyCode}` : amountStr;
}
