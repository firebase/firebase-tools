import { expect } from "chai";
import * as sinon from "sinon";

import * as notes from "../../../crashlytics/notes";
import { Note } from "../../../crashlytics/types";
import { McpContext } from "../../types";
import { toContent } from "../../util";
import { list_notes } from "./notes";

const APP_ID = "1:1234567890:android:abcdef1234567890";
const ISSUE_ID = "issue-123";
const MOCK_CONTEXT = {} as McpContext;

describe("crashlytics notes MCP tools", () => {
  let sandbox: sinon.SinonSandbox;
  let listNotesStub: sinon.SinonStub;

  const sampleNotes: Note[] = [
    {
      name: `projects/1234567890/apps/${APP_ID}/issues/${ISSUE_ID}/notes/note-1`,
      author: "dev@example.com",
      createTime: "2026-12-11T19:27:03.123Z",
      body: "Fixed in v2.4.1",
    },
  ];

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    listNotesStub = sandbox.stub(notes, "listNotes");
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe("list_notes", () => {
    it("returns only the notes array, not the full list response", async () => {
      listNotesStub.resolves({ notes: sampleNotes, nextPageToken: "next" });

      const result = await list_notes.fn(
        { appId: APP_ID, issueId: ISSUE_ID, pageSize: 20 },
        MOCK_CONTEXT,
      );

      expect(listNotesStub.calledOnceWithExactly(APP_ID, ISSUE_ID, 20)).to.be.true;
      expect(result).to.deep.equal(toContent(sampleNotes));
    });

    it("returns an empty array when the issue has no notes", async () => {
      listNotesStub.resolves({});

      const result = await list_notes.fn(
        { appId: APP_ID, issueId: ISSUE_ID, pageSize: 20 },
        MOCK_CONTEXT,
      );

      expect(result).to.deep.equal(toContent([]));
    });
  });
});
