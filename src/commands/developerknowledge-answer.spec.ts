import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as sinon from "sinon";

import { command } from "./developerknowledge-answer";
import { FirebaseError } from "../error";
import * as developerknowledge from "../gcp/developerknowledge";
import { logger } from "../logger";
import * as requireAuthModule from "../requireAuth";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("developerknowledge:answer", () => {
  const sampleResponse: developerknowledge.AnswerQueryResponse = {
    answer: {
      answerText: "Use `firebase deploy --only firestore:rules` to deploy Firestore rules.",
      references: [
        {
          documentReference: {
            documentChunk: {
              parent: "documents/firebase.google.com/docs/firestore/security/get-started",
              id: "",
              content: "...",
              document: {
                name: "documents/firebase.google.com/docs/firestore/security/get-started",
                title: "Get started with Cloud Firestore Security Rules",
                uri: "https://firebase.google.com/docs/firestore/security/get-started",
              },
            },
          },
        },
        {
          // Duplicate parent reference should be deduplicated in printed sources.
          documentReference: {
            documentChunk: {
              parent: "documents/firebase.google.com/docs/firestore/security/get-started",
              id: "",
              content: "...",
            },
          },
        },
      ],
    },
  };

  let answerStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;
  let originalBefores: unknown[];

  beforeEach(() => {
    originalBefores = [...(command as unknown as { befores: unknown[] }).befores];
    sinon.stub(command, "prepare").resolves();
    (command as unknown as { befores: unknown[] }).befores = [];
    answerStub = sinon.stub(developerknowledge, "answerQuery").resolves(sampleResponse);
    loggerInfoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
    (command as unknown as { befores: unknown[] }).befores = originalBefores;
    sinon.restore();
  });

  it("registers requireAuth as a before hook", () => {
    const fns = (originalBefores as { fn: unknown }[]).map((b) => b.fn);
    expect(fns).to.include(requireAuthModule.requireAuth);
  });

  it("answers a query with project and optional --filter and deduplicates printed sources", async () => {
    const result = (await command.runner()("How do I deploy Firestore rules?", {
      project: "my-proj",
      filter: 'data_source = "firebase.google.com"',
    })) as developerknowledge.AnswerQueryResponse;

    expect(
      answerStub.calledOnceWithExactly("How do I deploy Firestore rules?", {
        filter: 'data_source = "firebase.google.com"',
        projectId: "my-proj",
      }),
    ).to.be.true;
    expect(result).to.deep.equal(sampleResponse);

    const loggedLines = loggerInfoStub.getCalls().map((c) => String(c.args[0] ?? ""));
    expect(loggedLines[0]).to.include("firebase deploy --only firestore:rules");
    const sourceLines = loggedLines.filter((l) => l.includes("documents/firebase.google.com"));
    expect(sourceLines).to.have.length(1);
  });

  it("requires an active project", async () => {
    await expect(command.runner()("How do I deploy?", {})).to.be.rejectedWith(
      FirebaseError,
      "No currently active project",
    );
    expect(answerStub.called).to.be.false;
  });

  it("handles empty answer text gracefully", async () => {
    answerStub.resolves({ answer: {} });

    const result = (await command.runner()("obscure question", {
      project: "my-proj",
    })) as developerknowledge.AnswerQueryResponse;

    expect(result).to.deep.equal({ answer: {} });
    expect(loggerInfoStub.calledOnceWith("No answer could be generated for this query.")).to.be
      .true;
  });
});
