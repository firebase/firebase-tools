import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as sinon from "sinon";

import { command } from "./developerknowledge-documents-get";
import { FirebaseError } from "../error";
import * as developerknowledge from "../gcp/developerknowledge";
import { logger } from "../logger";
import * as requireAuthModule from "../requireAuth";
import * as utils from "../utils";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("developerknowledge:documents:get", () => {
  const sampleResponse: developerknowledge.BatchGetDocumentsResponse = {
    documents: [
      {
        name: "documents/firebase.google.com/docs/cli",
        title: "Firebase CLI reference",
        uri: "https://firebase.google.com/docs/cli",
        dataSource: "firebase.google.com",
        content: "# Firebase CLI\n\nInstall the Firebase CLI...",
      },
    ],
  };

  let batchGetStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;
  let logWarningStub: sinon.SinonStub;
  let originalBefores: unknown[];

  beforeEach(() => {
    originalBefores = [...(command as unknown as { befores: unknown[] }).befores];
    sinon.stub(command, "prepare").resolves();
    (command as unknown as { befores: unknown[] }).befores = [];
    batchGetStub = sinon.stub(developerknowledge, "batchGetDocuments").resolves(sampleResponse);
    loggerInfoStub = sinon.stub(logger, "info");
    logWarningStub = sinon.stub(utils, "logWarning");
  });

  afterEach(() => {
    (command as unknown as { befores: unknown[] }).befores = originalBefores;
    sinon.restore();
  });

  it("registers requireAuth as a before hook", () => {
    const fns = (originalBefores as { fn: unknown }[]).map((b) => b.fn);
    expect(fns).to.include(requireAuthModule.requireAuth);
  });

  it("defaults --view to DOCUMENT_VIEW_FULL when omitted", async () => {
    await command.runner()(["documents/firebase.google.com/docs/cli"], {});

    expect(
      batchGetStub.calledOnceWithExactly(["documents/firebase.google.com/docs/cli"], {
        view: "DOCUMENT_VIEW_FULL",
        projectId: undefined,
      }),
    ).to.be.true;
  });

  it("normalizes document names, passes --view, and returns BatchGetDocumentsResponse", async () => {
    const result = (await command.runner()(["https://firebase.google.com/docs/cli"], {
      view: "basic",
      project: "my-proj",
    })) as developerknowledge.BatchGetDocumentsResponse;

    expect(
      batchGetStub.calledOnceWithExactly(["documents/firebase.google.com/docs/cli"], {
        view: "DOCUMENT_VIEW_BASIC",
        projectId: "my-proj",
      }),
    ).to.be.true;
    expect(result).to.deep.equal(sampleResponse);
    expect(loggerInfoStub.calledOnce).to.be.true;
    expect(logWarningStub.called).to.be.false;
  });

  it("warns when some requested documents are missing in a batch request", async () => {
    await command.runner()(
      ["documents/firebase.google.com/docs/cli", "documents/firebase.google.com/docs/missing"],
      {},
    );

    expect(logWarningStub.calledOnce).to.be.true;
    expect(logWarningStub.firstCall.args[0]).to.include(
      "documents/firebase.google.com/docs/missing",
    );
  });

  it("throws FirebaseError when no requested documents are found", async () => {
    batchGetStub.resolves({ documents: [] });

    await expect(
      command.runner()(["documents/firebase.google.com/docs/missing"], {}),
    ).to.be.rejectedWith(FirebaseError, "Document not found");
  });

  it("rejects empty names, > 20 names, and invalid --view", async () => {
    await expect(command.runner()([], {})).to.be.rejectedWith(
      FirebaseError,
      "Must specify at least one document name.",
    );

    const tooMany = Array.from({ length: 21 }, (_, i) => `documents/firebase.google.com/${i}`);
    await expect(command.runner()(tooMany, {})).to.be.rejectedWith(
      FirebaseError,
      "Cannot retrieve more than 20 documents",
    );

    await expect(
      command.runner()(["documents/firebase.google.com/docs/cli"], { view: "invalid" }),
    ).to.be.rejectedWith(FirebaseError, 'Invalid --view value "invalid"');
  });
});
