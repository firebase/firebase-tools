import { expect } from "chai";

import { TasksEmulator } from "./tasksEmulator";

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
});
