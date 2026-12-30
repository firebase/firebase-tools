import { expect } from "chai";
import * as sinon from "sinon";

import { FirebaseError } from "../../error";
import * as backend from "./backend";
import * as functionPrompts from "./prompts";
import * as prompt from "../../prompt";
import * as utils from "../../utils";
import { Options } from "../../options";
import { RC } from "../../rc";
import * as iam from "../../gcp/iam";
import * as deploymentTool from "../../deploymentTool";

const SAMPLE_EVENT_TRIGGER: backend.EventTrigger = {
  eventType: "google.pubsub.topic.publish",
  eventFilters: { resource: "projects/a/topics/b" },
  retry: false,
};

const SAMPLE_ENDPOINT: backend.Endpoint = {
  platform: "gcfv1",
  id: "c",
  region: "us-central1",
  project: "a",
  entryPoint: "function",
  labels: {},
  environmentVariables: {},
  runtime: "nodejs16",
  eventTrigger: SAMPLE_EVENT_TRIGGER,
};

const SAMPLE_OPTIONS: Options = {
  cwd: "/",
  configPath: "/",
  /* eslint-disable-next-line */
  config: {} as any,
  only: "functions",
  except: "",
  nonInteractive: false,
  debug: false,
  force: false,
  filteredTargets: ["functions"],
  rc: new RC(),
};

describe("promptForFailurePolicies", () => {
  let confirmStub: sinon.SinonStub;

  beforeEach(() => {
    confirmStub = sinon.stub(prompt, "confirm");
  });

  afterEach(() => {
    confirmStub.restore();
  });

  it("should prompt if there are new functions with failure policies", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      eventTrigger: {
        ...SAMPLE_EVENT_TRIGGER,
        retry: true,
      },
    };
    confirmStub.resolves(true);

    await expect(
      functionPrompts.promptForFailurePolicies(
        SAMPLE_OPTIONS,
        backend.of(endpoint),
        backend.empty(),
      ),
    ).not.to.be.rejected;
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should not prompt if all functions with failure policies already had failure policies", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      eventTrigger: {
        ...SAMPLE_EVENT_TRIGGER,
        retry: true,
      },
    };

    await expect(
      functionPrompts.promptForFailurePolicies(
        SAMPLE_OPTIONS,
        backend.of(endpoint),
        backend.of(endpoint),
      ),
    ).eventually.be.fulfilled;
    expect(confirmStub).to.not.have.been.called;
  });

  it("should throw if user declines the prompt", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      eventTrigger: {
        ...SAMPLE_EVENT_TRIGGER,
        retry: true,
      },
    };
    confirmStub.resolves(false);

    await expect(
      functionPrompts.promptForFailurePolicies(
        SAMPLE_OPTIONS,
        backend.of(endpoint),
        backend.empty(),
      ),
    ).to.eventually.be.rejectedWith(FirebaseError, /Deployment canceled/);
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should prompt if an existing function adds a failure policy", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      eventTrigger: {
        ...SAMPLE_EVENT_TRIGGER,
      },
    };
    const newEndpoint = {
      ...SAMPLE_ENDPOINT,
      eventTrigger: {
        ...SAMPLE_EVENT_TRIGGER,
        retry: true,
      },
    };
    confirmStub.resolves(true);

    await expect(
      functionPrompts.promptForFailurePolicies(
        SAMPLE_OPTIONS,
        backend.of(newEndpoint),
        backend.of(endpoint),
      ),
    ).eventually.be.fulfilled;
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should throw if there are any functions with failure policies and the user doesn't accept the prompt", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      eventTrigger: {
        ...SAMPLE_EVENT_TRIGGER,
        retry: true,
      },
    };
    confirmStub.resolves(false);

    await expect(
      functionPrompts.promptForFailurePolicies(
        SAMPLE_OPTIONS,
        backend.of(endpoint),
        backend.empty(),
      ),
    ).to.eventually.be.rejectedWith(FirebaseError, /Deployment canceled/);
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should not prompt if there are no functions with failure policies", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      eventTrigger: {
        ...SAMPLE_EVENT_TRIGGER,
      },
    };
    confirmStub.resolves();

    await expect(
      functionPrompts.promptForFailurePolicies(
        SAMPLE_OPTIONS,
        backend.of(endpoint),
        backend.empty(),
      ),
    ).to.eventually.be.fulfilled;
    expect(confirmStub).not.to.have.been.called;
  });

  it("should throw if there are any functions with failure policies, in noninteractive mode, without the force flag set", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      eventTrigger: {
        ...SAMPLE_EVENT_TRIGGER,
        retry: true,
      },
    };
    const options = { ...SAMPLE_OPTIONS, nonInteractive: true };

    await expect(
      functionPrompts.promptForFailurePolicies(options, backend.of(endpoint), backend.empty()),
    ).to.be.rejectedWith(FirebaseError, /--force option/);
    expect(confirmStub).not.to.have.been.called;
  });

  it("should not throw if there are any functions with failure policies, in noninteractive mode, with the force flag set", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      eventTrigger: {
        ...SAMPLE_EVENT_TRIGGER,
        retry: true,
      },
    };
    const options = { ...SAMPLE_OPTIONS, nonInteractive: true, force: true };

    await expect(
      functionPrompts.promptForFailurePolicies(options, backend.of(endpoint), backend.empty()),
    ).to.eventually.be.fulfilled;
    expect(confirmStub).not.to.have.been.called;
  });
});

describe("promptForMinInstances", () => {
  let confirmStub: sinon.SinonStub;
  let logStub: sinon.SinonStub;

  beforeEach(() => {
    confirmStub = sinon.stub(prompt, "confirm");
    logStub = sinon.stub(utils, "logLabeledWarning");
  });

  afterEach(() => {
    confirmStub.restore();
    logStub.restore();
  });

  it("should prompt if there are new functions with minInstances", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 1,
    };
    confirmStub.resolves(true);

    await expect(
      functionPrompts.promptForMinInstances(SAMPLE_OPTIONS, backend.of(endpoint), backend.empty()),
    ).not.to.be.rejected;
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should not prompt if no fucntion has minInstance", async () => {
    const bkend = backend.of(SAMPLE_ENDPOINT);
    await expect(functionPrompts.promptForMinInstances(SAMPLE_OPTIONS, bkend, bkend)).to.eventually
      .be.fulfilled;
    expect(confirmStub).to.not.have.been.called;
  });

  it("should not prompt if all functions with minInstances already had the same number of minInstances", async () => {
    const bkend = backend.of({
      ...SAMPLE_ENDPOINT,
      minInstances: 1,
    });

    await expect(functionPrompts.promptForMinInstances(SAMPLE_OPTIONS, bkend, bkend)).to.eventually
      .be.fulfilled;
    expect(confirmStub).to.not.have.been.called;
  });

  it("should not prompt if functions decrease in minInstances", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 2,
    };
    const newEndpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 1,
    };

    await expect(
      functionPrompts.promptForMinInstances(
        SAMPLE_OPTIONS,
        backend.of(newEndpoint),
        backend.of(endpoint),
      ),
    ).eventually.be.fulfilled;
    expect(confirmStub).to.not.have.been.called;
  });

  it("should throw if user declines the prompt", async () => {
    const bkend = backend.of({
      ...SAMPLE_ENDPOINT,
      minInstances: 1,
    });
    confirmStub.resolves(false);
    await expect(
      functionPrompts.promptForMinInstances(SAMPLE_OPTIONS, bkend, backend.empty()),
    ).to.eventually.be.rejectedWith(FirebaseError, /Deployment canceled/);
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should prompt if an existing function sets minInstances", async () => {
    const newEndpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 1,
    };
    confirmStub.resolves(true);

    await expect(
      functionPrompts.promptForMinInstances(
        SAMPLE_OPTIONS,
        backend.of(newEndpoint),
        backend.of(SAMPLE_ENDPOINT),
      ),
    ).eventually.be.fulfilled;
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should prompt if an existing function increases minInstances", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 1,
    };
    const newEndpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 2,
    };
    confirmStub.resolves(true);

    await expect(
      functionPrompts.promptForMinInstances(
        SAMPLE_OPTIONS,
        backend.of(newEndpoint),
        backend.of(endpoint),
      ),
    ).eventually.be.fulfilled;
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should prompt if a minInstance function increases resource reservations", async () => {
    const endpoint: backend.Endpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 2,
      availableMemoryMb: 1024,
    };
    const newEndpoint: backend.Endpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 2,
      availableMemoryMb: 2048,
    };
    confirmStub.resolves(true);

    await expect(
      functionPrompts.promptForMinInstances(
        SAMPLE_OPTIONS,
        backend.of(newEndpoint),
        backend.of(endpoint),
      ),
    ).eventually.be.fulfilled;
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should throw if there are any functions with failure policies and the user doesn't accept the prompt", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 2,
    };
    confirmStub.resolves(false);

    await expect(
      functionPrompts.promptForMinInstances(SAMPLE_OPTIONS, backend.of(endpoint), backend.empty()),
    ).to.eventually.be.rejectedWith(FirebaseError, /Deployment canceled/);
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should not prompt if there are no functions with minInstances", async () => {
    confirmStub.resolves();

    await expect(
      functionPrompts.promptForMinInstances(
        SAMPLE_OPTIONS,
        backend.of(SAMPLE_ENDPOINT),
        backend.empty(),
      ),
    ).to.eventually.be.fulfilled;
    expect(confirmStub).not.to.have.been.called;
  });

  it("should throw if there are any functions with minInstances, in noninteractive mode, without the force flag set", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 1,
    };
    const options = { ...SAMPLE_OPTIONS, nonInteractive: true };

    await expect(
      functionPrompts.promptForMinInstances(options, backend.of(endpoint), backend.empty()),
    ).to.be.rejectedWith(FirebaseError, /--force option/);
    expect(confirmStub).not.to.have.been.called;
  });

  it("should not throw if there are any functions with minInstances, in noninteractive mode, with the force flag set", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      minInstances: 1,
    };
    const options = { ...SAMPLE_OPTIONS, nonInteractive: true, force: true };

    await expect(
      functionPrompts.promptForMinInstances(options, backend.of(endpoint), backend.empty()),
    ).to.eventually.be.fulfilled;
    expect(confirmStub).not.to.have.been.called;
  });

  it("Should disclaim if a bill cannot be calculated", async () => {
    const endpoint = {
      ...SAMPLE_ENDPOINT,
      region: "fillory",
      minInstances: 1,
    };
    confirmStub.resolves(true);

    await expect(
      functionPrompts.promptForMinInstances(SAMPLE_OPTIONS, backend.of(endpoint), backend.empty()),
    ).to.eventually.be.fulfilled;
    expect(confirmStub).to.have.been.called;
    expect(logStub.firstCall.args[1]).to.match(/Cannot calculate the minimum monthly bill/);
  });
});

describe("promptForUnsafeMigration", () => {
  let confirmStub: sinon.SinonStub;

  beforeEach(() => {
    confirmStub = sinon.stub(prompt, "confirm");
  });

  afterEach(() => {
    confirmStub.restore();
  });

  const firestoreEventTrigger: backend.EventTrigger = {
    eventType: "google.cloud.firestore.document.v1.written",
    eventFilters: { namespace: "(default)", document: "messages/{id}" },
    retry: false,
  };
  const v2Endpoint0: backend.Endpoint = {
    platform: "gcfv2",
    id: "0",
    region: "us-central1",
    project: "a",
    entryPoint: "function",
    labels: {},
    environmentVariables: {},
    runtime: "nodejs18",
    eventTrigger: firestoreEventTrigger,
  };
  const v2Endpoint1: backend.Endpoint = {
    platform: "gcfv2",
    id: "1",
    region: "us-central1",
    project: "a",
    entryPoint: "function",
    labels: {},
    environmentVariables: {},
    runtime: "nodejs18",
    eventTrigger: firestoreEventTrigger,
  };

  it("should prompt if there are potentially unsafe function updates", async () => {
    confirmStub.resolves(false);
    const epUpdates = [
      {
        endpoint: v2Endpoint0,
      },
      {
        endpoint: v2Endpoint1,
        unsafe: true,
      },
    ];

    await functionPrompts.promptForUnsafeMigration(epUpdates, SAMPLE_OPTIONS);

    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should only keep function updates that have been confirmed by user", async () => {
    confirmStub.onFirstCall().resolves(true);
    confirmStub.onSecondCall().resolves(false);
    const epUpdates = [
      {
        endpoint: v2Endpoint0,
        unsafe: true,
      },
      {
        endpoint: v2Endpoint1,
        unsafe: true,
      },
    ];

    await expect(
      functionPrompts.promptForUnsafeMigration(epUpdates, SAMPLE_OPTIONS),
    ).to.eventually.deep.equal([{ endpoint: v2Endpoint0, unsafe: true }]);
  });

  it("should force unsafe function updates when flag is set", async () => {
    const epUpdates = [
      {
        endpoint: v2Endpoint0,
        unsafe: true,
      },
      {
        endpoint: v2Endpoint1,
        unsafe: true,
      },
    ];
    const options = { ...SAMPLE_OPTIONS, force: true };

    await expect(functionPrompts.promptForUnsafeMigration(epUpdates, options)).to.eventually.equal(
      epUpdates,
    );
    expect(confirmStub).to.have.not.been.called;
  });

  it("should not proceed with unsafe function updates in non-interactive mode", async () => {
    const epUpdates = [
      {
        endpoint: v2Endpoint0,
        unsafe: true,
      },
      {
        endpoint: v2Endpoint1,
        unsafe: false,
      },
    ];
    const options = { ...SAMPLE_OPTIONS, nonInteractive: true };

    await expect(
      functionPrompts.promptForUnsafeMigration(epUpdates, options),
    ).to.eventually.deep.equal([{ endpoint: v2Endpoint1, unsafe: false }]);
    expect(confirmStub).to.have.not.been.called;
  });
});

describe("promptForSecurityChanges", () => {
  let confirmStub: sinon.SinonStub;
  let getRoleNameStub: sinon.SinonStub;

  beforeEach(() => {
    confirmStub = sinon.stub(prompt, "confirm");
    getRoleNameStub = sinon.stub(iam, "getRoleName").callsFake(async (role) => `Title for ${role}`);
  });

  afterEach(() => {
    confirmStub.restore();
    getRoleNameStub.restore();
  });

  it("should do nothing if force option is true", async () => {
    const plan = {
      codebase: {
        regionalChangesets: {},
        serviceAccountToCreate: "sa@proj.iam.gserviceaccount.com",
        managedServiceAccount: "sa@proj.iam.gserviceaccount.com",
        rolesToAdd: ["roles/viewer"],
      },
    };
    const options = { ...SAMPLE_OPTIONS, force: true };
    await expect(functionPrompts.promptForSecurityChanges(plan, options)).to.be.fulfilled;
    expect(confirmStub).to.not.have.been.called;
  });

  it("should throw in non-interactive mode when creating a service account", async () => {
    const plan = {
      codebase: {
        regionalChangesets: {},
        serviceAccountToCreate: "sa@proj.iam.gserviceaccount.com",
        managedServiceAccount: "sa@proj.iam.gserviceaccount.com",
        rolesToAdd: ["roles/viewer"],
      },
    };
    const options = { ...SAMPLE_OPTIONS, nonInteractive: true };
    await expect(functionPrompts.promptForSecurityChanges(plan, options)).to.be.rejectedWith(
      FirebaseError,
      "Cannot enable declarative security",
    );
  });

  it("should throw in non-interactive mode when deleting a service account", async () => {
    const plan = {
      codebase: {
        regionalChangesets: {},
        serviceAccountToDelete: "sa@proj.iam.gserviceaccount.com",
      },
    };
    const options = { ...SAMPLE_OPTIONS, nonInteractive: true };
    await expect(functionPrompts.promptForSecurityChanges(plan, options)).to.be.rejectedWith(
      FirebaseError,
      "Cannot opt out of declarative security",
    );
  });

  it("should throw in non-interactive mode when modifying roles", async () => {
    const plan = {
      codebase: {
        regionalChangesets: {},
        managedServiceAccount: "sa@proj.iam.gserviceaccount.com",
        rolesToAdd: ["roles/editor"],
      },
    };
    const options = { ...SAMPLE_OPTIONS, nonInteractive: true };
    await expect(functionPrompts.promptForSecurityChanges(plan, options)).to.be.rejectedWith(
      FirebaseError,
      "Cannot modify declarative security roles",
    );
  });

  it("should prompt and proceed when confirmed in interactive mode", async () => {
    const plan = {
      codebase: {
        regionalChangesets: {},
        serviceAccountToCreate: "sa@proj.iam.gserviceaccount.com",
        managedServiceAccount: "sa@proj.iam.gserviceaccount.com",
        rolesToAdd: ["roles/viewer"],
      },
    };
    confirmStub.resolves(true);
    const options = { ...SAMPLE_OPTIONS };
    await expect(functionPrompts.promptForSecurityChanges(plan, options)).to.be.fulfilled;
    expect(confirmStub).to.have.been.calledOnce;
  });

  it("should throw when rejected in interactive mode", async () => {
    const plan = {
      codebase: {
        regionalChangesets: {},
        serviceAccountToCreate: "sa@proj.iam.gserviceaccount.com",
        managedServiceAccount: "sa@proj.iam.gserviceaccount.com",
        rolesToAdd: ["roles/viewer"],
      },
    };
    confirmStub.resolves(false);
    const options = { ...SAMPLE_OPTIONS };
    await expect(functionPrompts.promptForSecurityChanges(plan, options)).to.be.rejectedWith(
      FirebaseError,
      "Deployment canceled by user",
    );
  });
});

describe("promptForCodebaseChange", () => {
  let confirmStub: sinon.SinonStub;
  let logWarningSpy: sinon.SinonSpy;

  const managed: backend.Endpoint = { ...SAMPLE_ENDPOINT, labels: deploymentTool.labels() };
  const existing: backend.Endpoint = { ...managed, codebase: "app" };
  const wantInHost: backend.Endpoint = { ...SAMPLE_ENDPOINT, codebase: "host" };

  beforeEach(() => {
    confirmStub = sinon.stub(prompt, "confirm");
    logWarningSpy = sinon.spy(utils, "logLabeledWarning");
  });

  afterEach(() => {
    sinon.restore();
  });

  it("does not prompt when the existing function belongs to the deploying codebase", async () => {
    await functionPrompts.promptForCodebaseChange(
      { ...SAMPLE_OPTIONS, nonInteractive: true },
      backend.of({ ...SAMPLE_ENDPOINT, codebase: "app" }),
      backend.of(existing),
      {},
    );
    expect(confirmStub).not.to.have.been.called;
    expect(logWarningSpy).not.to.have.been.called;
  });

  it("does not prompt for a new function", async () => {
    await functionPrompts.promptForCodebaseChange(
      { ...SAMPLE_OPTIONS, nonInteractive: true },
      backend.of(wantInHost),
      backend.empty(),
      {},
    );
    expect(confirmStub).not.to.have.been.called;
    expect(logWarningSpy).not.to.have.been.called;
  });

  it("does not prompt for a same-named function in another region", async () => {
    await functionPrompts.promptForCodebaseChange(
      { ...SAMPLE_OPTIONS, nonInteractive: true },
      backend.of({ ...wantInHost, region: "europe-west2" }),
      backend.of(existing),
      {},
    );
    expect(confirmStub).not.to.have.been.called;
    expect(logWarningSpy).not.to.have.been.called;
  });

  it("treats a missing codebase as the default codebase", async () => {
    await functionPrompts.promptForCodebaseChange(
      { ...SAMPLE_OPTIONS, nonInteractive: true },
      backend.of({ ...SAMPLE_ENDPOINT, codebase: "default" }),
      backend.of({ ...managed, codebase: undefined }),
      {},
    );
    expect(confirmStub).not.to.have.been.called;
  });

  it("throws in non-interactive mode when a function would move to another codebase", async () => {
    await expect(
      functionPrompts.promptForCodebaseChange(
        { ...SAMPLE_OPTIONS, nonInteractive: true },
        backend.of(wantInHost),
        backend.of(existing),
        {},
      ),
    ).to.be.rejectedWith(FirebaseError, /--force/);
    expect(confirmStub).not.to.have.been.called;
    expect(logWarningSpy.firstCall.args[1]).to.include("from codebase app to host");
  });

  it("flags moving a default-codebase function into a named codebase", async () => {
    await expect(
      functionPrompts.promptForCodebaseChange(
        { ...SAMPLE_OPTIONS, nonInteractive: true },
        backend.of(wantInHost),
        backend.of({ ...managed, codebase: undefined }),
        {},
      ),
    ).to.be.rejectedWith(FirebaseError, /--force/);
    expect(logWarningSpy.firstCall.args[1]).to.include("from codebase default to host");
  });

  it("does not flag adopting a function deployed outside Firebase", async () => {
    await functionPrompts.promptForCodebaseChange(
      { ...SAMPLE_OPTIONS, nonInteractive: true },
      backend.of(wantInHost),
      backend.of({ ...SAMPLE_ENDPOINT, codebase: undefined, labels: {} }),
      {},
    );
    expect(confirmStub).not.to.have.been.called;
    expect(logWarningSpy).not.to.have.been.called;
  });

  it("lists every moved function in sorted order", async () => {
    const bar: backend.Endpoint = { ...managed, id: "bar" };
    const foo: backend.Endpoint = { ...managed, id: "foo" };
    await expect(
      functionPrompts.promptForCodebaseChange(
        { ...SAMPLE_OPTIONS, nonInteractive: true },
        backend.of({ ...foo, codebase: "host" }, { ...bar, codebase: "host" }),
        backend.of({ ...foo, codebase: "app" }, { ...bar, codebase: undefined }),
        {},
      ),
    ).to.be.rejectedWith(FirebaseError, /--force/);
    const message = logWarningSpy.firstCall.args[1] as string;
    const barLine = message.indexOf("bar(us-central1) (from codebase default to host)");
    const fooLine = message.indexOf("foo(us-central1) (from codebase app to host)");
    expect(barLine).to.be.greaterThan(-1);
    expect(fooLine).to.be.greaterThan(barLine);
  });

  it("does not flag a function moved out of a codebase deployed in the same run", async () => {
    await functionPrompts.promptForCodebaseChange(
      { ...SAMPLE_OPTIONS, nonInteractive: true },
      backend.of(wantInHost),
      backend.of(existing),
      { app: backend.empty(), host: backend.of(wantInHost) },
    );
    expect(confirmStub).not.to.have.been.called;
    expect(logWarningSpy).not.to.have.been.called;
  });

  it("flags a takeover when the old codebase is deployed and still defines the function", async () => {
    await expect(
      functionPrompts.promptForCodebaseChange(
        { ...SAMPLE_OPTIONS, nonInteractive: true },
        backend.of(wantInHost),
        backend.of(existing),
        { app: backend.of(existing), host: backend.of(wantInHost) },
      ),
    ).to.be.rejectedWith(FirebaseError, /--force/);
  });

  it("flags a takeover when only the new codebase is deployed", async () => {
    await expect(
      functionPrompts.promptForCodebaseChange(
        { ...SAMPLE_OPTIONS, nonInteractive: true },
        backend.of(wantInHost),
        backend.of(existing),
        { host: backend.of(wantInHost) },
      ),
    ).to.be.rejectedWith(FirebaseError, /--force/);
  });

  it("proceeds without prompting when --force is passed", async () => {
    await functionPrompts.promptForCodebaseChange(
      { ...SAMPLE_OPTIONS, nonInteractive: true, force: true },
      backend.of(wantInHost),
      backend.of(existing),
      {},
    );
    expect(confirmStub).not.to.have.been.called;
    expect(logWarningSpy).to.have.been.calledOnce;
  });

  it("proceeds when the user confirms", async () => {
    confirmStub.resolves(true);
    await functionPrompts.promptForCodebaseChange(
      SAMPLE_OPTIONS,
      backend.of(wantInHost),
      backend.of(existing),
      {},
    );
    expect(confirmStub).to.have.been.calledOnce;
    expect(confirmStub.firstCall.args[0]).to.include({
      default: false,
      message: "Would you like to proceed with deployment and move these functions?",
    });
  });

  it("cancels the deployment when the user declines", async () => {
    confirmStub.resolves(false);
    await expect(
      functionPrompts.promptForCodebaseChange(
        SAMPLE_OPTIONS,
        backend.of(wantInHost),
        backend.of(existing),
        {},
      ),
    ).to.be.rejectedWith(FirebaseError, /canceled/);
  });
});
