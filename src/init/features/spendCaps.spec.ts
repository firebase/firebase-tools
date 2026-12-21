import { expect } from "chai";
import * as sinon from "sinon";

import { Setup } from "..";
import * as billingbudgets from "../../gcp/billingbudgets";
import * as cloudbilling from "../../gcp/cloudbilling";
import * as projects from "../../management/projects";
import { Options } from "../../options";
import * as promptImport from "../../prompt";
import { RC } from "../../rc";
import { Config } from "../../config";
import * as utils from "../../utils";
import { promptSpendCap, SPEND_CAPS_DOCS_URL } from "./spendCaps";

const PROJECT_ID = "test-project";
const PROJECT_NUMBER = "123456789012";
const BILLING_ACCOUNT = "billingAccounts/012345-6789AB-CDEF01";

function makeSetup(overrides: Partial<Setup> = {}): Setup {
  return {
    config: {},
    rcfile: { projects: { default: PROJECT_ID }, targets: {}, etags: {} },
    instructions: [],
    projectId: PROJECT_ID,
    projectNumber: PROJECT_NUMBER,
    ...overrides,
  };
}

function makeOptions(nonInteractive = false): Options {
  return {
    cwd: "",
    configPath: "",
    only: "",
    except: "",
    filteredTargets: [],
    force: false,
    nonInteractive,
    debug: false,
    config: new Config("{}", {}),
    rc: new RC(),
  };
}

describe("spendCaps", () => {
  let getProjectBillingInfoStub: sinon.SinonStub;
  let getBillingAccountStub: sinon.SinonStub;
  let getFirebaseProjectStub: sinon.SinonStub;
  let listBudgetsStub: sinon.SinonStub;
  let createSpendCapStub: sinon.SinonStub;
  let confirmStub: sinon.SinonStub;
  let inputStub: sinon.SinonStub;
  let logBulletStub: sinon.SinonStub;
  let logSuccessStub: sinon.SinonStub;
  let logWarningStub: sinon.SinonStub;
  let prevNonInteractive: boolean;

  beforeEach(() => {
    prevNonInteractive = promptImport.isNonInteractive();
    promptImport.setNonInteractive(false);
    getProjectBillingInfoStub = sinon.stub(cloudbilling, "getProjectBillingInfo");
    getBillingAccountStub = sinon.stub(cloudbilling, "getBillingAccount");
    getFirebaseProjectStub = sinon.stub(projects, "getFirebaseProject");
    listBudgetsStub = sinon.stub(billingbudgets, "listBudgets");
    createSpendCapStub = sinon.stub(billingbudgets, "createSpendCap");
    confirmStub = sinon.stub(promptImport, "confirm").throws("Unexpected confirm call");
    inputStub = sinon.stub(promptImport, "input").throws("Unexpected input call");
    logBulletStub = sinon.stub(utils, "logLabeledBullet");
    logSuccessStub = sinon.stub(utils, "logLabeledSuccess");
    logWarningStub = sinon.stub(utils, "logLabeledWarning");
  });

  afterEach(() => {
    promptImport.setNonInteractive(prevNonInteractive);
    sinon.restore();
  });

  it("skips when no projectId is configured or project is a demo project", async () => {
    await promptSpendCap({
      setup: makeSetup({ projectId: undefined, rcfile: { projects: {}, targets: {}, etags: {} } }),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS,
      serviceName: "Cloud Run functions (Functions)",
      serviceLabel: "Cloud Functions",
      logPrefix: "functions",
    });

    await promptSpendCap({
      setup: makeSetup({
        projectId: "demo-test",
        rcfile: { projects: {}, targets: {}, etags: {} },
      }),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS,
      serviceName: "Cloud Run functions (Functions)",
      serviceLabel: "Cloud Functions",
      logPrefix: "functions",
    });

    expect(getProjectBillingInfoStub).to.not.have.been.called;
  });

  it("logs docs link when billing is not enabled", async () => {
    getProjectBillingInfoStub.resolves({ billingEnabled: false });

    await promptSpendCap({
      setup: makeSetup(),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS,
      serviceName: "Cloud Run functions (Functions)",
      serviceLabel: "Cloud Functions",
      logPrefix: "functions",
    });

    expect(listBudgetsStub).to.not.have.been.called;
    expect(logBulletStub).to.have.been.calledOnce;
    expect(logBulletStub.firstCall.args[1]).to.include(SPEND_CAPS_DOCS_URL);
  });

  it("logs the existing spend cap limit when configured", async () => {
    getProjectBillingInfoStub.resolves({
      billingEnabled: true,
      billingAccountName: BILLING_ACCOUNT,
    });
    listBudgetsStub.resolves([
      {
        name: `${BILLING_ACCOUNT}/budgets/1`,
        budgetFilter: {
          projects: [`projects/${PROJECT_NUMBER}`],
          services: [`services/${billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS}`],
        },
        amount: { specifiedAmount: { units: "50", nanos: 0, currencyCode: "USD" } },
        spendCap: { inputState: "CONFIGURED", outputState: "CONFIGURED" },
      },
    ]);

    await promptSpendCap({
      setup: makeSetup(),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS,
      serviceName: "Cloud Run functions (Functions)",
      serviceLabel: "Cloud Functions",
      logPrefix: "functions",
    });

    expect(logSuccessStub).to.have.been.calledOnce;
    expect(logSuccessStub.firstCall.args[1]).to.include("50 USD");
    expect(logSuccessStub.firstCall.args[1]).to.include("already configured");
  });

  it("warns when the existing spend cap is enforced", async () => {
    getProjectBillingInfoStub.resolves({
      billingEnabled: true,
      billingAccountName: BILLING_ACCOUNT,
    });
    listBudgetsStub.resolves([
      {
        name: `${BILLING_ACCOUNT}/budgets/1`,
        budgetFilter: {
          projects: [`projects/${PROJECT_NUMBER}`],
          services: [`services/${billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN}`],
        },
        amount: { specifiedAmount: { units: "100", nanos: 0, currencyCode: "USD" } },
        spendCap: { inputState: "CONFIGURED", outputState: "ENFORCED" },
      },
    ]);

    await promptSpendCap({
      setup: makeSetup(),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN,
      serviceName: "Cloud Run (App Hosting)",
      serviceLabel: "App Hosting",
      logPrefix: "apphosting",
    });

    expect(logWarningStub).to.have.been.calledOnce;
    expect(logWarningStub.firstCall.args[1]).to.include("ENFORCED");
    expect(logWarningStub.firstCall.args[1]).to.include("100 USD");
  });

  it("logs guidance without creating a cap when an alerts-only budget shares the same scope", async () => {
    getProjectBillingInfoStub.resolves({
      billingEnabled: true,
      billingAccountName: BILLING_ACCOUNT,
    });
    listBudgetsStub.resolves([
      {
        name: `${BILLING_ACCOUNT}/budgets/alert-1`,
        budgetFilter: {
          projects: [`projects/${PROJECT_NUMBER}`],
          services: [`services/${billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN}`],
        },
        amount: { specifiedAmount: { units: "75", nanos: 0, currencyCode: "USD" } },
      },
    ]);

    await promptSpendCap({
      setup: makeSetup(),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN,
      serviceName: "Cloud Run (App Hosting)",
      serviceLabel: "App Hosting",
      logPrefix: "apphosting",
    });

    expect(logBulletStub).to.have.been.calledOnce;
    expect(logBulletStub.firstCall.args[1]).to.include("alerts-only budget");
    expect(logBulletStub.firstCall.args[1]).to.include("75 USD");
  });

  it("prints console and docs links in non-interactive mode without prompting", async () => {
    getProjectBillingInfoStub.resolves({
      billingEnabled: true,
      billingAccountName: BILLING_ACCOUNT,
    });
    listBudgetsStub.resolves([]);

    await promptSpendCap({
      setup: makeSetup(),
      options: makeOptions(true),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN,
      serviceName: "Cloud Run (App Hosting)",
      serviceLabel: "App Hosting",
      logPrefix: "apphosting",
    });

    expect(logBulletStub).to.have.been.calledOnce;
    expect(logBulletStub.firstCall.args[1]).to.include(SPEND_CAPS_DOCS_URL);
    expect(logBulletStub.firstCall.args[1]).to.include(
      `https://console.firebase.google.com/project/${PROJECT_ID}/usage/details`,
    );
  });

  it("skips creation when the user declines the spend cap prompt", async () => {
    getProjectBillingInfoStub.resolves({
      billingEnabled: true,
      billingAccountName: BILLING_ACCOUNT,
    });
    listBudgetsStub.resolves([]);
    confirmStub.resolves(false);

    await promptSpendCap({
      setup: makeSetup(),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS,
      serviceName: "Cloud Run functions (Functions)",
      serviceLabel: "Cloud Functions",
      logPrefix: "functions",
    });

    expect(confirmStub).to.have.been.calledOnce;
    expect(createSpendCapStub).to.not.have.been.called;
    expect(logBulletStub.lastCall.args[1]).to.include(
      `https://console.firebase.google.com/project/${PROJECT_ID}/usage/details`,
    );
  });

  it("creates a spend cap when the user confirms and enters an amount", async () => {
    getProjectBillingInfoStub.resolves({
      billingEnabled: true,
      billingAccountName: BILLING_ACCOUNT,
    });
    getFirebaseProjectStub.resolves({ projectId: PROJECT_ID, projectNumber: PROJECT_NUMBER });
    listBudgetsStub.resolves([]);
    confirmStub.resolves(true);
    getBillingAccountStub.resolves({
      name: BILLING_ACCOUNT,
      open: "true",
      displayName: "Main Billing",
      masterBillingAccount: "",
      currencyCode: "USD",
    });
    inputStub.resolves("50.25");
    createSpendCapStub.resolves({
      name: `${BILLING_ACCOUNT}/budgets/new-cap`,
      amount: { specifiedAmount: { units: "50", nanos: 250000000, currencyCode: "USD" } },
      spendCap: { inputState: "CONFIGURED", outputState: "CONFIGURED" },
    });

    await promptSpendCap({
      setup: makeSetup({ projectNumber: undefined }),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN,
      serviceName: "Cloud Run (App Hosting)",
      serviceLabel: "App Hosting",
      logPrefix: "apphosting",
    });

    expect(getFirebaseProjectStub).to.have.been.calledOnceWithExactly(PROJECT_ID);
    expect(createSpendCapStub).to.have.been.calledOnceWithExactly({
      billingAccountName: BILLING_ACCOUNT,
      projectId: PROJECT_ID,
      projectNumber: PROJECT_NUMBER,
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN,
      serviceLabel: "App Hosting",
      units: "50",
      nanos: 250000000,
      currencyCode: "USD",
    });
    expect(logSuccessStub).to.have.been.calledOnce;
    expect(logSuccessStub.firstCall.args[1]).to.include("50.25 USD");
  });

  it("still creates a spend cap without currencyCode if billing account metadata is unreadable", async () => {
    getProjectBillingInfoStub.resolves({
      billingEnabled: true,
      billingAccountName: BILLING_ACCOUNT,
    });
    listBudgetsStub.resolves([]);
    confirmStub.resolves(true);
    getBillingAccountStub.rejects(new Error("Permission denied"));
    inputStub.resolves("30");
    createSpendCapStub.resolves({
      name: `${BILLING_ACCOUNT}/budgets/new-cap`,
      amount: { specifiedAmount: { units: "30", nanos: 0, currencyCode: "EUR" } },
      spendCap: { inputState: "CONFIGURED", outputState: "CONFIGURED" },
    });

    await promptSpendCap({
      setup: makeSetup(),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS,
      serviceName: "Cloud Run functions (Functions)",
      serviceLabel: "Cloud Functions",
      logPrefix: "functions",
    });

    expect(createSpendCapStub).to.have.been.calledOnceWithExactly({
      billingAccountName: BILLING_ACCOUNT,
      projectId: PROJECT_ID,
      projectNumber: PROJECT_NUMBER,
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS,
      serviceLabel: "Cloud Functions",
      units: "30",
      nanos: 0,
      currencyCode: undefined,
    });
    expect(logSuccessStub.firstCall.args[1]).to.include("30 EUR");
  });

  it("falls back gracefully without throwing when listing or creating budgets fails", async () => {
    getProjectBillingInfoStub.resolves({
      billingEnabled: true,
      billingAccountName: BILLING_ACCOUNT,
    });
    listBudgetsStub.rejects(new Error("PERMISSION_DENIED"));

    await promptSpendCap({
      setup: makeSetup(),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS,
      serviceName: "Cloud Run functions (Functions)",
      serviceLabel: "Cloud Functions",
      logPrefix: "functions",
    });

    expect(logBulletStub).to.have.been.calledOnce;
    expect(logBulletStub.firstCall.args[1]).to.include(SPEND_CAPS_DOCS_URL);

    logBulletStub.resetHistory();
    listBudgetsStub.resolves([]);
    confirmStub.resolves(true);
    getBillingAccountStub.resolves({
      name: BILLING_ACCOUNT,
      open: "true",
      displayName: "Main Billing",
      masterBillingAccount: "",
      currencyCode: "USD",
    });
    inputStub.resolves("40");
    createSpendCapStub.rejects(new Error("Missing billing.budgets.configureSpendCap"));

    await promptSpendCap({
      setup: makeSetup(),
      options: makeOptions(),
      serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS,
      serviceName: "Cloud Run functions (Functions)",
      serviceLabel: "Cloud Functions",
      logPrefix: "functions",
    });

    expect(logWarningStub).to.have.been.calledOnce;
    expect(logWarningStub.firstCall.args[1]).to.include(SPEND_CAPS_DOCS_URL);
  });
});
