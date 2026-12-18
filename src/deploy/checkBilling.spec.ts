import { expect } from "chai";
import * as sinon from "sinon";

import { FirebaseError } from "../error";
import * as cloudbilling from "../gcp/cloudbilling";
import { checkBillingForTargets } from "./checkBilling";
import * as extensionsValidate from "./extensions/validate";

describe("checkBillingForTargets", () => {
  let sandbox: sinon.SinonSandbox;
  let checkBillingEnabledStub: sinon.SinonStub;
  let checkExtensionsBillingStub: sinon.SinonStub;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    checkBillingEnabledStub = sandbox.stub(cloudbilling, "checkBillingEnabled").resolves(true);
    checkExtensionsBillingStub = sandbox.stub(extensionsValidate, "checkBilling").resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("skips billing checks for targets that do not unconditionally require Blaze", async () => {
    await checkBillingForTargets("test-project", ["hosting", "firestore", "dataconnect"]);

    expect(checkBillingEnabledStub).to.not.have.been.called;
  });

  it("succeeds when billing is enabled for Blaze targets", async () => {
    await checkBillingForTargets("test-project", ["functions", "apphosting", "extensions", "run"]);

    expect(checkBillingEnabledStub).to.have.been.calledOnceWith("test-project");
    expect(checkExtensionsBillingStub).to.not.have.been.called;
  });

  it("fails fast with nodeBillingError when functions is targeted on a Spark project", async () => {
    checkBillingEnabledStub.resolves(false);

    await expect(checkBillingForTargets("test-project", ["functions"])).to.be.rejectedWith(
      FirebaseError,
      /Cloud Functions deployment requires the pay-as-you-go \(Blaze\) billing plan/,
    );
  });

  it("fails fast with an App Hosting Blaze error when apphosting is targeted on a Spark project", async () => {
    checkBillingEnabledStub.resolves(false);

    await expect(checkBillingForTargets("test-project", ["apphosting"])).to.be.rejectedWith(
      FirebaseError,
      /Firebase App Hosting requires the pay-as-you-go \(Blaze\) billing plan/,
    );
  });

  it("fails fast with a Cloud Run Blaze error when run is targeted on a Spark project", async () => {
    checkBillingEnabledStub.resolves(false);

    await expect(checkBillingForTargets("test-project", ["run"])).to.be.rejectedWith(
      FirebaseError,
      /Cloud Run deployment requires the pay-as-you-go \(Blaze\) billing plan/,
    );
  });

  it("delegates to extensions billing check when extensions is targeted on a Spark project", async () => {
    checkBillingEnabledStub.resolves(false);

    await checkBillingForTargets("test-project", ["extensions"], {
      nonInteractive: false,
      dryRun: false,
    });

    expect(checkExtensionsBillingStub).to.have.been.calledOnceWith("test-project", false);
  });

  it("treats dryRun as nonInteractive when delegating extensions billing check", async () => {
    checkBillingEnabledStub.resolves(false);

    await checkBillingForTargets("test-project", ["extensions"], {
      nonInteractive: false,
      dryRun: true,
    });

    expect(checkExtensionsBillingStub).to.have.been.calledOnceWith("test-project", true);
  });

  it("fails open when checkBillingEnabled throws a permission or API error", async () => {
    checkBillingEnabledStub.rejects(new FirebaseError("Permission denied", { status: 403 }));

    await expect(checkBillingForTargets("test-project", ["functions"])).to.be.fulfilled;
  });
});
