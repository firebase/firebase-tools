import { expect } from "chai";
import * as sinon from "sinon";

import { command } from "./appcheck-services-list";
import * as api from "../appcheck/api";
import * as projectUtils from "../projectUtils";
import * as utils from "../utils";
import { logger } from "../logger";
import { aiLogicNotEnforcedWarning } from "../appcheck/services";
import { Service } from "../appcheck/types";

const PROJECT_NUMBER = "1234567890";

describe("appcheck:services:list", () => {
  const originalBefores = command["befores"];
  let listServicesStub: sinon.SinonStub;
  let logWarningStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;

  beforeEach(() => {
    command["befores"] = []; // bypass auth hook, befores is private
    sinon.stub(projectUtils, "needProjectNumber").resolves(PROJECT_NUMBER);
    sinon.stub(utils, "promiseWithSpinner").callsFake(async (action) => action());
    logWarningStub = sinon.stub(utils, "logWarning");
    loggerInfoStub = sinon.stub(logger, "info");
    listServicesStub = sinon.stub(api, "listServices");
  });

  afterEach(() => {
    command["befores"] = originalBefores;
    sinon.restore();
  });

  it("returns raw Service wire objects preserving name and etag with no synthetic alias", async () => {
    const rawServices: Service[] = [
      {
        name: `projects/${PROJECT_NUMBER}/services/firestore.googleapis.com`,
        enforcementMode: "ENFORCED",
        updateTime: "2026-07-20T04:04:21Z",
        etag: "etag-firestore",
      },
      {
        name: `projects/${PROJECT_NUMBER}/services/firebaseml.googleapis.com`,
        enforcementMode: "ENFORCED",
        replayProtection: "UNENFORCED",
        updateTime: "2026-07-20T04:04:21Z",
        etag: "etag-ailogic",
      },
    ];
    listServicesStub.resolves(rawServices);

    const result = await command.runner()({ project: "p" });

    expect(result).to.deep.equal(rawServices);
    expect(result[0]).to.not.have.property("alias");
    expect(loggerInfoStub).to.have.been.calledOnce;
    expect(logWarningStub).to.not.have.been.called;
  });

  it("warns with both official dates and full product name when Firebase AI Logic is not enforced", async () => {
    listServicesStub.resolves([
      {
        name: `projects/${PROJECT_NUMBER}/services/firebaseml.googleapis.com`,
        enforcementMode: "UNENFORCED",
        etag: "etag-ailogic",
      },
    ]);

    await command.runner()({ project: "p" });

    expect(logWarningStub).to.have.been.calledOnceWithExactly(aiLogicNotEnforcedWarning());
    const warning = logWarningStub.firstCall.args[0] as string;
    expect(warning).to.include("App Check is not enforced for Firebase AI Logic.");
    expect(warning).to.include("Requests without a valid App Check token will be rejected.");
    expect(warning).to.not.match(/un-enforced/);
    expect(warning).to.not.include("ailogic");
  });

  it("does not warn about Firebase AI Logic when the project has not configured it", async () => {
    listServicesStub.resolves([
      {
        name: `projects/${PROJECT_NUMBER}/services/firestore.googleapis.com`,
        enforcementMode: "ENFORCED",
        etag: "etag-firestore",
      },
    ]);

    await command.runner()({ project: "p" });

    expect(logWarningStub).to.not.have.been.called;
  });
});
