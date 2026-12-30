import { expect } from "chai";
import * as express from "express";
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

    let controller: TaskQueueController | undefined;

    afterEach(() => {
      controller?.stop();
      controller = undefined;
      sinon.restore();
      nock.cleanAll();
    });

    it("should delay dispatching scheduled tasks until a non-aligned scheduleTime arrives", async () => {
      const startNow = 1_000_000;
      const clock = sinon.useFakeTimers({ now: startNow });

      controller = new TaskQueueController();
      controller.createQueue(queueKey, config);
      controller.queues[queueKey].setTokens(1);

      const scope = nock("http://127.0.0.1:5001").post("/proj/loc/myQueue").reply(200);

      const task: Task = {
        name: "projects/proj/locations/loc/queues/myQueue/tasks/delayed",
        scheduleTime: new Date(startNow + 5_250).toISOString(),
        httpRequest: {
          url: "",
          body: { hello: "world" },
          headers: {},
        },
      };

      controller.enqueue(queueKey, task);
      controller.start();

      await clock.tickAsync(5_249);
      expect(scope.isDone()).to.be.false;

      await clock.tickAsync(1);
      expect(scope.isDone()).to.be.true;
    });

    it("should rearm the idle wakeup timer when an earlier scheduled task is enqueued after start", async () => {
      const startNow = 1_000_000;
      const clock = sinon.useFakeTimers({ now: startNow });

      controller = new TaskQueueController();
      controller.createQueue(queueKey, config);
      controller.queues[queueKey].setTokens(1);
      controller.start();

      const scope = nock("http://127.0.0.1:5001").post("/proj/loc/myQueue").reply(200);

      const task: Task = {
        name: "projects/proj/locations/loc/queues/myQueue/tasks/soon",
        scheduleTime: new Date(startNow + 100).toISOString(),
        httpRequest: {
          url: "",
          body: { hello: "world" },
          headers: {},
        },
      };

      controller.enqueue(queueKey, task);

      await clock.tickAsync(99);
      expect(scope.isDone()).to.be.false;

      await clock.tickAsync(1);
      expect(scope.isDone()).to.be.true;
    });

    it("should not dispatch or reschedule when listen is called while stopped", () => {
      const clock = sinon.useFakeTimers({ now: 1_000_000 });
      controller = new TaskQueueController();
      const updateSpy = sinon.spy(controller, "updateQueues");

      controller.listen();
      expect(updateSpy.called).to.be.false;
      expect(clock.countTimers()).to.equal(0);

      controller.start();
      controller.stop();
      expect(clock.countTimers()).to.equal(0);

      controller.listen();
      expect(updateSpy.called).to.be.false;
      expect(clock.countTimers()).to.equal(0);

      controller.createQueue(queueKey, config);
      controller.queues[queueKey].setTokens(1);
      sinon.stub(controller.queues[queueKey], "isActive").returns(true);
      updateSpy.restore();
      sinon.stub(controller, "updateQueues").callsFake(() => {
        controller?.stop();
      });

      controller.start();
      expect(controller.isRunning()).to.be.false;
      expect(clock.countTimers()).to.equal(0);
    });
  });

  describe("enqueueTasksHandler", () => {
    const queuePath = "/projects/proj/locations/us-central1/queues/myQueue";
    const encodedBody = Buffer.from(JSON.stringify({ data: "test" })).toString("base64");
    let emulator: TasksEmulator | undefined;

    afterEach(async () => {
      await emulator?.stop();
      emulator = undefined;
    });

    async function setupApp(): Promise<express.Application> {
      emulator = new TasksEmulator({});
      const app = emulator.createHubServer();
      await supertest(app)
        .post(queuePath)
        .send({ defaultUri: "http://127.0.0.1:5001/proj/us-central1/myQueue" })
        .expect(200);
      return app;
    }

    it("should return 400 JSON error when scheduleTime is invalid", async () => {
      const app = await setupApp();

      for (const scheduleTime of [
        "not-a-valid-timestamp",
        "2026-02-01",
        "2026-02-01T12:00:00",
        "2026-02-30T12:00:00Z",
      ]) {
        const res = await supertest(app)
          .post(`${queuePath}/tasks`)
          .send({
            task: {
              scheduleTime,
              httpRequest: { url: "", body: encodedBody, headers: {} },
            },
          })
          .expect(400);
        expect(res.body).to.deep.eq({
          error: `Invalid scheduleTime timestamp: ${scheduleTime}`,
        });
      }
    });

    it("should accept explicit null scheduleTime and leave it unset", async () => {
      const app = await setupApp();

      const res = await supertest(app)
        .post(`${queuePath}/tasks`)
        .send({
          task: {
            scheduleTime: null,
            httpRequest: { url: "", body: encodedBody, headers: {} },
          },
        })
        .expect(200);
      const responseBody = res.body as { task: Task };
      expect(responseBody.task).to.not.have.property("scheduleTime");

      const statsRes = await supertest(app).get("/queueStats").expect(200);
      const statsBody = statsRes.body as Record<string, { numberOfTasks: number }>;
      expect(statsBody["queue:proj-us-central1-myQueue"].numberOfTasks).to.eq(1);
    });

    it("should return 400 when task is missing from request body", async () => {
      const app = await setupApp();

      const res = await supertest(app).post(`${queuePath}/tasks`).send({}).expect(400);
      expect(res.body).to.deep.eq({ error: "Missing task in request body" });
    });
  });
});
