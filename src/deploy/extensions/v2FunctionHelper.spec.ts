import { expect } from "chai";
import * as sinon from "sinon";
import { FirebaseError } from "../../error";
import * as resourceManager from "../../gcp/resourceManager";
import * as pn from "../../getProjectNumber";
import * as v2FunctionHelper from "./v2FunctionHelper";
import * as ensureApiEnabled from "../../ensureApiEnabled";
import * as projectUtils from "../../projectUtils";

const SA_MEMBER = "serviceAccount:123456-compute@developer.gserviceaccount.com";

const EVENT_RECEIVER_BINDING = {
  role: "roles/eventarc.eventReceiver",
  members: [SA_MEMBER],
};

const RUN_INVOKER_BINDING = {
  role: "roles/run.invoker",
  members: [SA_MEMBER],
};

describe("ensureNecessaryV2ApisAndRoles", () => {
  let getIamStub: sinon.SinonStub;
  let setIamStub: sinon.SinonStub;
  let needProjectIdStub: sinon.SinonStub;
  let getProjectNumberStub: sinon.SinonStub;
  let ensureApiEnabledStub: sinon.SinonStub;

  beforeEach(() => {
    getIamStub = sinon
      .stub(resourceManager, "getIamPolicy")
      .throws("unexpected call to resourceManager.getIamStub");
    setIamStub = sinon
      .stub(resourceManager, "setIamPolicy")
      .throws("unexpected call to resourceManager.setIamPolicy");
    needProjectIdStub = sinon
      .stub(projectUtils, "needProjectId")
      .throws("unexpected call to pn.getProjectNumber");
    getProjectNumberStub = sinon
      .stub(pn, "getProjectNumber")
      .throws("unexpected call to pn.getProjectNumber");
    ensureApiEnabledStub = sinon
      .stub(ensureApiEnabled, "ensure")
      .throws("unexpected call to ensureApiEnabled.ensure");

    getProjectNumberStub.resolves(123456);
    needProjectIdStub.returns("project_id");
    ensureApiEnabledStub.resolves(undefined);
  });

  afterEach(() => {
    sinon.verifyAndRestore();
  });

  it("should succeed when IAM policy has both required roles", async () => {
    getIamStub.resolves({
      etag: "etag",
      version: 3,
      bindings: [EVENT_RECEIVER_BINDING, RUN_INVOKER_BINDING],
    });

    await v2FunctionHelper.ensureNecessaryV2ApisAndRoles({ projectId: "project_id" });

    expect(getIamStub).to.have.been.calledWith("project_id");
    expect(setIamStub).to.not.have.been.called;
  });

  it("should fix the IAM policy by adding all missing bindings", async () => {
    getIamStub.resolves({
      etag: "etag",
      version: 3,
      bindings: [],
    });
    setIamStub.resolves();

    await v2FunctionHelper.ensureNecessaryV2ApisAndRoles({ projectId: "project_id" });

    expect(getIamStub).to.have.been.calledWith("project_id");
    expect(setIamStub).to.have.been.calledWith(
      "project_id",
      {
        etag: "etag",
        version: 3,
        bindings: [EVENT_RECEIVER_BINDING, RUN_INVOKER_BINDING],
      },
      "bindings",
    );
  });

  it("should add roles/run.invoker when only roles/eventarc.eventReceiver is present", async () => {
    getIamStub.resolves({
      etag: "etag",
      version: 3,
      bindings: [{ role: "roles/eventarc.eventReceiver", members: [SA_MEMBER] }],
    });
    setIamStub.resolves();

    await v2FunctionHelper.ensureNecessaryV2ApisAndRoles({ projectId: "project_id" });

    expect(setIamStub).to.have.been.calledWith(
      "project_id",
      {
        etag: "etag",
        version: 3,
        bindings: [EVENT_RECEIVER_BINDING, RUN_INVOKER_BINDING],
      },
      "bindings",
    );
  });

  it("should merge into existing role bindings without duplicating roles", async () => {
    const otherMember = "serviceAccount:other@project.iam.gserviceaccount.com";
    getIamStub.resolves({
      etag: "etag",
      version: 3,
      bindings: [
        { role: "roles/eventarc.eventReceiver", members: [SA_MEMBER] },
        { role: "roles/run.invoker", members: [otherMember] },
      ],
    });
    setIamStub.resolves();

    await v2FunctionHelper.ensureNecessaryV2ApisAndRoles({ projectId: "project_id" });

    expect(setIamStub).to.have.been.calledWith(
      "project_id",
      {
        etag: "etag",
        version: 3,
        bindings: [
          { role: "roles/eventarc.eventReceiver", members: [SA_MEMBER] },
          { role: "roles/run.invoker", members: [otherMember, SA_MEMBER] },
        ],
      },
      "bindings",
    );
  });

  it("should throw a FirebaseError when getIamPolicy returns 403", async () => {
    const err = new FirebaseError("Forbidden", { status: 403 });
    getIamStub.rejects(err);

    const thrown = (await expect(
      v2FunctionHelper.ensureNecessaryV2ApisAndRoles({ projectId: "project_id" }),
    ).to.be.rejectedWith(
      FirebaseError,
      "Unable to get project IAM policy, permission denied (403).",
    )) as FirebaseError;
    expect(thrown.original).to.equal(err);
    expect(setIamStub).to.not.have.been.called;
  });
});
