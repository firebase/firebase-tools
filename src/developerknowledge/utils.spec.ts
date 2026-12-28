import { expect } from "chai";

import { FirebaseError } from "../error";
import {
  AnswerQueryResponse,
  DEFAULT_SEARCH_LIMIT,
  Document,
  DocumentChunk,
} from "../gcp/developerknowledge";
import { extractUniqueSources, formatChunk, formatDocument, parseLimit } from "./utils";

describe("developerknowledge/utils", () => {
  describe("parseLimit", () => {
    it("returns DEFAULT_SEARCH_LIMIT when undefined", () => {
      expect(parseLimit(undefined)).to.equal(DEFAULT_SEARCH_LIMIT);
    });

    it("parses valid positive integer strings and numbers", () => {
      expect(parseLimit("10")).to.equal(10);
      expect(parseLimit(" 3 ")).to.equal(3);
      expect(parseLimit(7)).to.equal(7);
    });

    it("rejects zero, negative, non-integer, and non-numeric values", () => {
      for (const bad of ["0", "-5", "abc", "2.5", "", 0, -1, 2.5, Number.NaN]) {
        expect(() => parseLimit(bad)).to.throw(FirebaseError, "Must be a positive integer.");
      }
    });
  });

  describe("formatChunk", () => {
    it("formats chunk with title, score, parent, URI, and trimmed content", () => {
      const chunk: DocumentChunk = {
        parent: "documents/firebase.google.com/docs/cli",
        id: "c1",
        content: "  Install the CLI.  \n",
        relevanceScore: 0.876,
        document: {
          name: "documents/firebase.google.com/docs/cli",
          title: "Firebase CLI",
          uri: "https://firebase.google.com/docs/cli",
        },
      };

      const formatted = formatChunk(chunk, 0);
      expect(formatted).to.include("1. Firebase CLI");
      expect(formatted).to.include("(score: 0.88)");
      expect(formatted).to.include("Document:");
      expect(formatted).to.include("documents/firebase.google.com/docs/cli");
      expect(formatted).to.include("URI:");
      expect(formatted).to.include("https://firebase.google.com/docs/cli");
      expect(formatted).to.include("Install the CLI.");
    });

    it("falls back to parent when document metadata and score are absent", () => {
      const chunk: DocumentChunk = {
        parent: "documents/firebase.google.com/docs/cli",
        id: "c1",
        content: "",
      };

      const formatted = formatChunk(chunk, 2);
      expect(formatted).to.include("3. documents/firebase.google.com/docs/cli");
      expect(formatted).to.not.include("score:");
      expect(formatted).to.not.include("URI:");
    });
  });

  describe("formatDocument", () => {
    it("prints description when content is omitted (basic view)", () => {
      const doc: Document = {
        name: "documents/firebase.google.com/docs/cli",
        title: "Firebase CLI reference",
        uri: "https://firebase.google.com/docs/cli",
        dataSource: "firebase.google.com",
        updateTime: "2026-11-19T21:29:52Z",
        description: "CLI documentation summary.",
      };

      const formatted = formatDocument(doc);
      expect(formatted).to.include("Firebase CLI reference");
      expect(formatted).to.include("documents/firebase.google.com/docs/cli");
      expect(formatted).to.include("https://firebase.google.com/docs/cli");
      expect(formatted).to.include("firebase.google.com");
      expect(formatted).to.include("2026-11-19T21:29:52Z");
      expect(formatted).to.include("CLI documentation summary.");
    });

    it("prints trimmed content and omits description when content is present", () => {
      const doc: Document = {
        name: "documents/firebase.google.com/docs/cli",
        description: "Short summary",
        content: "\n# Full Markdown\n\nBody text.\n",
      };

      const formatted = formatDocument(doc);
      expect(formatted).to.include("# Full Markdown\n\nBody text.");
      expect(formatted).to.not.include("Short summary");
    });
  });

  describe("extractUniqueSources", () => {
    it("returns an empty list for undefined or empty responses", () => {
      expect(extractUniqueSources(undefined)).to.deep.equal([]);
      expect(extractUniqueSources({})).to.deep.equal([]);
      expect(extractUniqueSources({ answer: {} })).to.deep.equal([]);
    });

    it("deduplicates references by parent and falls back to document.name", () => {
      const response: AnswerQueryResponse = {
        answer: {
          answerText: "Answer",
          references: [
            {
              documentReference: {
                documentChunk: {
                  parent: "documents/firebase.google.com/docs/a",
                  id: "",
                  content: "",
                  document: {
                    name: "documents/firebase.google.com/docs/a",
                    title: "Doc A",
                    uri: "https://firebase.google.com/docs/a",
                  },
                },
              },
            },
            {
              documentReference: {
                documentChunk: {
                  parent: "documents/firebase.google.com/docs/a",
                  id: "",
                  content: "",
                },
              },
            },
            {
              documentReference: {
                documentChunk: {
                  parent: "",
                  id: "",
                  content: "",
                  document: {
                    name: "documents/firebase.google.com/docs/b",
                    title: "Doc B",
                  },
                },
              },
            },
            {
              documentReference: {},
            },
          ],
        },
      };

      expect(extractUniqueSources(response)).to.deep.equal([
        {
          parent: "documents/firebase.google.com/docs/a",
          title: "Doc A",
          uri: "https://firebase.google.com/docs/a",
        },
        {
          parent: "documents/firebase.google.com/docs/b",
          title: "Doc B",
          uri: undefined,
        },
      ]);
    });
  });
});
