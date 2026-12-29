import * as _ from "lodash";
import * as sinon from "sinon";
import { expect } from "chai";
import { FirebaseError } from "../error";
import nock from "../test/helpers/nock";
import {
  EmulatedTask,
  EmulatedTaskMetadata,
  parseScheduleTimeMs,
  Queue,
  TaskQueue,
  TaskStatus,
} from "./taskQueue";
import { RateLimits, RetryConfig, Task, TaskQueueConfig } from "./tasksEmulator";

describe("Queue Test", () => {
  it("should create an empty task queue", () => {
    const taskQueue = new Queue<number>();
    expect(taskQueue).to.not.be.null;
  });

  it("should enqueue an element to a task queue", () => {
    const taskQueue = new Queue<number>();
    taskQueue.enqueue("1", 1);
    taskQueue.enqueue("2", 2);
  });

  it("should dequeue an element to a task queue", () => {
    const taskQueue = new Queue<number>();
    taskQueue.enqueue("1", 1);
    taskQueue.enqueue("2", 2);
    const first = taskQueue.dequeue();
    const second = taskQueue.dequeue();
    expect(first).to.eq(1);
    expect(second).to.eq(2);
  });

  it("should handle enqueueing and dequeueing elements from  a task queue", () => {
    const taskQueue = new Queue<number>();
    taskQueue.enqueue("1", 1);
    taskQueue.enqueue("2", 2);
    const first = taskQueue.dequeue();
    taskQueue.enqueue("3", 3);
    const second = taskQueue.dequeue();
    const third = taskQueue.dequeue();
    expect(first).to.eq(1);
    expect(second).to.eq(2);
    expect(third).to.eq(3);
  });

  it("should properly remove items from a queue", () => {
    const taskQueue = new Queue<number>();
    taskQueue.enqueue("1", 1);
    taskQueue.enqueue("2", 2);
    taskQueue.enqueue("3", 3);
    taskQueue.enqueue("4", 4);
    taskQueue.enqueue("5", 5);
    taskQueue.remove("1");
    taskQueue.remove("3");
    taskQueue.remove("5");
    const first = taskQueue.dequeue();
    const second = taskQueue.dequeue();

    expect(first).to.eq(2);
    expect(second).to.eq(4);

    expect(() => taskQueue.dequeue()).to.throw("Trying to dequeue from an empty queue");
  });

  it("should error when trying to peek or remove from an empty task queue", () => {
    const taskQueue = new Queue<number>();
    expect(() => taskQueue.peek()).to.throw("Trying to peek into an empty queue");
    expect(() => taskQueue.dequeue()).to.throw("Trying to dequeue from an empty queue");
  });

  it("should error when trying to remove a task that doesn't exist in the queue", () => {
    const taskQueue = new Queue<number>();
    expect(() => taskQueue.peek()).to.throw("Trying to peek into an empty queue");
    expect(() => taskQueue.dequeue()).to.throw("Trying to dequeue from an empty queue");
  });

  it("should be able to peek into a queue", () => {
    const taskQueue = new Queue<number>();
    taskQueue.enqueue("1", 1);
    expect(taskQueue.peek()).to.eq(1);
    expect(taskQueue.peek()).to.eq(1);
  });

  it("should only allow unique IDs", () => {
    const taskQueue = new Queue<number>();
    taskQueue.enqueue("1", 1);
    expect(() => taskQueue.enqueue("1", 1)).to.throw("Queue IDs must be unique");
  });

  it("should error when trying to remove a non-existent item", () => {
    const taskQueue = new Queue<number>();
    expect(() => taskQueue.remove("1")).to.throw("Trying to remove a task that doesn't exist");
  });

  it("should be able to remove an item when it is the only thing in the queue", () => {
    const taskQueue = new Queue<number>();
    taskQueue.enqueue("1", 1);
    taskQueue.remove("1");
    taskQueue.enqueue("1", 1);
    expect(taskQueue.dequeue()).to.eq(1);
  });

  it("should properly determine if the queue is empty", () => {
    const taskQueue = new Queue<number>();
    expect(taskQueue.isEmpty()).to.eq(true);
    taskQueue.enqueue("1", 1);
    expect(taskQueue.isEmpty()).to.eq(false);
    taskQueue.dequeue();
    expect(taskQueue.isEmpty()).to.eq(true);
  });

  it("should report the correct size", () => {
    const taskQueue = new Queue<number>();
    taskQueue.enqueue("1", 1);
    taskQueue.remove("1");
    taskQueue.enqueue("1", 1);
    expect(taskQueue.size()).to.eq(1);
  });

  it("should error if at capacity", () => {
    const taskQueue = new Queue<number>(1);
    taskQueue.enqueue("1", 1);
    expect(() => taskQueue.enqueue("2", 2)).to.throw("Queue has reached capacity");
  });

  it("should return all items", () => {
    const taskQueue = new Queue<number>();
    taskQueue.enqueue("1", 1);
    taskQueue.enqueue("2", 2);
    expect(taskQueue.getAll()).to.deep.eq([1, 2]);
  });
});

describe("Task Queue", () => {
  const TEST_RETRY_CONFIG: RetryConfig = {
    maxAttempts: 10,
    maxRetrySeconds: 30,
    maxBackoffSeconds: 40,
    maxDoublings: 2,
    minBackoffSeconds: 2,
  };

  const TEST_RATE_LIMITS: RateLimits = {
    maxConcurrentDispatches: 1,
    maxDispatchesPerSecond: 2,
  };

  const TEST_TASK_QUEUE_CONFIG: TaskQueueConfig = {
    retryConfig: TEST_RETRY_CONFIG,
    rateLimits: TEST_RATE_LIMITS,
    timeoutSeconds: 0,
    retry: false,
    defaultUri: "http://website.com/",
  };

  const TEST_TASK_QUEUE_NAME = "task-queue";

  const mockTask: Task = {
    name: "",
    httpRequest: {
      url: "http://website.com/",
      oidcToken: { serviceAccountEmail: "test-user@email.com" },
      body: { test: "test" },
      headers: {},
    },
  };

  const mockMetadata: EmulatedTaskMetadata = {
    currentAttempt: 1,
    currentBackoff: 0,
    startTime: 0,
    status: TaskStatus.NOT_STARTED,
    lastRunTime: null,
    executionCount: 0,
    previousResponse: null,
  };

  const mockEmulatedTask: EmulatedTask = {
    task: mockTask,
    metadata: mockMetadata,
  };

  let TEST_TASK: EmulatedTask;
  const NOW = 1000 * 60;

  let dateStub: sinon.SinonStub;

  beforeEach(() => {
    TEST_TASK = _.cloneDeep(mockEmulatedTask);
    TEST_TASK.metadata.currentBackoff = 0;
    dateStub = sinon.stub(Date, "now").returns(NOW);
  });

  afterEach(() => {
    dateStub.restore();
  });

  // Handle Retry Tests
  describe("Retry", () => {
    it("should update retried task status to not started", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      TEST_TASK.metadata.status = TaskStatus.RETRY;
      taskQueue.setDispatch([TEST_TASK]);
      taskQueue.handleRetry(0);
      expect(TEST_TASK.metadata.status).to.be.eq(TaskStatus.NOT_STARTED);
    });

    it("should update retried task status to failed when max attempts are reached", () => {
      const config = _.cloneDeep(TEST_TASK_QUEUE_CONFIG);
      config.retryConfig.maxRetrySeconds = null;

      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, config);
      TEST_TASK.metadata.status = TaskStatus.RETRY;
      TEST_TASK.metadata.currentAttempt = 11;
      taskQueue.setDispatch([TEST_TASK]);
      taskQueue.handleRetry(0);
      expect(TEST_TASK.metadata.status).to.be.eq(TaskStatus.FAILED);
    });

    it("should update retried task status to failed when max attempts and max time are reached", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      TEST_TASK.metadata.status = TaskStatus.RETRY;
      TEST_TASK.metadata.currentAttempt = 11;
      TEST_TASK.metadata.startTime = NOW - (1000 * 30 + 1);
      taskQueue.setDispatch([TEST_TASK]);
      taskQueue.handleRetry(0);
      expect(TEST_TASK.metadata.status).to.be.eq(TaskStatus.FAILED);
    });

    it("should double retry time", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      TEST_TASK.metadata.status = TaskStatus.RETRY;
      taskQueue.setDispatch([TEST_TASK]);
      taskQueue.handleRetry(0);
      expect(TEST_TASK.metadata.currentBackoff).to.be.eq(2);
      taskQueue.handleRetry(0);
      expect(TEST_TASK.metadata.currentBackoff).to.be.eq(4);
      taskQueue.handleRetry(0);
      expect(TEST_TASK.metadata.currentBackoff).to.be.eq(8);
    });

    it("should increment the attempt number", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      TEST_TASK.metadata.status = TaskStatus.RETRY;
      taskQueue.setDispatch([TEST_TASK]);
      taskQueue.handleRetry(0);
      expect(TEST_TASK.metadata.currentAttempt).to.be.eq(2);
    });

    it("shouldn't exceed the max backoff seconds", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      TEST_TASK.metadata.status = TaskStatus.RETRY;
      TEST_TASK.metadata.currentAttempt = 9;
      taskQueue.setDispatch([TEST_TASK]);
      taskQueue.handleRetry(0);
      expect(TEST_TASK.metadata.currentBackoff).to.be.eq(40);
    });

    it("should increase by a constant when doublings have maxxed", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      TEST_TASK.metadata.status = TaskStatus.RETRY;
      TEST_TASK.metadata.currentAttempt = 5;
      // 1 -> 2
      // 2 -> 4
      // 3 -> 8
      // 4 -> 16
      // 5 -> 24
      taskQueue.setDispatch([TEST_TASK]);
      taskQueue.handleRetry(0);
      expect(TEST_TASK.metadata.currentBackoff).to.be.eq(24);
      taskQueue.handleRetry(0);
      expect(TEST_TASK.metadata.currentBackoff).to.be.eq(32);
    });

    it("should throw if task doesn't exist", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      taskQueue.setDispatch([TEST_TASK, null]);
      expect(() => taskQueue.handleRetry(1)).to.throw("Trying to retry a nonexistent task");
    });
  });

  describe("Run Task", () => {
    afterEach(() => {
      nock.cleanAll();
    });

    it("should call the task url", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      nock("http://website.com").post("/").reply(200);
      taskQueue.setDispatch([TEST_TASK]);
      const res = taskQueue.runTask(0).then(() => {
        expect(nock.isDone()).to.be.true;
      });
      return res;
    });

    it("Should wait until the backoff time has elapsed", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      TEST_TASK.metadata.lastRunTime = NOW - 1000;
      TEST_TASK.metadata.currentBackoff = 3;

      nock("http://website.com").post("/").reply(200);
      taskQueue.setDispatch([TEST_TASK]);

      const res = taskQueue.runTask(0).then(() => {
        expect(nock.isDone()).to.be.false;
      });
      return res;
    });

    it("Should run if the backoff time has elapsed", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      TEST_TASK.metadata.lastRunTime = NOW - 3 * 1000;
      TEST_TASK.metadata.currentBackoff = 2;

      nock("http://website.com").post("/").reply(200);
      taskQueue.setDispatch([TEST_TASK]);
      const res = taskQueue.runTask(0).then(() => {
        expect(nock.isDone()).to.be.true;
      });
      return res;
    });

    it("should properly update metadata on success", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      nock("http://website.com").post("/").reply(200);
      taskQueue.setDispatch([TEST_TASK]);
      const res = taskQueue.runTask(0).then(() => {
        expect(TEST_TASK.metadata.status).to.be.eq(TaskStatus.FINISHED);
      });
      return res;
    });

    it("should properly update metadata on failure", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      nock("http://website.com").post("/").reply(500);
      taskQueue.setDispatch([TEST_TASK]);
      const res = taskQueue.runTask(0).then(() => {
        expect(TEST_TASK.metadata.status).to.be.eq(TaskStatus.RETRY);
        expect(TEST_TASK.metadata.lastRunTime).to.be.eq(NOW);
      });
      return res;
    });

    it("should throw if task doesn't exist", async () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      taskQueue.setDispatch([TEST_TASK, null]);
      await expect(taskQueue.runTask(1)).to.be.rejectedWith(
        "Trying to dispatch a nonexistent task",
      );
    });
  });

  describe("enqueue", () => {
    it("should set the proper task uri", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      const task = _.cloneDeep(TEST_TASK.task);
      taskQueue.enqueue(task);
      expect(task.httpRequest.url).to.be.eq(TEST_TASK_QUEUE_CONFIG.defaultUri);
    });
  });

  describe("Dispatch Tasks", () => {
    it("should move the first task in the queue to the dispatch", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      const task = _.cloneDeep(TEST_TASK.task);
      taskQueue.enqueue(task);
      taskQueue.setTokens(1);
      taskQueue.dispatchTasks();
      expect(taskQueue.getDispatch()[0]!.task).to.deep.eq(task);
    });

    it("should not dispatch tasks if the queue has no tokens", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      const task = _.cloneDeep(TEST_TASK.task);
      taskQueue.enqueue(task);
      taskQueue.setTokens(0);
      taskQueue.dispatchTasks();
      expect(taskQueue.getDispatch()[0]).to.be.eq(null);
    });

    it("should not dispatch tasks if the dispatch is full", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      const task1 = _.cloneDeep(TEST_TASK.task);
      const task2 = _.cloneDeep(TEST_TASK.task);
      task1.name = "task1";
      task2.name = "task2";
      taskQueue.enqueue(task1);
      taskQueue.enqueue(task2);
      taskQueue.setTokens(1);
      taskQueue.dispatchTasks();
      expect(taskQueue.getDispatch().map((et) => et?.task)).to.deep.eq([task1]);
    });

    it("should fill up empty dispatch slots", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      const task1 = _.cloneDeep(TEST_TASK.task);
      task1.name = "task1";
      taskQueue.enqueue(task1);
      taskQueue.setDispatch([TEST_TASK, null, TEST_TASK]);
      taskQueue.setTokens(1);
      taskQueue.dispatchTasks();
      expect(taskQueue.getDispatch().map((et) => et?.task)).to.deep.eq([
        TEST_TASK.task,
        task1,
        TEST_TASK.task,
      ]);
    });
  });

  describe("parseScheduleTimeMs", () => {
    it("should return undefined when scheduleTime is omitted, null, or empty", () => {
      expect(parseScheduleTimeMs(undefined)).to.be.undefined;
      expect(parseScheduleTimeMs(null)).to.be.undefined;
      expect(parseScheduleTimeMs("")).to.be.undefined;
    });

    it("should parse RFC3339 timestamps including fractional seconds and offsets", () => {
      expect(parseScheduleTimeMs("2014-10-02T15:01:23Z")).to.eq(Date.parse("2014-10-02T15:01:23Z"));
      expect(parseScheduleTimeMs("2014-10-02t15:01:23z")).to.eq(Date.parse("2014-10-02T15:01:23Z"));
      expect(parseScheduleTimeMs("2014-10-02T15:01:23.5Z")).to.eq(
        Date.parse("2014-10-02T15:01:23.500Z"),
      );
      expect(parseScheduleTimeMs("2014-10-02T15:01:23.045123456Z")).to.eq(
        Date.parse("2014-10-02T15:01:23.045Z"),
      );
      expect(parseScheduleTimeMs("2014-10-02T15:01:23+02:00")).to.eq(
        Date.parse("2014-10-02T13:01:23Z"),
      );
      expect(parseScheduleTimeMs("2014-10-02T15:01:23.25-05:30")).to.eq(
        Date.parse("2014-10-02T20:31:23.250Z"),
      );
      expect(parseScheduleTimeMs("2014-10-02T15:01:23-00:00")).to.eq(
        Date.parse("2014-10-02T15:01:23Z"),
      );
      expect(parseScheduleTimeMs("2024-02-29T12:00:00Z")).to.eq(Date.parse("2024-02-29T12:00:00Z"));
      expect(parseScheduleTimeMs("0001-01-01T00:00:00Z")).to.eq(Date.parse("0001-01-01T00:00:00Z"));
    });

    it("should throw 400 FirebaseError on invalid RFC3339 timestamps", () => {
      const invalidTimestamps = [
        "not-a-timestamp",
        "2026-02-01",
        "2026-02-01T12:00:00",
        "2026-02-01T12:00Z",
        "2026-02-01 12:00:00Z",
        "2026-02-01T12:00:00.Z",
        "2026-02-01T12:00:00.1234567890Z",
        "2026-02-30T12:00:00Z",
        "2026-02-29T12:00:00Z",
        "2026-04-31T00:00:00Z",
        "2026-00-01T00:00:00Z",
        "2026-13-01T00:00:00Z",
        "2026-01-00T00:00:00Z",
        "2026-01-01T24:00:00Z",
        "2026-01-01T12:60:00Z",
        "2026-01-01T12:00:60Z",
        "2026-01-01T12:00:00+24:00",
        "2026-01-01T12:00:00-01:60",
        "2026-01-01T12:00:00+0200",
        " 2026-01-01T12:00:00Z",
      ];
      for (const value of invalidTimestamps) {
        expect(() => parseScheduleTimeMs(value), value)
          .to.throw(FirebaseError, `Invalid scheduleTime timestamp: ${value}`)
          .with.property("status", 400);
      }
    });

    it("should throw 400 FirebaseError on non-string scheduleTime values", () => {
      for (const value of [12345, true, {}]) {
        expect(() => parseScheduleTimeMs(value))
          .to.throw(FirebaseError, "Invalid scheduleTime timestamp: expected string")
          .with.property("status", 400);
      }
    });
  });

  describe("Scheduled Tasks", () => {
    it("should hold a task until its scheduleTime has arrived", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      const task = _.cloneDeep(TEST_TASK.task);
      task.name = "scheduled-task";
      task.scheduleTime = new Date(NOW + 10_000).toISOString();

      taskQueue.enqueue(task);
      taskQueue.setTokens(1);
      expect(taskQueue.isActive()).to.be.false;
      expect(taskQueue.nextScheduledTime()).to.eq(NOW + 10_000);
      expect(taskQueue.getStatistics().numberOfTasks).to.eq(1);

      taskQueue.dispatchTasks();
      expect(taskQueue.getDispatch()[0]).to.be.null;

      dateStub.returns(NOW + 9_999);
      expect(taskQueue.isActive()).to.be.false;
      taskQueue.dispatchTasks();
      expect(taskQueue.getDispatch()[0]).to.be.null;

      dateStub.returns(NOW + 10_000);
      expect(taskQueue.isActive()).to.be.true;
      taskQueue.dispatchTasks();
      expect(taskQueue.getDispatch()[0]?.task.name).to.eq("scheduled-task");
      expect(taskQueue.nextScheduledTime()).to.be.undefined;
      expect(taskQueue.getStatistics().numberOfTasks).to.eq(0);
    });

    it("should dispatch tasks with past or current scheduleTime immediately", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      const pastTask = _.cloneDeep(TEST_TASK.task);
      pastTask.name = "past-task";
      pastTask.scheduleTime = new Date(NOW - 5_000).toISOString();

      taskQueue.enqueue(pastTask);
      taskQueue.setTokens(1);
      expect(taskQueue.isActive()).to.be.true;
      taskQueue.dispatchTasks();
      expect(taskQueue.getDispatch()[0]?.task.name).to.eq("past-task");
    });

    it("should not let future scheduled tasks block immediate or earlier scheduled tasks", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, {
        ...TEST_TASK_QUEUE_CONFIG,
        rateLimits: { maxConcurrentDispatches: 3, maxDispatchesPerSecond: 10 },
      });

      const laterTask = _.cloneDeep(TEST_TASK.task);
      laterTask.name = "later";
      laterTask.scheduleTime = new Date(NOW + 30_000).toISOString();

      const soonerTask = _.cloneDeep(TEST_TASK.task);
      soonerTask.name = "sooner";
      soonerTask.scheduleTime = new Date(NOW + 10_000).toISOString();

      const immediateTask = _.cloneDeep(TEST_TASK.task);
      immediateTask.name = "immediate";

      taskQueue.enqueue(laterTask);
      taskQueue.enqueue(soonerTask);
      taskQueue.enqueue(immediateTask);
      taskQueue.setTokens(3);

      taskQueue.dispatchTasks();
      expect(
        taskQueue
          .getDispatch()
          .filter((et) => et !== null)
          .map((et) => et?.task.name),
      ).to.deep.eq(["immediate"]);

      dateStub.returns(NOW + 10_000);
      taskQueue.dispatchTasks();
      expect(
        taskQueue
          .getDispatch()
          .filter((et) => et !== null)
          .map((et) => et?.task.name),
      ).to.have.members(["immediate", "sooner"]);

      dateStub.returns(NOW + 30_000);
      taskQueue.dispatchTasks();
      expect(
        taskQueue
          .getDispatch()
          .filter((et) => et !== null)
          .map((et) => et?.task.name),
      ).to.have.members(["immediate", "sooner", "later"]);
    });

    it("should preserve FIFO order for tasks with the same scheduleTime", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, {
        ...TEST_TASK_QUEUE_CONFIG,
        rateLimits: { maxConcurrentDispatches: 2, maxDispatchesPerSecond: 10 },
      });
      const scheduledAt = new Date(NOW + 5_000).toISOString();

      const first = _.cloneDeep(TEST_TASK.task);
      first.name = "first";
      first.scheduleTime = scheduledAt;

      const second = _.cloneDeep(TEST_TASK.task);
      second.name = "second";
      second.scheduleTime = scheduledAt;

      taskQueue.enqueue(first);
      taskQueue.enqueue(second);

      dateStub.returns(NOW + 5_000);
      taskQueue.setTokens(1);
      taskQueue.dispatchTasks();
      expect(
        taskQueue
          .getDispatch()
          .filter((et) => et !== null)
          .map((et) => et?.task.name),
      ).to.deep.eq(["first"]);

      taskQueue.setTokens(1);
      taskQueue.dispatchTasks();
      expect(
        taskQueue
          .getDispatch()
          .filter((et) => et !== null)
          .map((et) => et?.task.name),
      ).to.have.members(["first", "second"]);
    });

    it("should delete a future scheduled task before its scheduleTime", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      const task = _.cloneDeep(TEST_TASK.task);
      task.name = "to-delete";
      task.scheduleTime = new Date(NOW + 10_000).toISOString();

      taskQueue.enqueue(task);
      expect(taskQueue.getStatistics().numberOfTasks).to.eq(1);

      taskQueue.delete("to-delete");
      expect(taskQueue.getStatistics().numberOfTasks).to.eq(0);
      expect(taskQueue.nextScheduledTime()).to.be.undefined;

      dateStub.returns(NOW + 10_000);
      taskQueue.setTokens(1);
      taskQueue.dispatchTasks();
      expect(taskQueue.getDispatch()[0]).to.be.null;
    });

    it("should dispatch tasks with null scheduleTime immediately", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      const task = _.cloneDeep(TEST_TASK.task);
      task.name = "null-time";
      task.scheduleTime = null as unknown as string;

      taskQueue.enqueue(task);
      taskQueue.setTokens(1);
      expect(taskQueue.isActive()).to.be.true;
      expect(taskQueue.nextScheduledTime()).to.be.undefined;
      taskQueue.dispatchTasks();
      expect(taskQueue.getDispatch()[0]?.task.name).to.eq("null-time");
    });

    it("should throw on invalid scheduleTime during enqueue", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      const task = _.cloneDeep(TEST_TASK.task);
      task.name = "invalid-time";
      task.scheduleTime = "not-a-date";

      expect(() => taskQueue.enqueue(task)).to.throw("Invalid scheduleTime timestamp: not-a-date");
    });

    it("should throw 429 FirebaseError when queue reaches capacity", () => {
      const taskQueue = new TaskQueue(TEST_TASK_QUEUE_NAME, TEST_TASK_QUEUE_CONFIG);
      for (let i = 0; i < 10_000; i++) {
        taskQueue.enqueue({ ...TEST_TASK.task, name: `task-${i}` });
      }
      expect(() => taskQueue.enqueue({ ...TEST_TASK.task, name: "task-overflow" }))
        .to.throw(FirebaseError, "Queue has reached capacity")
        .with.property("status", 429);
    });
  });
});
