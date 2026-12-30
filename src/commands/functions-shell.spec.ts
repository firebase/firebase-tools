import { expect } from "chai";
import * as sinon from "sinon";

import { command } from "./functions-shell";
import { Config } from "../config";
import { FirebaseError } from "../error";
import * as functionsShellCommandAction from "../functionsShellCommandAction";
import * as iam from "../gcp/iam";
import { Options } from "../options";
import * as requireAuthModule from "../requireAuth";
import * as requirePermissionsModule from "../requirePermissions";

describe("functions:shell", () => {
  let requireAuthStub: sinon.SinonStub;
  let testIamPermissionsStub: sinon.SinonStub;
  let requirePermissionsSpy: sinon.SinonSpy;
  let actionStub: sinon.SinonStub;
  let mockConfig: Config;

  beforeEach(() => {
    mockConfig = new Config({}, { projectDir: "/mock/project" });
    sinon.stub(command, "prepare").resolves();
    requireAuthStub = sinon
      .stub(requireAuthModule, "requireAuth")
      .rejects(new FirebaseError("Failed to authenticate, have you run firebase login?"));
    testIamPermissionsStub = sinon
      .stub(iam, "testIamPermissions")
      .resolves({ passed: true, allowed: ["firebase.projects.get"], missing: [] });
    requirePermissionsSpy = sinon.spy(requirePermissionsModule, "requirePermissions");
    actionStub = sinon.stub(functionsShellCommandAction, "actionFunction").resolves();
  });

  afterEach(() => {
    sinon.restore();
  });

  it("skips authentication and permissions checks for demo projects", async () => {
    await command.runner()({
      project: "demo-project",
      config: mockConfig,
    } as Partial<Options>);

    expect(requirePermissionsSpy).to.not.have.been.called;
    expect(requireAuthStub).to.not.have.been.called;
    expect(testIamPermissionsStub).to.not.have.been.called;
    expect(actionStub).to.have.been.calledOnce;
  });

  it("skips authentication when projectId is a demo project", async () => {
    await command.runner()({
      projectId: "demo-my-app",
      config: mockConfig,
    } as Partial<Options>);

    expect(requirePermissionsSpy).to.not.have.been.called;
    expect(requireAuthStub).to.not.have.been.called;
    expect(actionStub).to.have.been.calledOnce;
  });

  it("requires authentication for non-demo projects", async () => {
    await expect(
      command.runner()({
        project: "real-project",
        config: mockConfig,
      } as Partial<Options>),
    ).to.be.rejectedWith(FirebaseError, /Failed to authenticate/);

    expect(requireAuthStub).to.have.been.calledOnce;
    expect(actionStub).to.not.have.been.called;
  });

  it("requires authentication when no project is set", async () => {
    await expect(
      command.runner()({
        config: mockConfig,
      } as Partial<Options>),
    ).to.be.rejectedWith(FirebaseError, /Failed to authenticate/);

    expect(requireAuthStub).to.have.been.calledOnce;
    expect(actionStub).to.not.have.been.called;
  });

  it("runs action for authenticated non-demo projects", async () => {
    requireAuthStub.resolves("user@example.com");

    await command.runner()({
      project: "real-project",
      config: mockConfig,
    } as Partial<Options>);

    expect(requirePermissionsSpy).to.have.been.calledOnce;
    expect(requireAuthStub).to.have.been.calledOnce;
    expect(testIamPermissionsStub).to.have.been.calledOnceWith("real-project", [
      "firebase.projects.get",
    ]);
    expect(actionStub).to.have.been.calledOnce;
  });
});
