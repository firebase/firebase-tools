import { expect } from "chai";
import * as sinon from "sinon";

import { command } from "./appcheck-services-get";
import * as api from "../appcheck/api";
import * as projectUtils from "../projectUtils";
import * as utils from "../utils";
import { logger } from "../logger";
import { aiLogicNotEnforcedWarning } from "../appcheck/services";
import { Service } from "../appcheck/types";

const PROJECT_NUMBER = "1234567890";

describe("appcheck:services:get", () => {
  const originalBefores = command["befores"];
  let getServiceStub: sinon.SinonStub;
  let logWarningStub: sinon.SinonStub;

  beforeEach(() => {
    command["befores"] = []; // bypass auth hook, befores is private
    sinon.stub(projectUtils, "needProjectNumber").resolves(PROJECT_NUMBER);
    sinon.stub(logger, "info");
    logWarningStub = sinon.stub(utils, "logWarning");
    getServiceStub = sinon.stub(api, "getService");
  });

  afterEach(() => {
    command["befores"] = originalBefores;
    sinon.restore();
  });

  it("logs the read deadline warning when Firebase AI Logic is not enforced", async () => {
    const raw: Service = {
      name: `projects/${PROJECT_NUMBER}/services/firebaseml.googleapis.com`,
      enforcementMode: "UNENFORCED",
      etag: "etag-ailogic",
    };
    getServiceStub.resolves(raw);

    const result = await command.runner()("ailogic", { project: "p" });

    expect(result).to.deep.equal(raw);
    expect(logWarningStub).to.have.been.calledOnceWithExactly(aiLogicNotEnforcedWarning());
  });

  it("does not warn when Firebase AI Logic is enforced", async () => {
    getServiceStub.resolves({
      name: `projects/${PROJECT_NUMBER}/services/firebaseml.googleapis.com`,
      enforcementMode: "ENFORCED",
      etag: "etag-ailogic",
    });

    await command.runner()("ailogic", { project: "p" });

    expect(logWarningStub).to.not.have.been.called;
  });
});
