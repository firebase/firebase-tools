import { expect } from "chai";
import * as sinon from "sinon";
import { Client } from "../../../apiv2";
import { EmulatorRegistry } from "../../registry";
import { createAuthExpressionValue, StorageRulesRuntime } from "./runtime";
import {
  RulesetOperationMethod,
  RuntimeActionBundle,
  RuntimeActionResponse,
  RuntimeActionVerifyResponse,
} from "./types";

// Accesses runtime internals without spawning the Java rules runtime.
type RuntimeInternals = {
  _requests: Record<number, { request: unknown; handler: (rap: RuntimeActionResponse) => void }>;
  handleRuntimeStdout(chunk: string): void;
  _sendRequest(
    request: RuntimeActionBundle,
    overrideId?: number,
  ): Promise<RuntimeActionVerifyResponse>;
};

function runtimeWithPendingIds(ids: number[]): {
  internals: RuntimeInternals;
  received: number[];
} {
  const internals = new StorageRulesRuntime() as unknown as RuntimeInternals;
  const received: number[] = [];
  internals._requests = {};
  for (const id of ids) {
    internals._requests[id] = {
      request: { id },
      handler: (rap) => received.push(rap.id ?? -1),
    };
  }
  return { internals, received };
}

describe("Storage Rules Runtime", () => {
  describe("createAuthExpressionValue", () => {
    it("should return null if token is missing", () => {
      const opts = {
        file: {},
        method: RulesetOperationMethod.GET,
        path: "test/path",
        projectId: "test-project",
      };

      const result = createAuthExpressionValue(opts);
      expect(result).to.deep.equal({ null_value: null });
    });

    it("should return null if token is invalid", () => {
      const opts = {
        file: {},
        token: "invalid-token",
        method: RulesetOperationMethod.GET,
        path: "test/path",
        projectId: "test-project",
      };

      const result = createAuthExpressionValue(opts);
      expect(result).to.deep.equal({ null_value: null });
    });

    it("should return auth value if token is valid (or at least decodable)", () => {
      // Dummy token with payload: {"user_id": "test_user"}
      const token = "eyJhbGciOiJub25lIn0.eyJ1c2VyX2lkIjoidGVzdF91c2VyIn0.";
      const opts = {
        file: {},
        token: token,
        method: RulesetOperationMethod.GET,
        path: "test/path",
        projectId: "test-project",
      };

      const result = createAuthExpressionValue(opts);
      expect(result.map_value?.fields.uid).to.deep.equal({ string_value: "test_user" });
      expect(result.map_value?.fields.token).to.exist;
    });
  });

  describe("Firestore document lookups", () => {
    const sandbox = sinon.createSandbox();

    afterEach(() => sandbox.restore());

    it("encodes the document ID and preserves path separators", async () => {
      const runtime = new StorageRulesRuntime();
      const sendRequest = sandbox.stub(runtime as unknown as RuntimeInternals, "_sendRequest");
      const uid = "auth0|0000000000000000000000aa";
      sendRequest.onFirstCall().resolves({
        action: "fetch_firestore_document",
        context: { path: `/databases/(default)/documents/users/${uid}` },
      });
      sendRequest.onSecondCall().resolves({ result: { permit: true } });
      sandbox.stub(EmulatorRegistry, "url").returns(new URL("http://localhost:8080"));
      const get = sandbox.stub(Client.prototype, "get").resolves({
        status: 200,
        body: { name: `users/${uid}`, fields: {} },
      });

      const result = await runtime.verifyWithRuleset("ruleset", {
        file: {},
        method: RulesetOperationMethod.CREATE,
        path: `/${uid}/file.txt`,
        projectId: "demo-test",
      });

      expect(result.permitted).to.be.true;
      sinon.assert.calledOnceWithExactly(
        get,
        "projects/demo-test/databases/(default)/documents/users/auth0%7C0000000000000000000000aa",
      );
    });
  });

  describe("handleRuntimeStdout", () => {
    it("dispatches every response when several arrive in a single chunk", () => {
      // Regression test for #6194 / #6865. Reverting to a per-chunk JSON.parse
      // makes this fail: the concatenated responses throw, are swallowed, and
      // every request in the batch is dropped (and hangs).
      const { internals, received } = runtimeWithPendingIds([1, 2, 3]);

      const chunk = [1, 2, 3].map((id) => `{"id":${id},"status":"ok"}`).join("\n") + "\n";
      internals.handleRuntimeStdout(chunk);

      expect(received).to.deep.equal([1, 2, 3]);
    });

    it("reassembles a response split across two chunks", () => {
      const { internals, received } = runtimeWithPendingIds([7]);

      internals.handleRuntimeStdout(`{"id":7,"stat`);
      expect(received).to.deep.equal([]);

      internals.handleRuntimeStdout(`us":"ok"}\n`);
      expect(received).to.deep.equal([7]);
    });

    it("ignores blank lines and buffers the trailing partial line", () => {
      const { internals, received } = runtimeWithPendingIds([1, 2]);

      internals.handleRuntimeStdout(`\n{"id":1,"status":"ok"}\n{"id":2,"stat`);
      expect(received).to.deep.equal([1]);

      internals.handleRuntimeStdout(`us":"ok"}\n`);
      expect(received).to.deep.equal([1, 2]);
    });
  });
});
