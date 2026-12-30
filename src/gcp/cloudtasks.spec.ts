import { expect } from "chai";
import * as sinon from "sinon";

import * as iam from "./iam";
import * as backend from "../deploy/functions/backend";
import { FirebaseError } from "../error";
import * as cloudtasks from "./cloudtasks";
import * as proto from "./proto";
import * as api from "../api";
import nock from "../test/helpers/nock";

describe("CloudTasks", () => {
  let ct: sinon.SinonStubbedInstance<typeof cloudtasks>;
  const ENDPOINT: backend.Endpoint & backend.TaskQueueTriggered = {
    platform: "gcfv2",
    id: "id",
    region: "region",
    project: "project",
    entryPoint: "id",
    runtime: "nodejs16",
    taskQueueTrigger: {},
  };

  beforeEach(() => {
    ct = sinon.stub(cloudtasks);
    ct.queueNameForEndpoint.restore();
    ct.isValidQueueId.restore();
    ct.queueFromEndpoint.restore();
    ct.triggerFromQueue.restore();
    ct.setEnqueuer.restore();
    ct.upsertQueue.restore();
    ct.disableQueue.restore();
  });

  afterEach(() => {
    sinon.verifyAndRestore();
  });

  describe("listQueues", () => {
    const API_VERSION = "v2";

    beforeEach(() => {
      ct.listQueues.restore();
    });

    afterEach(() => {
      nock.cleanAll();
    });

    it("follows nextPageToken until every page is read", async () => {
      const queue1: cloudtasks.Queue = {
        name: "projects/test-project/locations/us-east1/queues/queue-1",
        state: "RUNNING",
      };
      const queue2: cloudtasks.Queue = {
        name: "projects/test-project/locations/us-east1/queues/queue-2",
        state: "PAUSED",
      };
      nock(api.cloudTasksOrigin())
        .get(`/${API_VERSION}/projects/test-project/locations/us-east1/queues`)
        .reply(200, { queues: [queue1], nextPageToken: "page2" });
      nock(api.cloudTasksOrigin())
        .get(`/${API_VERSION}/projects/test-project/locations/us-east1/queues`)
        .query({ pageToken: "page2" })
        .reply(200, { queues: [queue2] });

      expect(await cloudtasks.listQueues("test-project", "us-east1")).to.deep.equal([
        queue1,
        queue2,
      ]);
      expect(nock.isDone()).to.be.true;
    });

    it("returns an empty array when queues is omitted", async () => {
      nock(api.cloudTasksOrigin())
        .get(`/${API_VERSION}/projects/test-project/locations/us-east1/queues`)
        .reply(200, {});

      expect(await cloudtasks.listQueues("test-project", "us-east1")).to.deep.equal([]);
      expect(nock.isDone()).to.be.true;
    });

    it("wraps HTTP errors referencing Cloud Tasks queues", async () => {
      nock(api.cloudTasksOrigin())
        .get(`/${API_VERSION}/projects/test-project/locations/us-east1/queues`)
        .reply(500, { error: { message: "Internal error" } });

      let caught: unknown;
      try {
        await cloudtasks.listQueues("test-project", "us-east1");
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).to.be.instanceOf(FirebaseError);
      const fbErr = caught as FirebaseError;
      expect(fbErr.message).to.include(
        "Failed to list Cloud Tasks queues for test-project",
      );
      expect(fbErr.status).to.equal(500);
      expect(fbErr.exit).to.equal(2);
      expect(fbErr.context).to.exist;
      expect(nock.isDone()).to.be.true;
    });
  });

  describe("isValidQueueId", () => {
    it("accepts letters, numbers and hyphens", () => {
      expect(cloudtasks.isValidQueueId("my-queue-2")).to.be.true;
    });

    it("rejects underscores", () => {
      expect(cloudtasks.isValidQueueId("dummy_function")).to.be.false;
    });

    it("accepts uppercase", () => {
      expect(cloudtasks.isValidQueueId("MyQueue")).to.be.true;
    });

    it("rejects ids that are empty or too long", () => {
      expect(cloudtasks.isValidQueueId("")).to.be.false;
      expect(cloudtasks.isValidQueueId("a".repeat(100))).to.be.true;
      expect(cloudtasks.isValidQueueId("a".repeat(101))).to.be.false;
    });
  });

  describe("queueFromEndpoint", () => {
    it("handles minimal endpoints", () => {
      expect(cloudtasks.queueFromEndpoint(ENDPOINT)).to.deep.equal({
        ...cloudtasks.DEFAULT_SETTINGS,
        name: "projects/project/locations/region/queues/id",
      });
    });

    it("handles complex endpoints", () => {
      const rateLimits: backend.TaskQueueRateLimits = {
        maxConcurrentDispatches: 5,
        maxDispatchesPerSecond: 5,
      };
      const retryConfig: backend.TaskQueueRetryConfig = {
        maxAttempts: 10,
        maxDoublings: 9,
        maxBackoffSeconds: 60,
        maxRetrySeconds: 300,
        minBackoffSeconds: 1,
      };

      const ep: backend.Endpoint = {
        ...ENDPOINT,
        taskQueueTrigger: {
          rateLimits,
          retryConfig,
          invoker: ["robot@"],
        },
      };
      expect(cloudtasks.queueFromEndpoint(ep)).to.deep.equal({
        name: "projects/project/locations/region/queues/id",
        rateLimits,
        retryConfig: {
          maxAttempts: 10,
          maxDoublings: 9,
          maxRetryDuration: "300s",
          maxBackoff: "60s",
          minBackoff: "1s",
        },
        state: "RUNNING",
      });
    });
  });

  describe("triggerFromQueue", () => {
    it("handles queue with default settings", () => {
      expect(
        cloudtasks.triggerFromQueue({
          name: "projects/project/locations/region/queues/id",
          ...cloudtasks.DEFAULT_SETTINGS,
        }),
      ).to.deep.equal({
        rateLimits: { ...cloudtasks.DEFAULT_SETTINGS.rateLimits },
        retryConfig: {
          maxAttempts: cloudtasks.DEFAULT_SETTINGS.retryConfig?.maxAttempts,
          maxDoublings: cloudtasks.DEFAULT_SETTINGS.retryConfig?.maxDoublings,
          maxBackoffSeconds: proto.secondsFromDuration(
            cloudtasks.DEFAULT_SETTINGS.retryConfig?.maxBackoff || "",
          ),
          minBackoffSeconds: proto.secondsFromDuration(
            cloudtasks.DEFAULT_SETTINGS.retryConfig?.minBackoff || "",
          ),
        },
      });
    });

    it("handles queue with custom configs", () => {
      expect(
        cloudtasks.triggerFromQueue({
          name: "projects/project/locations/region/queues/id",
          rateLimits: {
            maxConcurrentDispatches: 5,
            maxDispatchesPerSecond: 5,
          },
          retryConfig: {
            maxAttempts: 10,
            maxDoublings: 9,
          },
        }),
      ).to.deep.equal({
        rateLimits: {
          maxConcurrentDispatches: 5,
          maxDispatchesPerSecond: 5,
        },
        retryConfig: {
          maxAttempts: 10,
          maxDoublings: 9,
        },
      });
    });
  });

  describe("upsertEndpoint", () => {
    it("accepts a matching queue", async () => {
      const queue: cloudtasks.Queue = {
        name: "projects/p/locations/r/queues/f",
        ...cloudtasks.DEFAULT_SETTINGS,
      };
      ct.getQueue.resolves(queue);

      await cloudtasks.upsertQueue(queue);

      expect(ct.getQueue).to.have.been.called;
      expect(ct.updateQueue).to.not.have.been.called;
      expect(ct.purgeQueue).to.not.have.been.called;
    });

    it("updates a non-matching queue", async () => {
      const wantQueue: cloudtasks.Queue = {
        name: "projects/p/locations/r/queues/f",
        ...cloudtasks.DEFAULT_SETTINGS,
        rateLimits: {
          maxConcurrentDispatches: 20,
        },
      };
      const haveQueue: cloudtasks.Queue = {
        name: "projects/p/locations/r/queues/f",
        ...cloudtasks.DEFAULT_SETTINGS,
      };
      ct.getQueue.resolves(haveQueue);

      await cloudtasks.upsertQueue(wantQueue);

      expect(ct.getQueue).to.have.been.called;
      expect(ct.updateQueue).to.have.been.called;
      expect(ct.purgeQueue).to.not.have.been.called;
    });

    it("purges a disabled queue", async () => {
      const wantQueue: cloudtasks.Queue = {
        name: "projects/p/locations/r/queues/f",
        ...cloudtasks.DEFAULT_SETTINGS,
      };
      const haveQueue: cloudtasks.Queue = {
        name: "projects/p/locations/r/queues/f",
        ...cloudtasks.DEFAULT_SETTINGS,
        state: "DISABLED",
      };
      ct.getQueue.resolves(haveQueue);

      await cloudtasks.upsertQueue(wantQueue);

      expect(ct.getQueue).to.have.been.called;
      expect(ct.updateQueue).to.have.been.called;
      expect(ct.purgeQueue).to.have.been.called;
    });
  });

  describe("disableQueue", () => {
    const NAME = "projects/p/locations/r/queues/f";

    it("issues the update only when the queue exists", async () => {
      ct.getQueue.resolves({ name: NAME, ...cloudtasks.DEFAULT_SETTINGS });
      ct.updateQueue.resolves({ name: NAME });

      await cloudtasks.disableQueue(NAME);

      // queues.patch cannot actually change `state` (it is output only); we only
      // assert that the long-standing PATCH is still issued for an existing queue.
      expect(ct.getQueue).to.have.been.calledWith(NAME);
      expect(ct.updateQueue).to.have.been.calledWith({ name: NAME, state: "DISABLED" });
    });

    it("is a no-op when the queue no longer exists", async () => {
      ct.getQueue.rejects({ context: { response: { statusCode: 404 } } });

      await cloudtasks.disableQueue(NAME);

      expect(ct.getQueue).to.have.been.calledWith(NAME);
      expect(ct.updateQueue).to.not.have.been.called;
    });

    it("rethrows non-404 errors without patching", async () => {
      const err = new FirebaseError("boom", { context: { response: { statusCode: 500 } } });
      ct.getQueue.rejects(err);

      await expect(cloudtasks.disableQueue(NAME)).to.be.rejectedWith(err);
      expect(ct.updateQueue).to.not.have.been.called;
    });
  });

  describe("setEnqueuer", () => {
    const NAME = "projects/p/locations/r/queues/f";
    const ADMIN_BINDING: iam.Binding = {
      role: "roles/cloudtasks.admin",
      members: ["user:sundar@google.com"],
    };
    // Not that anyone should actually make these public,
    // it makes for easier testing.
    const PUBLIC_ENQUEUER_BINDING: iam.Binding = {
      role: "roles/cloudtasks.enqueuer",
      members: ["allUsers"],
    };
    it("can blind-write", async () => {
      await cloudtasks.setEnqueuer(NAME, ["private"], /* assumeEmpty= */ true);
      expect(ct.getIamPolicy).to.not.have.been.called;
      expect(ct.setIamPolicy).to.not.have.been.called;

      await cloudtasks.setEnqueuer(NAME, ["public"], /* assumeEmpty= */ true);
      expect(ct.getIamPolicy).to.not.have.been.called;
      expect(ct.setIamPolicy).to.have.been.calledWith(NAME, {
        bindings: [PUBLIC_ENQUEUER_BINDING],
        etag: "",
        version: 3,
      });
    });

    it("preserves other roles", async () => {
      ct.getIamPolicy.resolves({
        bindings: [ADMIN_BINDING, PUBLIC_ENQUEUER_BINDING],
        etag: "",
        version: 3,
      });

      await cloudtasks.setEnqueuer(NAME, ["private"]);
      expect(ct.getIamPolicy).to.have.been.called;
      expect(ct.setIamPolicy).to.have.been.calledWith(NAME, {
        bindings: [ADMIN_BINDING],
        etag: "",
        version: 3,
      });
    });

    it("noops existing matches", async () => {
      ct.getIamPolicy.resolves({
        bindings: [ADMIN_BINDING, PUBLIC_ENQUEUER_BINDING],
        etag: "",
        version: 3,
      });

      await cloudtasks.setEnqueuer(NAME, ["public"]);
      expect(ct.getIamPolicy).to.have.been.called;
      expect(ct.setIamPolicy).to.not.have.been.called;
    });

    it("can insert an enqueuer binding", async () => {
      ct.getIamPolicy.resolves({
        bindings: [ADMIN_BINDING],
        etag: "",
        version: 3,
      });

      await cloudtasks.setEnqueuer(NAME, ["public"]);
      expect(ct.getIamPolicy).to.have.been.called;
      expect(ct.setIamPolicy).to.have.been.calledWith(NAME, {
        bindings: [ADMIN_BINDING, PUBLIC_ENQUEUER_BINDING],
        etag: "",
        version: 3,
      });
    });

    it("handles missing bindings in IAM policy", async () => {
      ct.getIamPolicy.resolves({
        etag: "",
        version: 3,
      } as iam.Policy);

      await cloudtasks.setEnqueuer(NAME, ["public"]);
      expect(ct.getIamPolicy).to.have.been.called;
      expect(ct.setIamPolicy).to.have.been.calledWith(NAME, {
        bindings: [PUBLIC_ENQUEUER_BINDING],
        etag: "",
        version: 3,
      });
    });

    it("can resolve conflicts", async () => {
      ct.getIamPolicy.onCall(0).resolves({
        bindings: [ADMIN_BINDING],
        etag: "",
        version: 3,
      });
      ct.getIamPolicy.onCall(1).resolves({
        bindings: [ADMIN_BINDING],
        etag: "2",
        version: 3,
      });
      ct.setIamPolicy.onCall(0).rejects({ context: { response: { statusCode: 429 } } });

      await cloudtasks.setEnqueuer(NAME, ["public"]);
      expect(ct.getIamPolicy).to.have.been.calledTwice;
      expect(ct.setIamPolicy).to.have.been.calledTwice;
      expect(ct.setIamPolicy).to.have.been.calledWithMatch(NAME, {
        etag: "2",
      });
    });
  });
});
