import { expect } from "chai";
import { LogEntry } from "winston";
import * as WebSocket from "ws";
import { LoggingEmulator } from "./loggingEmulator";
import { EmulatorLogger, Verbosity } from "./emulatorLogger";
import { EmulatorLog } from "./types";
import { logger } from "../logger";

function nextMessages(ws: WebSocket, count: number): Promise<LogEntry[]> {
  return new Promise<LogEntry[]>((resolve, reject) => {
    const received: LogEntry[] = [];
    const timeout = setTimeout(() => {
      reject(new Error(`Timeout waiting for ${count} messages (got ${received.length})`));
    }, 5000);

    ws.on("message", (data) => {
      try {
        received.push(JSON.parse(data.toString()) as LogEntry);
        if (received.length === count) {
          clearTimeout(timeout);
          resolve(received);
        }
      } catch (e) {
        clearTimeout(timeout);
        reject(e);
      }
    });
  });
}

describe("LoggingEmulator", () => {
  let emulator: LoggingEmulator;
  let client: WebSocket | undefined;
  const port = 4501;

  afterEach(async () => {
    if (client) {
      client.close();
      client = undefined;
    }
    if (emulator) {
      await emulator.stop();
    }
  });

  it("should start and broadcast log messages", async () => {
    emulator = new LoggingEmulator({ port, host: "127.0.0.1" });
    await emulator.start();

    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    client = ws;

    const messagesPromise = nextMessages(ws, 1);

    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", (err) => reject(err));
    });

    logger.info("Hello world from unit test!");

    const [receivedMessage] = await messagesPromise;
    expect(receivedMessage.message).to.contain("Hello world from unit test!");
  });

  it("respects empty metadata.message and formatted functions.logger entries", async () => {
    EmulatorLogger.setVerbosity(Verbosity.DEBUG);
    emulator = new LoggingEmulator({ port, host: "127.0.0.1" });
    await emulator.start();

    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    client = ws;

    const messagesPromise = nextMessages(ws, 3);

    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", (err) => reject(err));
    });

    const emuLogger = EmulatorLogger.forFunction("loggerTest");
    emuLogger.handleRuntimeLog(
      new EmulatorLog("USER", "function-log", JSON.stringify({ severity: "INFO", message: "" })),
    );
    emuLogger.handleRuntimeLog(
      new EmulatorLog(
        "USER",
        "function-log",
        JSON.stringify({ severity: "WARNING", message: "careful" }),
      ),
    );
    emuLogger.handleRuntimeLog(
      new EmulatorLog(
        "USER",
        "function-log",
        JSON.stringify({
          structuredData: true,
          severity: "INFO",
          message: "functions.logger with structure",
        }),
      ),
    );

    const [emptyMsg, warnMsg, structuredMsg] = await messagesPromise;
    expect(emptyMsg.message).to.equal("");
    expect(emptyMsg.level).to.equal("info");

    expect(warnMsg.message).to.equal("careful");
    expect(warnMsg.level).to.equal("warn");
    expect((warnMsg as { data?: { user?: unknown } }).data?.user).to.be.undefined;

    expect(structuredMsg.message).to.equal(
      'functions.logger with structure {"structuredData":true}',
    );
    expect(structuredMsg.level).to.equal("info");
    expect((structuredMsg as { data?: { user?: unknown } }).data?.user).to.deep.equal({
      message: "functions.logger with structure",
      structuredData: true,
    });
  });
});
