import { expect } from "chai";
import * as sinon from "sinon";

import { billingBudgetsOrigin } from "../api";
import * as ensureApiEnabled from "../ensureApiEnabled";
import nock from "../test/helpers/nock";
import * as billingbudgets from "./billingbudgets";

const PROJECT_ID = "test-project";
const PROJECT_NUMBER = "123456789012";
const BILLING_ACCOUNT = "billingAccounts/012345-6789AB-CDEF01";

describe("billingbudgets", () => {
  let ensureStub: sinon.SinonStub;

  beforeEach(() => {
    ensureStub = sinon.stub(ensureApiEnabled, "ensure").resolves();
  });

  afterEach(() => {
    nock.cleanAll();
    sinon.restore();
  });

  describe("listBudgets", () => {
    it("lists all paginated budgets scoped to the project", async () => {
      nock(billingBudgetsOrigin())
        .get(`/v1/${BILLING_ACCOUNT}/budgets`)
        .query({ pageSize: "100", scope: `projects/${PROJECT_NUMBER}` })
        .matchHeader("x-goog-user-project", PROJECT_ID)
        .reply(200, {
          budgets: [{ name: `${BILLING_ACCOUNT}/budgets/b1`, amount: {} }],
          nextPageToken: "page-2",
        });

      nock(billingBudgetsOrigin())
        .get(`/v1/${BILLING_ACCOUNT}/budgets`)
        .query({ pageSize: "100", scope: `projects/${PROJECT_NUMBER}`, pageToken: "page-2" })
        .matchHeader("x-goog-user-project", PROJECT_ID)
        .reply(200, {
          budgets: [{ name: `${BILLING_ACCOUNT}/budgets/b2`, amount: {} }],
        });

      const budgets = await billingbudgets.listBudgets({
        billingAccountName: BILLING_ACCOUNT,
        projectId: PROJECT_ID,
        projectNumber: PROJECT_NUMBER,
      });

      expect(ensureStub).to.have.been.calledOnceWithExactly(
        PROJECT_ID,
        billingBudgetsOrigin(),
        "billing",
        true,
      );
      expect(budgets.map((b) => b.name)).to.deep.equal([
        `${BILLING_ACCOUNT}/budgets/b1`,
        `${BILLING_ACCOUNT}/budgets/b2`,
      ]);
      expect(nock.isDone()).to.be.true;
    });
  });

  describe("createSpendCap", () => {
    it("posts the expected spend cap budget payload", async () => {
      const longProjectId = "very-long-firebase-project-id-exceeding-sixty-characters-total";
      let capturedBody: billingbudgets.Budget | undefined;

      nock(billingBudgetsOrigin())
        .post(`/v1/${BILLING_ACCOUNT}/budgets`, (body: billingbudgets.Budget) => {
          capturedBody = body;
          return true;
        })
        .matchHeader("x-goog-user-project", longProjectId)
        .reply(200, {
          name: `${BILLING_ACCOUNT}/budgets/created-id`,
          amount: { specifiedAmount: { units: "25", nanos: 500000000, currencyCode: "USD" } },
          spendCap: { inputState: "CONFIGURED", outputState: "CONFIGURED" },
        });

      const created = await billingbudgets.createSpendCap({
        billingAccountName: BILLING_ACCOUNT,
        projectId: longProjectId,
        projectNumber: PROJECT_NUMBER,
        serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS,
        serviceLabel: "Cloud Functions",
        units: "25",
        nanos: 500000000,
        currencyCode: "USD",
      });

      expect(created.name).to.equal(`${BILLING_ACCOUNT}/budgets/created-id`);
      expect(capturedBody).to.deep.equal({
        displayName: `Spend cap: Cloud Functions (${longProjectId})`.slice(0, 60),
        budgetFilter: {
          projects: [`projects/${PROJECT_NUMBER}`],
          services: [`services/${billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS}`],
          creditTypesTreatment: "EXCLUDE_ALL_CREDITS",
          calendarPeriod: "MONTH",
        },
        amount: {
          specifiedAmount: {
            units: "25",
            nanos: 500000000,
            currencyCode: "USD",
          },
        },
        thresholdRules: [
          { thresholdPercent: 0.5, spendBasis: "CURRENT_SPEND" },
          { thresholdPercent: 0.8, spendBasis: "CURRENT_SPEND" },
          { thresholdPercent: 1.0, spendBasis: "CURRENT_SPEND" },
        ],
        notificationsRule: {
          enableProjectLevelRecipients: true,
        },
        ownershipScope: "ALL_USERS",
        spendCap: {
          inputState: "CONFIGURED",
        },
      });
      expect(capturedBody?.displayName?.length).to.be.at.most(60);
      expect(nock.isDone()).to.be.true;
    });

    it("omits currencyCode when not provided", async () => {
      let capturedBody: billingbudgets.Budget | undefined;

      nock(billingBudgetsOrigin())
        .post(`/v1/${BILLING_ACCOUNT}/budgets`, (body: billingbudgets.Budget) => {
          capturedBody = body;
          return true;
        })
        .reply(200, {
          name: `${BILLING_ACCOUNT}/budgets/created-id`,
          amount: { specifiedAmount: { units: "50", nanos: 0, currencyCode: "EUR" } },
          spendCap: { inputState: "CONFIGURED", outputState: "CONFIGURED" },
        });

      await billingbudgets.createSpendCap({
        billingAccountName: BILLING_ACCOUNT,
        projectId: PROJECT_ID,
        projectNumber: PROJECT_NUMBER,
        serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN,
        serviceLabel: "App Hosting",
        units: "50",
        nanos: 0,
      });

      expect(capturedBody?.amount.specifiedAmount).to.deep.equal({
        units: "50",
        nanos: 0,
      });
      expect(nock.isDone()).to.be.true;
    });
  });

  describe("findMatchingServiceBudget", () => {
    it("matches single-project single-service spend cap budgets", () => {
      const multiService: billingbudgets.Budget = {
        name: "multi-service",
        budgetFilter: {
          projects: [`projects/${PROJECT_NUMBER}`],
          services: [
            `services/${billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN}`,
            `services/${billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_FUNCTIONS}`,
          ],
        },
        amount: {},
      };
      const alertBudget: billingbudgets.Budget = {
        name: "alert-only",
        budgetFilter: {
          projects: [`projects/${PROJECT_NUMBER}`],
          services: [`services/${billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN}`],
        },
        amount: {},
      };
      const spendCapBudget: billingbudgets.Budget = {
        name: "spend-cap",
        budgetFilter: {
          projects: [`projects/${PROJECT_NUMBER}`],
          services: [`services/${billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN}`],
        },
        amount: {},
        spendCap: { inputState: "CONFIGURED", outputState: "CONFIGURED" },
      };

      const match = billingbudgets.findMatchingServiceBudget({
        budgets: [multiService, alertBudget, spendCapBudget],
        projectId: PROJECT_ID,
        projectNumber: PROJECT_NUMBER,
        serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN,
      });
      expect(match?.name).to.equal("spend-cap");

      const alertMatch = billingbudgets.findMatchingServiceBudget({
        budgets: [multiService, alertBudget],
        projectId: PROJECT_ID,
        projectNumber: PROJECT_NUMBER,
        serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN,
      });
      expect(alertMatch?.name).to.equal("alert-only");

      const noMatch = billingbudgets.findMatchingServiceBudget({
        budgets: [multiService],
        projectId: PROJECT_ID,
        projectNumber: PROJECT_NUMBER,
        serviceId: billingbudgets.SPEND_CAP_SERVICE_IDS.CLOUD_RUN,
      });
      expect(noMatch).to.be.undefined;
    });
  });

  describe("parseAmountToMoney", () => {
    it("parses valid positive decimal amounts without float precision errors", () => {
      expect(billingbudgets.parseAmountToMoney("50")).to.deep.equal({ units: "50", nanos: 0 });
      expect(billingbudgets.parseAmountToMoney(" 025.50 ")).to.deep.equal({
        units: "25",
        nanos: 500000000,
      });
      expect(billingbudgets.parseAmountToMoney("0.01")).to.deep.equal({
        units: "0",
        nanos: 10000000,
      });
    });

    it("rejects zero, negative, and non-numeric inputs", () => {
      expect(billingbudgets.parseAmountToMoney("0")).to.be.undefined;
      expect(billingbudgets.parseAmountToMoney("0.00")).to.be.undefined;
      expect(billingbudgets.parseAmountToMoney("-10")).to.be.undefined;
      expect(billingbudgets.parseAmountToMoney("abc")).to.be.undefined;
      expect(billingbudgets.parseAmountToMoney("")).to.be.undefined;
    });
  });

  describe("formatMoney", () => {
    it("formats Money values consistently", () => {
      expect(billingbudgets.formatMoney({ units: "50", nanos: 0, currencyCode: "USD" })).to.equal(
        "50 USD",
      );
      expect(
        billingbudgets.formatMoney({ units: "25", nanos: 500000000, currencyCode: "USD" }),
      ).to.equal("25.50 USD");
      expect(billingbudgets.formatMoney({ units: "10", nanos: 0 })).to.equal("10");
    });
  });
});
