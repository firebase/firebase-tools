import { URLSearchParams } from "url";
import { expect } from "chai";
import * as sinon from "sinon";

import { command } from "./appcheck-apps-list";
import { ClientResponse } from "../apiv2";
import * as api from "../appcheck/api";
import * as apps from "../management/apps";
import * as projectUtils from "../projectUtils";
import * as utils from "../utils";
import { logger } from "../logger";

const PROJECT_ID = "my-project";
const PROJECT_NUMBER = "1234567890";
const IOS_APP_ID = "1:1234567890:ios:aaa111";
const ANDROID_APP_ID = "1:1234567890:android:bbb222";
const WEB_APP_ID = "1:1234567890:web:ccc333";

function mockResponse<T>(body: T): ClientResponse<T> {
  return { status: 200, response: new Response(), body };
}

function sampleApps(): apps.AppMetadata[] {
  return [
    {
      name: `projects/${PROJECT_ID}/iosApps/${IOS_APP_ID}`,
      projectId: PROJECT_ID,
      appId: IOS_APP_ID,
      platform: apps.AppPlatform.IOS,
      displayName: "iOS App",
    },
    {
      name: `projects/${PROJECT_ID}/androidApps/${ANDROID_APP_ID}`,
      projectId: PROJECT_ID,
      appId: ANDROID_APP_ID,
      platform: apps.AppPlatform.ANDROID,
      displayName: "Android App",
    },
    {
      name: `projects/${PROJECT_ID}/webApps/${WEB_APP_ID}`,
      projectId: PROJECT_ID,
      appId: WEB_APP_ID,
      platform: apps.AppPlatform.WEB,
      displayName: "Web App",
    },
  ];
}

describe("appcheck:apps:list", () => {
  const originalBefores = command["befores"];
  let listFirebaseAppsStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;

  beforeEach(() => {
    command["befores"] = []; // bypass auth hook, befores is private
    sinon.stub(projectUtils, "needProjectId").returns(PROJECT_ID);
    sinon.stub(projectUtils, "needProjectNumber").resolves(PROJECT_NUMBER);
    sinon.stub(utils, "promiseWithSpinner").callsFake(async (action) => action());
    loggerInfoStub = sinon.stub(logger, "info");
    listFirebaseAppsStub = sinon.stub(apps, "listFirebaseApps").resolves(sampleApps());
  });

  afterEach(() => {
    command["befores"] = originalBefores;
    sinon.restore();
  });

  it("returns an empty array without calling batchGetProviderConfigs when the project has no apps", async () => {
    listFirebaseAppsStub.resolves([]);
    const batchGetStub = sinon.stub(api, "batchGetProviderConfigs");

    const rows = await command.runner()({ project: PROJECT_ID });

    expect(rows).to.deep.equal([]);
    expect(batchGetStub).to.not.have.been.called;
    expect(loggerInfoStub).to.have.been.calledOnce;
  });

  it("queries only confirmable providers with platform-filtered app IDs and repeated names query params", async () => {
    const clientGetStub = sinon.stub(api.client, "get").resolves(mockResponse({ configs: [] }));
    const batchGetSpy = sinon.spy(api, "batchGetProviderConfigs");

    await command.runner()({ project: PROJECT_ID });

    expect(batchGetSpy.callCount).to.equal(2);
    expect(batchGetSpy).to.have.been.calledWith(PROJECT_NUMBER, "device-check", [IOS_APP_ID]);
    expect(batchGetSpy).to.have.been.calledWith(PROJECT_NUMBER, "recaptcha-enterprise", [
      IOS_APP_ID,
      ANDROID_APP_ID,
      WEB_APP_ID,
    ]);

    expect(clientGetStub.callCount).to.equal(2);
    const recaptchaCall = clientGetStub
      .getCalls()
      .find(
        (c) => c.args[0] === `projects/${PROJECT_NUMBER}/apps/-/recaptchaEnterpriseConfig:batchGet`,
      );
    expect(recaptchaCall).to.exist;
    const queryParams = recaptchaCall?.args[1]?.queryParams as URLSearchParams;
    expect(queryParams).to.be.instanceOf(URLSearchParams);
    expect(queryParams.getAll("names")).to.deep.equal([
      `projects/${PROJECT_NUMBER}/apps/${IOS_APP_ID}/recaptchaEnterpriseConfig`,
      `projects/${PROJECT_NUMBER}/apps/${ANDROID_APP_ID}/recaptchaEnterpriseConfig`,
      `projects/${PROJECT_NUMBER}/apps/${WEB_APP_ID}/recaptchaEnterpriseConfig`,
    ]);
  });

  it("renders configured device-check and recaptcha-enterprise providers and logs a caveat note", async () => {
    const batchGetStub = sinon.stub(api, "batchGetProviderConfigs");
    batchGetStub.withArgs(PROJECT_NUMBER, "device-check", [IOS_APP_ID]).resolves([
      {
        name: `projects/${PROJECT_NUMBER}/apps/${IOS_APP_ID}/deviceCheckConfig`,
        keyId: "ABC1234567",
        privateKeySet: true,
        tokenTtl: "3600s",
      },
    ]);
    batchGetStub
      .withArgs(PROJECT_NUMBER, "recaptcha-enterprise", [IOS_APP_ID, ANDROID_APP_ID, WEB_APP_ID])
      .resolves([
        {
          name: `projects/${PROJECT_NUMBER}/apps/${IOS_APP_ID}/recaptchaEnterpriseConfig`,
          tokenTtl: "3600s",
        },
        {
          name: `projects/${PROJECT_NUMBER}/apps/${ANDROID_APP_ID}/recaptchaEnterpriseConfig`,
          tokenTtl: "3600s",
        },
        {
          name: `projects/${PROJECT_NUMBER}/apps/${WEB_APP_ID}/recaptchaEnterpriseConfig`,
          siteKey: "6Lc_web_key",
          tokenTtl: "3600s",
        },
      ]);

    const rows = await command.runner()({ project: PROJECT_ID });

    expect(rows).to.deep.equal([
      {
        appId: IOS_APP_ID,
        platform: "IOS",
        displayName: "iOS App",
        providers: ["device-check"],
      },
      {
        appId: ANDROID_APP_ID,
        platform: "ANDROID",
        displayName: "Android App",
        providers: [],
      },
      {
        appId: WEB_APP_ID,
        platform: "WEB",
        displayName: "Web App",
        providers: ["recaptcha-enterprise"],
      },
    ]);

    expect(loggerInfoStub.callCount).to.equal(2);
    const renderedTable = loggerInfoStub.firstCall.args[0] as string;
    expect(renderedTable).to.include("device-check");
    expect(renderedTable).to.include("recaptcha-enterprise");
    expect(renderedTable).to.include("none confirmed");
    expect(renderedTable).to.not.include("app-attest");
    expect(renderedTable).to.not.include("play-integrity");

    const note = loggerInfoStub.secondCall.args[0] as string;
    expect(note).to.include("appcheck:providers:list --app <appId>");
    expect(note).to.include("App Attest or Play Integrity");
  });
});
