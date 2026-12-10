import { expect } from "chai";
import * as sinon from "sinon";

import { command } from "./appcheck-providers-list";
import * as api from "../appcheck/api";
import * as prompts from "./appcheck-prompts";
import * as projectUtils from "../projectUtils";
import * as utils from "../utils";
import { logger } from "../logger";

const PROJECT_NUMBER = "1234567890";
const IOS_APP_ID = "1:1234567890:ios:abcdef123456";

describe("appcheck:providers:list", () => {
  const originalBefores = command["befores"];
  let getProviderConfigStub: sinon.SinonStub;

  beforeEach(() => {
    command["befores"] = []; // bypass auth hook, befores is private
    sinon.stub(projectUtils, "needProjectNumber").resolves(PROJECT_NUMBER);
    sinon.stub(utils, "promiseWithSpinner").callsFake(async (action) => action());
    sinon.stub(logger, "info");
    sinon
      .stub(prompts, "getOrPromptApp")
      .resolves({ projectId: "my-project", appId: IOS_APP_ID, platform: "IOS" });
    getProviderConfigStub = sinon.stub(api, "getProviderConfig");
  });

  afterEach(() => {
    command["befores"] = originalBefores;
    sinon.restore();
  });

  it("includes platform in returned rows and requires both privateKeySet and keyId for device-check", async () => {
    getProviderConfigStub.withArgs(PROJECT_NUMBER, IOS_APP_ID, "app-attest").resolves({
      tokenTtl: "3600s",
    });
    getProviderConfigStub.withArgs(PROJECT_NUMBER, IOS_APP_ID, "device-check").resolves({
      privateKeySet: true,
      tokenTtl: "3600s",
    });
    getProviderConfigStub.withArgs(PROJECT_NUMBER, IOS_APP_ID, "recaptcha-enterprise").resolves({
      siteKey: "6Lc_test",
      tokenTtl: "3600s",
    });

    const rows = await command.runner()({ project: "p", app: IOS_APP_ID });

    expect(rows).to.deep.equal([
      {
        provider: "app-attest",
        platform: "IOS",
        configured: null,
        tokenTtl: "1h",
        settings: "",
      },
      {
        provider: "device-check",
        platform: "IOS",
        configured: false,
        tokenTtl: "1h",
        settings: "",
      },
      {
        provider: "recaptcha-enterprise",
        platform: "IOS",
        configured: true,
        tokenTtl: "1h",
        settings: "site key: 6Lc_test",
      },
    ]);
  });
});
