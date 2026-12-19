import * as httpMocks from "node-mocks-http";
import * as sinon from "sinon";
import * as http from "http";
import { PassThrough } from "stream";
import { expect } from "chai";
import { FunctionsRuntimeInstance, IPCConn } from "./functionsEmulator";
import { EventEmitter } from "events";
import { RuntimeWorker, RuntimeWorkerPool, RuntimeWorkerState } from "./functionsRuntimeWorker";
import { EmulatedTriggerDefinition } from "./functionsEmulatorShared";
import { EmulatorLog, FunctionsExecutionMode } from "./types";
import { ChildProcess } from "child_process";

/**
 * Fake runtime instance we can use to simulate different subprocess conditions.
 * It automatically fails or succeeds 10ms after being given work to do.
 */
class MockRuntimeInstance implements FunctionsRuntimeInstance {
  process: ChildProcess;
  metadata: { [key: string]: any } = {};
  events: EventEmitter = new EventEmitter();
  exit: Promise<number>;
  cwd = "/home/users/dir";
  conn = new IPCConn("/path/to/socket/foo.sock");

  constructor() {
    this.exit = new Promise((resolve) => {
      this.events.on("exit", resolve);
    });
    this.process = new EventEmitter() as ChildProcess;
    this.process.kill = () => {
      this.events.emit("log", new EmulatorLog("SYSTEM", "runtime-status", "killed"));
      this.process.emit("exit");
      return true;
    };
  }
}

/**
 * Test helper to count worker state transitions.
 */
class WorkerStateCounter {
  counts: { [state in RuntimeWorkerState]: number } = {
    CREATED: 0,
    IDLE: 0,
    BUSY: 0,
    FINISHING: 0,
    FINISHED: 0,
  };

  constructor(worker: RuntimeWorker) {
    this.increment(worker.state);
    worker.stateEvents.on(RuntimeWorkerState.CREATED, () => {
      this.increment(RuntimeWorkerState.CREATED);
    });
    worker.stateEvents.on(RuntimeWorkerState.IDLE, () => {
      this.increment(RuntimeWorkerState.IDLE);
    });
    worker.stateEvents.on(RuntimeWorkerState.BUSY, () => {
      this.increment(RuntimeWorkerState.BUSY);
    });
    worker.stateEvents.on(RuntimeWorkerState.FINISHING, () => {
      this.increment(RuntimeWorkerState.FINISHING);
    });
    worker.stateEvents.on(RuntimeWorkerState.FINISHED, () => {
      this.increment(RuntimeWorkerState.FINISHED);
    });
  }

  private increment(state: RuntimeWorkerState) {
    this.counts[state]++;
  }

  get total() {
    return (
      this.counts.CREATED +
      this.counts.IDLE +
      this.counts.BUSY +
      this.counts.FINISHING +
      this.counts.FINISHED
    );
  }
}

function mockTrigger(
  id: string,
  overrides: Partial<EmulatedTriggerDefinition> = {},
): EmulatedTriggerDefinition {
  return {
    id,
    name: id,
    entryPoint: id,
    region: "us-central1",
    platform: "gcfv2",
    ...overrides,
  };
}

describe("FunctionsRuntimeWorker", () => {
  let requestStub: sinon.SinonStub;

  beforeEach(() => {
    requestStub = sinon.stub(http, "request");
  });

  afterEach(() => {
    requestStub.restore();
  });

  function mockSuccessfulRequest(statusCode = 200, body = "") {
    requestStub.callsFake((options: any, callback: any) => {
      const mockRes = new PassThrough();
      (mockRes as any).statusCode = statusCode;
      (mockRes as any).headers = {};

      const mockReq = new PassThrough();
      if (callback) {
        process.nextTick(() => {
          callback(mockRes);
          mockRes.push(body);
          mockRes.push(null);
        });
      }
      return mockReq as any;
    });
  }

  function mockFailedRequest(err: Error) {
    requestStub.callsFake(() => {
      const mockReq = new PassThrough();
      process.nextTick(() => {
        mockReq.emit("error", err);
      });
      return mockReq as any;
    });
  }

  describe("RuntimeWorker", () => {
    it("goes from created --> idle --> busy --> idle in normal operation", async () => {
      mockSuccessfulRequest(200);

      const worker = new RuntimeWorker("trigger", new MockRuntimeInstance(), {});
      const counter = new WorkerStateCounter(worker);

      worker.readyForWork();
      await worker.request(
        { method: "GET", path: "/" },
        httpMocks.createResponse({ eventEmitter: EventEmitter }),
      );

      expect(counter.counts.CREATED).to.eql(1);
      expect(counter.counts.BUSY).to.eql(1);
      expect(counter.counts.IDLE).to.eql(2);
      expect(counter.total).to.eql(4);
    });

    it("goes from created --> idle --> busy --> finished when there's an error", async () => {
      mockFailedRequest(new Error("boom"));

      const worker = new RuntimeWorker("trigger", new MockRuntimeInstance(), {});
      const counter = new WorkerStateCounter(worker);

      worker.readyForWork();
      await worker.request(
        { method: "GET", path: "/" },
        httpMocks.createResponse({ eventEmitter: EventEmitter }),
      );

      expect(counter.counts.CREATED).to.eql(1);
      expect(counter.counts.IDLE).to.eql(1);
      expect(counter.counts.BUSY).to.eql(1);
      expect(counter.counts.FINISHED).to.eql(1);
      expect(counter.total).to.eql(4);
    });

    it("goes from created --> busy --> finishing --> finished when marked", async () => {
      mockFailedRequest(new Error("boom"));

      const worker = new RuntimeWorker("trigger", new MockRuntimeInstance(), {});
      const counter = new WorkerStateCounter(worker);

      worker.readyForWork();
      const resp = httpMocks.createResponse({ eventEmitter: EventEmitter });
      resp.on("end", () => {
        worker.state = RuntimeWorkerState.FINISHING;
      });
      await worker.request({ method: "GET", path: "/" }, resp);

      expect(counter.counts.CREATED).to.eql(1);
      expect(counter.counts.IDLE).to.eql(1);
      expect(counter.counts.BUSY).to.eql(1);
      expect(counter.counts.FINISHING).to.eql(1);
      expect(counter.counts.FINISHED).to.eql(1);
      expect(counter.total).to.eql(5);
    });
  });

  describe("RuntimeWorkerPool", () => {
    it("properly manages a single worker", async () => {
      mockSuccessfulRequest(200);

      const pool = new RuntimeWorkerPool();
      const triggerId = "region-trigger1";

      // No idle workers to begin
      expect(pool.getIdleWorker(triggerId)).to.be.undefined;

      // Add a worker and make sure it's there
      const worker = pool.addWorker(mockTrigger(triggerId), new MockRuntimeInstance(), {});
      worker.readyForWork();
      const triggerWorkers = pool.getTriggerWorkers(triggerId);
      expect(triggerWorkers.length).length.to.eq(1);
      expect(pool.getIdleWorker(triggerId)).to.eql(worker);

      const resp = httpMocks.createResponse({ eventEmitter: EventEmitter });
      resp.on("end", () => {
        // Finished sending response. About to go back to IDLE state.
        expect(pool.getIdleWorker(triggerId)).to.be.undefined;
      });
      await worker.request({ method: "GET", path: "/" }, resp);

      // Completed handling request. Worker should be IDLE again.
      expect(pool.getIdleWorker(triggerId)).to.eql(worker);
    });

    it("does not consider failed workers idle", async () => {
      const pool = new RuntimeWorkerPool();
      const triggerId = "trigger1";

      // No idle workers to begin
      expect(pool.getIdleWorker(triggerId)).to.be.undefined;

      // Add a worker to the pool that's destined to fail.
      mockFailedRequest(new Error("boom"));
      const worker = pool.addWorker(mockTrigger(triggerId), new MockRuntimeInstance(), {});
      worker.readyForWork();
      expect(pool.getIdleWorker(triggerId)).to.eql(worker);

      // Send request to the worker. Request should fail, killing the worker.
      await worker.request(
        { method: "GET", path: "/" },
        httpMocks.createResponse({ eventEmitter: EventEmitter }),
      );

      // Confirm there are no idle workers.
      expect(pool.getIdleWorker(triggerId)).to.be.undefined;
    });

    it("exit() kills idle and busy workers", async () => {
      const pool = new RuntimeWorkerPool();
      const triggerId = "trigger1";

      const busyWorker = pool.addWorker(mockTrigger(triggerId), new MockRuntimeInstance(), {});
      busyWorker.readyForWork();
      const busyWorkerCounter = new WorkerStateCounter(busyWorker);

      const idleWorker = pool.addWorker(mockTrigger(triggerId), new MockRuntimeInstance(), {});
      idleWorker.readyForWork();
      const idleWorkerCounter = new WorkerStateCounter(idleWorker);

      // Add a worker to the pool that's destined to fail.
      mockSuccessfulRequest(200);
      const resp = httpMocks.createResponse({ eventEmitter: EventEmitter });
      resp.on("end", () => {
        pool.exit();
      });
      await busyWorker.request({ method: "GET", path: "/" }, resp);

      expect(busyWorkerCounter.counts.IDLE).to.eql(1);
      expect(busyWorkerCounter.counts.BUSY).to.eql(1);
      expect(busyWorkerCounter.counts.FINISHED).to.eql(1);
      expect(busyWorkerCounter.total).to.eql(3);

      expect(idleWorkerCounter.counts.IDLE).to.eql(1);
      expect(idleWorkerCounter.counts.FINISHED).to.eql(1);
      expect(idleWorkerCounter.total).to.eql(2);
    });

    it("refresh() kills idle workers and marks busy ones as finishing", async () => {
      const pool = new RuntimeWorkerPool();
      const triggerId = "trigger1";

      const busyWorker = pool.addWorker(mockTrigger(triggerId), new MockRuntimeInstance(), {});
      busyWorker.readyForWork();
      const busyWorkerCounter = new WorkerStateCounter(busyWorker);

      const idleWorker = pool.addWorker(mockTrigger(triggerId), new MockRuntimeInstance(), {});
      idleWorker.readyForWork();
      const idleWorkerCounter = new WorkerStateCounter(idleWorker);

      // Add a worker to the pool that's destined to fail.
      mockSuccessfulRequest(200);
      const resp = httpMocks.createResponse({ eventEmitter: EventEmitter });
      resp.on("end", () => {
        pool.refresh();
      });
      await busyWorker.request({ method: "GET", path: "/" }, resp);

      expect(busyWorkerCounter.counts.BUSY).to.eql(1);
      expect(busyWorkerCounter.counts.FINISHING).to.eql(1);
      expect(busyWorkerCounter.counts.FINISHED).to.eql(1);

      expect(idleWorkerCounter.counts.IDLE).to.eql(1);
      expect(idleWorkerCounter.counts.FINISHING).to.eql(1);
      expect(idleWorkerCounter.counts.FINISHED).to.eql(1);
    });

    it("gives assigns all triggers to the same worker in sequential mode", async () => {
      mockSuccessfulRequest(200);

      const triggerId1 = "region-abc";
      const triggerId2 = "region-def";

      const pool = new RuntimeWorkerPool(FunctionsExecutionMode.SEQUENTIAL);
      const worker = pool.addWorker(mockTrigger(triggerId1), new MockRuntimeInstance(), {});
      worker.readyForWork();

      const resp = httpMocks.createResponse({ eventEmitter: EventEmitter });
      resp.on("end", () => {
        expect(pool.readyForWork(triggerId1)).to.be.false;
        expect(pool.readyForWork(triggerId2)).to.be.false;
      });
      await worker.request({ method: "GET", path: "/" }, resp);

      expect(pool.readyForWork(triggerId1)).to.be.true;
      expect(pool.readyForWork(triggerId2)).to.be.true;
    });

    it("routes concurrent requests to the same worker up to trigger concurrency", async () => {
      const pool = new RuntimeWorkerPool();
      const trigger = mockTrigger("region-concurrent", { concurrency: 3, maxInstances: 1 });

      const activeResolvers: Array<() => void> = [];
      requestStub.callsFake((_options: unknown, callback: (res: PassThrough) => void) => {
        const mockRes = new PassThrough();
        (mockRes as unknown as { statusCode: number }).statusCode = 200;
        (mockRes as unknown as { headers: Record<string, string> }).headers = {};
        const mockReq = new PassThrough();
        process.nextTick(() => {
          callback(mockRes);
          activeResolvers.push(() => {
            mockRes.push("ok");
            mockRes.push(null);
          });
        });
        return mockReq as unknown as http.ClientRequest;
      });

      let startCalls = 0;
      const startWorker = async (): Promise<RuntimeWorker> => {
        startCalls++;
        const w = pool.addWorker(trigger, new MockRuntimeInstance(), {});
        w.readyForWork();
        return w;
      };

      const w1 = await pool.acquireWorker({ trigger, startWorker });
      const w2 = await pool.acquireWorker({ trigger, startWorker });
      const w3 = await pool.acquireWorker({ trigger, startWorker });
      expect(startCalls).to.equal(1);
      expect(w1).to.equal(w2);
      expect(w2).to.equal(w3);
      expect(w1.activeRequestCount).to.equal(3);
      expect(w1.hasCapacity()).to.be.false;
      expect(pool.canAcceptWork(trigger)).to.be.false;

      // Fourth request queues until one of the three completes.
      let fourthAcquired = false;
      const fourthPromise = pool.acquireWorker({ trigger, startWorker }).then((w) => {
        fourthAcquired = true;
        return w;
      });

      const p1 = pool.submitWorkerRequest({
        worker: w1,
        req: { method: "GET", path: "/" },
        resp: httpMocks.createResponse({ eventEmitter: EventEmitter }),
        body: undefined,
      });
      const p2 = pool.submitWorkerRequest({
        worker: w2,
        req: { method: "GET", path: "/" },
        resp: httpMocks.createResponse({ eventEmitter: EventEmitter }),
        body: undefined,
      });
      const p3 = pool.submitWorkerRequest({
        worker: w3,
        req: { method: "GET", path: "/" },
        resp: httpMocks.createResponse({ eventEmitter: EventEmitter }),
        body: undefined,
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(activeResolvers).to.have.lengthOf(3);
      expect(fourthAcquired).to.be.false;

      // Complete first request -> fourth request should acquire the freed slot on the same worker.
      activeResolvers[0]();
      await p1;
      const w4 = await fourthPromise;
      expect(fourthAcquired).to.be.true;
      expect(w4).to.equal(w1);
      expect(startCalls).to.equal(1);

      const p4 = pool.submitWorkerRequest({
        worker: w4,
        req: { method: "GET", path: "/" },
        resp: httpMocks.createResponse({ eventEmitter: EventEmitter }),
        body: undefined,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeResolvers[1]();
      activeResolvers[2]();
      activeResolvers[3]();
      await Promise.all([p2, p3, p4]);

      expect(w1.state).to.equal(RuntimeWorkerState.IDLE);
      expect(w1.activeRequestCount).to.equal(0);
    });

    it("enforces maxInstances during concurrent cold starts and scales up to maxInstances", async () => {
      const pool = new RuntimeWorkerPool();
      const trigger = mockTrigger("region-maxinst", { concurrency: 1, maxInstances: 2 });

      let startCalls = 0;
      const startWorker = async (): Promise<RuntimeWorker> => {
        startCalls++;
        await new Promise((resolve) => setTimeout(resolve, 15));
        const w = pool.addWorker(trigger, new MockRuntimeInstance(), {});
        w.readyForWork();
        return w;
      };

      const acquire1 = pool.acquireWorker({ trigger, startWorker });
      const acquire2 = pool.acquireWorker({ trigger, startWorker });
      let thirdResolved = false;
      const acquire3 = pool.acquireWorker({ trigger, startWorker }).then((w) => {
        thirdResolved = true;
        return w;
      });

      const [w1, w2] = await Promise.all([acquire1, acquire2]);
      expect(startCalls).to.equal(2);
      expect(w1).to.not.equal(w2);
      expect(pool.getTriggerWorkers(trigger.id)).to.have.lengthOf(2);
      expect(thirdResolved).to.be.false;

      w1.releaseSlot();
      const w3 = await acquire3;
      expect(thirdResolved).to.be.true;
      expect(w3).to.equal(w1);
      expect(startCalls).to.equal(2);

      w2.releaseSlot();
      w3.releaseSlot();
    });

    it("wakes queued waiters if worker startup fails", async () => {
      const pool = new RuntimeWorkerPool();
      const trigger = mockTrigger("region-fail-start", { concurrency: 1, maxInstances: 1 });

      let attempts = 0;
      const startWorker = async (): Promise<RuntimeWorker> => {
        attempts++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (attempts === 1) {
          throw new Error("startup failed");
        }
        const w = pool.addWorker(trigger, new MockRuntimeInstance(), {});
        w.readyForWork();
        return w;
      };

      const p1 = pool.acquireWorker({ trigger, startWorker }).then(
        () => ({ ok: true }),
        (err: Error) => ({ ok: false, err }),
      );
      const p2 = pool.acquireWorker({ trigger, startWorker });

      const [r1, w2] = await Promise.all([p1, p2]);
      expect(r1.ok).to.be.false;
      expect(attempts).to.equal(2);
      expect(w2.activeRequestCount).to.equal(1);
      w2.releaseSlot();
    });

    it("keeps finishing worker alive during refresh until all concurrent slots complete", async () => {
      const pool = new RuntimeWorkerPool();
      const trigger = mockTrigger("region-refresh-conc", { concurrency: 2 });
      const worker = pool.addWorker(trigger, new MockRuntimeInstance(), {});
      worker.readyForWork();
      const counter = new WorkerStateCounter(worker);

      expect(worker.reserveSlot()).to.be.true;
      expect(worker.reserveSlot()).to.be.true;
      expect(worker.state).to.equal(RuntimeWorkerState.BUSY);

      pool.refresh();
      expect(worker.state).to.equal(RuntimeWorkerState.FINISHING);
      expect(worker.hasCapacity()).to.be.false;

      worker.releaseSlot();
      expect(worker.state).to.equal(RuntimeWorkerState.FINISHING);

      worker.releaseSlot();
      expect(worker.state).to.equal(RuntimeWorkerState.FINISHED);
      expect(counter.counts.FINISHING).to.equal(1);
      expect(counter.counts.FINISHED).to.equal(1);
    });

    it("clamps concurrency to 1 in sequential mode even when trigger sets concurrency", () => {
      const pool = new RuntimeWorkerPool(FunctionsExecutionMode.SEQUENTIAL);
      const trigger = mockTrigger("region-seq", { concurrency: 10, maxInstances: 1 });
      const worker = pool.addWorker(trigger, new MockRuntimeInstance(), {});
      worker.readyForWork();

      expect(worker.maxConcurrency).to.equal(1);
      expect(pool.canStartWorker(trigger)).to.be.true;
    });
  });
});
