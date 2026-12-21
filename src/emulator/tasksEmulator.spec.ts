import { expect } from "chai";
import * as sinon from "sinon";
import * as supertest from "supertest";

import { Task, TaskQueueConfig, TaskQueueController, TasksEmulator } from "./tasksEmulator";
import nock from "../test/helpers/nock";

describe("TasksEmulator", () => {
  describe("validateQueueId", () => {
    const emulator = new TasksEmulator({});

    it("should accept letters, numbers, and hyphens up to 100 characters", () => {
      expect(emulator.validateQueueId("my-Queue-1")).to.be.true;
      expect(emulator.validateQueueId("a".repeat(100))).to.be.true;
    });

    it("should reject underscores, empty IDs, and IDs over 100 characters", () => {
      expect(emulator.validateQueueId("my_queue")).to.be.false;
      expect(emulator.validateQueueId("")).to.be.false;
      expect(emulator.validateQueueId("a".repeat(101))).to.be.false;
    });

    it("should reject non-string IDs", () => {
      expect(emulator.validateQueueId(undefined as unknown as string)).to.be.false;
      expect(emulator.validateQueueId(123 as unknown as string)).to.be.false;
    });
  });

  describe("TaskQueueController", () => {
    let controller: TaskQueueController | undefined;

    afterEach(() => {
      controller?.stop();
      controller = undefined;
      sinon.restore();
      nock.cleanAll();
    });

    it("should delay dispatching scheduled tasks until scheduleTime arrives", async () => {
      const startNow = 1_000_000;
      const clock = sinon.useFakeTimers({ now: startNow });

      controller = new TaskQueueController();
      const queueKey = "queue:proj-loc-myQueue";
      const config: TaskQueueConfig = {
        retryConfig: {
          maxAttempts: 3,
          maxRetrySeconds: null,
          maxBackoffSeconds: 60,
          maxDoublings: 2,
          minBackoffSeconds: 1,
        },
        rateLimits: {
          maxConcurrentDispatches: 1,
          maxDispatchesPerSecond: 10,
        },
        timeoutSeconds: 10,
        retry: false,
        defaultUri: "http://127.0.0.1:5001/proj/loc/myQueue",
      };

      controller.createQueue(queueKey, config);
      controller.queues[queueKey].setTokens(1);

      const scope = nock("http://127.0.0.1:5001").post("/proj/loc/myQueue").reply(200);

      const task: Task = {
        name: "projects/proj/locations/loc/queues/myQueue/tasks/delayed",
        scheduleTime: new Date(startNow + 5_000).toISOString(),
        httpRequest: {
          url: "",
          body: { hello: "world" },
          headers: {},
        },
      };

      controller.enqueue(queueKey, task);
      controller.start();

      await clock.tickAsync(4_999);
      expect(scope.isDone()).to.be.false;

      await clock.tickAsync(1);
      expect(scope.isDone()).to.be.true;
    });
  });

  describe("enqueueTasksHandler", () => {
    let emulator: TasksEmulator | undefined;

    afterEach(async () => {
      await emulator?.stop();
      emulator = undefined;
    });

    it("should return 400 when scheduleTime is invalid", async () => {
      emulator = new TasksEmulator({});
      const app = emulator.createHubServer();

      await supertest(app)
        .post("/projects/proj/locations/us-central1/queues/myQueue")
        .send({ defaultUri: "http://127.0.0.1:5001/proj/us-central1/myQueue" })
        .expect(200);

      const body = Buffer.from(JSON.stringify({ data: "test" })).toString("base64");
      await supertest(app)
        .post("/projects/proj/locations/us-central1/queues/myQueue/tasks")
        .send({
          task: {
            scheduleTime: "not-a-valid-timestamp",
            httpRequest: { url: "", body, headers: {} },
          },
        })
        .expect(400);
    });
  });
});
