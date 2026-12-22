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
    // Like ChildProcess.send(), calls back once the message is written.
    this.process.send = sinon
      .stub()
      .callsFake((message: string, callback: (err: Error | null) => void) => {
        process.nextTick(callback, null);
        return true;
      });
  }

  /**
   * Simulates the runtime reporting that it handled a debug message. The runtime
   * sends this like its other logs: as a line of JSON over IPC.
   */
  handleDebugMsg(): void {
    this.process.emit(
      "message",
      `${new EmulatorLog("SYSTEM", "debug-message-handled", "").toString()}\n`,
    );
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

function mockTrigger(id: string): EmulatedTriggerDefinition {
  return {
    id,
    name: id,
    entryPoint: id,
    region: "us-central1",
    platform: "gcfv2",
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

      const mockReq = Object.assign(new PassThrough(), {
        // Called on requests sent in debug mode.
        setSocketKeepAlive: () => undefined,
        setTimeout: () => undefined,
      });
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

    it("resolves sendDebugMsg only after the runtime has handled the message", async () => {
      const runtime = new MockRuntimeInstance();
      const worker = new RuntimeWorker(undefined, runtime, {});
      worker.readyForWork();
      const logListeners = runtime.events.listenerCount("log");
      const exitListeners = runtime.process.listenerCount("exit");

      let handled = false;
      const sent = worker
        .sendDebugMsg({ functionTarget: "fn", functionSignature: "http" })
        .then(() => {
          handled = true;
        });
      // The message has been written, but the runtime hasn't handled it yet.
      await new Promise((resolve) => setImmediate(resolve));
      expect(handled).to.be.false;

      runtime.handleDebugMsg();
      await sent;

      expect(handled).to.be.true;
      expect(runtime.events.listenerCount("log")).to.eql(logListeners);
      expect(runtime.process.listenerCount("exit")).to.eql(exitListeners);
    });

    it("rejects sendDebugMsg if the runtime exits before handling the message", async () => {
      const runtime = new MockRuntimeInstance();
      const worker = new RuntimeWorker(undefined, runtime, {});
      worker.readyForWork();
      const exitListeners = runtime.process.listenerCount("exit");

      const sent = worker.sendDebugMsg({ functionTarget: "fn", functionSignature: "http" });
      await new Promise((resolve) => setImmediate(resolve));
      runtime.process.kill();

      await expect(sent).to.be.rejectedWith("exited before handling the debug message");
      // When the runtime exits, the worker removes all log listeners, including its own.
      expect(runtime.events.listenerCount("log")).to.eql(0);
      expect(runtime.process.listenerCount("exit")).to.eql(exitListeners);
    });

    it("rejects sendDebugMsg if process.send calls back with an error", async () => {
      const runtime = new MockRuntimeInstance();
      const worker = new RuntimeWorker(undefined, runtime, {});
      worker.readyForWork();
      const logListeners = runtime.events.listenerCount("log");
      const exitListeners = runtime.process.listenerCount("exit");
      runtime.process.send = sinon.stub().callsArgWithAsync(1, new Error("Channel closed"));

      const sent = worker.sendDebugMsg({ functionTarget: "fn", functionSignature: "http" });

      await expect(sent).to.be.rejectedWith("Channel closed");
      expect(runtime.events.listenerCount("log")).to.eql(logListeners);
      expect(runtime.process.listenerCount("exit")).to.eql(exitListeners);
    });

    it("rejects sendDebugMsg if process.send throws", async () => {
      const runtime = new MockRuntimeInstance();
      const worker = new RuntimeWorker(undefined, runtime, {});
      worker.readyForWork();
      const logListeners = runtime.events.listenerCount("log");
      const exitListeners = runtime.process.listenerCount("exit");
      runtime.process.send = sinon.stub().throws(new Error("send failed"));

      const sent = worker.sendDebugMsg({ functionTarget: "fn", functionSignature: "http" });

      await expect(sent).to.be.rejectedWith("send failed");
      expect(runtime.events.listenerCount("log")).to.eql(logListeners);
      expect(runtime.process.listenerCount("exit")).to.eql(exitListeners);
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

    it("sends a request only after the runtime has handled its debug message", async () => {
      mockSuccessfulRequest(200);

      const triggerId = "region-abc";
      const pool = new RuntimeWorkerPool(FunctionsExecutionMode.SEQUENTIAL);
      const runtime = new MockRuntimeInstance();
      const worker = pool.addWorker(mockTrigger(triggerId), runtime, {});
      worker.readyForWork();

      const submitted = pool.submitRequest(
        triggerId,
        { method: "GET", path: "/" },
        httpMocks.createResponse({ eventEmitter: EventEmitter }),
        undefined,
        { functionTarget: "abc", functionSignature: "http" },
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(requestStub.called).to.be.false;

      runtime.handleDebugMsg();
      await submitted;
      expect(requestStub.calledOnce).to.be.true;
    });

    it("responds with a 500 if the runtime exits before handling the debug message", async () => {
      const triggerId = "region-abc";
      const pool = new RuntimeWorkerPool(FunctionsExecutionMode.SEQUENTIAL);
      const runtime = new MockRuntimeInstance();
      const worker = pool.addWorker(mockTrigger(triggerId), runtime, {});
      worker.readyForWork();

      const resp = httpMocks.createResponse({ eventEmitter: EventEmitter });
      const submitted = pool.submitRequest(
        triggerId,
        { method: "GET", path: "/" },
        resp,
        undefined,
        { functionTarget: "abc", functionSignature: "http" },
      );
      runtime.process.kill();

      await expect(submitted).to.be.rejectedWith("exited before handling the debug message");
      expect(resp.statusCode).to.eql(500);
      expect(resp._getData()).to.contain("exited before handling the debug message");
      expect(resp.writableEnded).to.be.true;
      expect(requestStub.called).to.be.false;
    });
  });
});
