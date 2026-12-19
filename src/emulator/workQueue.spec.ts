import { expect } from "chai";

import { WorkQueue } from "./workQueue";
import { FunctionsExecutionMode } from "./types";

function resolveIn(ms: number) {
  if (ms === 0) {
    return Promise.resolve();
  }

  return new Promise((res) => {
    setTimeout(res, ms);
  });
}

describe("WorkQueue", () => {
  describe("mode=AUTO", () => {
    const MAX_PARALLEL = 10;
    let queue: WorkQueue;

    beforeEach(() => {
      queue = new WorkQueue(FunctionsExecutionMode.AUTO, MAX_PARALLEL);
      // Runs until afterEach calls stop().
      void queue.start();
    });

    afterEach(() => {
      if (queue) {
        queue.stop();
      }
    });

    it("never runs a job immediately", async () => {
      let hasRun = false;
      const work = () => {
        hasRun = true;
        return Promise.resolve();
      };

      queue.submit(work);
      expect(!hasRun, "hasRun=false");
      await resolveIn(10);
      expect(hasRun, "hasRun=true");
    });

    it("runs two jobs", async () => {
      let hasRun1 = false;
      const work1 = () => {
        hasRun1 = true;
        return Promise.resolve();
      };

      let hasRun2 = false;
      const work2 = () => {
        hasRun2 = true;
        return Promise.resolve();
      };

      queue.submit(work1);
      queue.submit(work2);

      expect(!hasRun1, "hasRun1=false");
      expect(!hasRun2, "hasRun2=false");
      await resolveIn(10);

      expect(hasRun1 && hasRun2, "hasRun1 && hasRun2");
    });

    it("never runs more than the maximum allowed parallel work", async () => {
      let numRun = 0;
      const timePerJob = 5;

      const numJobs = MAX_PARALLEL * 2;
      for (let i = 0; i < numJobs; i++) {
        const work = () => {
          numRun++;
          return resolveIn(timePerJob);
        };
        queue.submit(work);
      }

      await resolveIn(timePerJob - 1);
      expect(queue.getState().workRunningCount).to.eq(MAX_PARALLEL);

      await resolveIn(numJobs * timePerJob + 10);
      expect(numRun).to.eq(numJobs);
    });

    it("skips blocked work items until notified so runnable items proceed", async () => {
      const order: string[] = [];
      let allowBlocked = false;

      queue.submit(
        Object.assign(
          () => {
            order.push("blocked");
            return Promise.resolve();
          },
          {
            type: "blocked",
            canRun: () => allowBlocked,
          },
        ),
      );
      queue.submit(
        Object.assign(
          () => {
            order.push("unblocked");
            return Promise.resolve();
          },
          {
            type: "unblocked",
            canRun: () => true,
          },
        ),
      );

      await resolveIn(20);
      expect(order).to.deep.equal(["unblocked"]);

      allowBlocked = true;
      queue.notify();
      await resolveIn(20);
      expect(order).to.deep.equal(["unblocked", "blocked"]);
    });
  });

  describe("mode=SEQUENTIAL", () => {
    let queue: WorkQueue;
    beforeEach(() => {
      queue = new WorkQueue(FunctionsExecutionMode.SEQUENTIAL);
      // Runs until afterEach calls stop().
      void queue.start();
    });

    afterEach(() => {
      if (queue) {
        queue.stop();
      }
    });

    it("finishes one job before running another", async () => {
      const timeout = 50;

      let hasRun1 = false;
      const work1 = async () => {
        await resolveIn(timeout);
        hasRun1 = true;
      };

      let hasRun2 = false;
      const work2 = async () => {
        await resolveIn(timeout);
        hasRun2 = true;
      };

      queue.submit(work1);
      queue.submit(work2);

      await resolveIn(timeout + 10);

      expect(hasRun1, "job 1 finished");
      expect(!hasRun2, "job 2 not finished");

      await resolveIn(timeout + 10);
      expect(hasRun2, "both jobs finished");
    });

    it("proceeds even if a job errors out", () => {
      let hasRun1 = false;
      const work1 = () => {
        hasRun1 = true;
        return Promise.reject(new Error("job failed"));
      };

      let hasRun2 = false;
      const work2 = () => {
        hasRun2 = true;
        return Promise.resolve();
      };

      queue.submit(work1);
      queue.submit(work2);

      expect(hasRun1, "hasRun1");
      expect(hasRun2, "hasRun2");
    });
  });
});
