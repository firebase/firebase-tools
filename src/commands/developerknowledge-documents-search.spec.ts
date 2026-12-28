import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as sinon from "sinon";

import { command } from "./developerknowledge-documents-search";
import { FirebaseError } from "../error";
import * as developerknowledge from "../gcp/developerknowledge";
import { logger } from "../logger";
import * as requireAuthModule from "../requireAuth";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("developerknowledge:documents:search", () => {
  const sampleChunks: developerknowledge.DocumentChunk[] = [
    {
      parent: "documents/firebase.google.com/docs/firestore/security/get-started",
      id: "chunk-1",
      content: "Deploy security rules with `firebase deploy --only firestore:rules`.",
      relevanceScore: 0.95,
      document: {
        name: "documents/firebase.google.com/docs/firestore/security/get-started",
        title: "Get started with Cloud Firestore Security Rules",
        uri: "https://firebase.google.com/docs/firestore/security/get-started",
      },
    },
  ];

  let searchStub: sinon.SinonStub;
  let loggerInfoStub: sinon.SinonStub;
  let originalBefores: unknown[];

  beforeEach(() => {
    originalBefores = [...(command as unknown as { befores: unknown[] }).befores];
    sinon.stub(command, "prepare").resolves();
    (command as unknown as { befores: unknown[] }).befores = [];
    searchStub = sinon.stub(developerknowledge, "searchDocumentChunks").resolves(sampleChunks);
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

  it("searches chunks with default limit and returns results", async () => {
    const result = (await command.runner()("Firestore rules", {
      project: "my-proj",
    })) as developerknowledge.DocumentChunk[];

    expect(
      searchStub.calledOnceWithExactly("Firestore rules", {
        filter: undefined,
        limit: 5,
        projectId: "my-proj",
      }),
    ).to.be.true;
    expect(result).to.deep.equal(sampleChunks);
    expect(loggerInfoStub.called).to.be.true;
  });

  it("passes --filter and --limit options and works without an active project", async () => {
    await command.runner()("App Hosting", {
      filter: 'data_source = "firebase.google.com"',
      limit: "10",
    });

    expect(
      searchStub.calledOnceWithExactly("App Hosting", {
        filter: 'data_source = "firebase.google.com"',
        limit: 10,
        projectId: undefined,
      }),
    ).to.be.true;
  });

  it("prints a helpful message when no results are found", async () => {
    searchStub.resolves([]);

    const result = (await command.runner()(
      "nonexistent",
      {},
    )) as developerknowledge.DocumentChunk[];

    expect(result).to.deep.equal([]);
    expect(loggerInfoStub.calledOnceWith("No matching developer knowledge documents found.")).to.be
      .true;
  });

  it("rejects invalid --limit values", async () => {
    await expect(command.runner()("query", { limit: "0" })).to.be.rejectedWith(
      FirebaseError,
      'Invalid --limit value "0"',
    );
    await expect(command.runner()("query", { limit: "abc" })).to.be.rejectedWith(
      FirebaseError,
      'Invalid --limit value "abc"',
    );
  });
});
