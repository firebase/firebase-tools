import { expect } from "chai";
import * as sinon from "sinon";
import { stripVTControlCharacters } from "node:util";

import { logger } from "../logger";
import { EmulatorLogger, Verbosity } from "./emulatorLogger";
import { LogData } from "./loggingEmulator";
import { EmulatorLog } from "./types";

describe("EmulatorLogger", () => {
  let infoStub: sinon.SinonStub;
  let previousVerbosity: Verbosity;

  beforeEach(() => {
    previousVerbosity = EmulatorLogger.getVerbosity();
    EmulatorLogger.setVerbosity(Verbosity.DEBUG);
    infoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
    EmulatorLogger.setVerbosity(previousVerbosity);
    sinon.restore();
  });

  describe("handleRuntimeLog (USER)", () => {
    it("logs plain console strings as-is", () => {
      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      emuLogger.handleRuntimeLog(new EmulatorLog("USER", "function-log", "console.log"));

      expect(infoStub).to.have.been.calledOnce;
      const [text, data] = infoStub.firstCall.args as [string, LogData];
      expect(stripVTControlCharacters(text)).to.equal(">  console.log");
      expect(data.user).to.equal("console.log");
      expect(data.metadata?.message).to.equal("console.log");
      expect(data.metadata?.level).to.be.undefined;
    });

    it("logs arbitrary JSON objects without Cloud Logging severity as user JSON", () => {
      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      emuLogger.handleRuntimeLog(new EmulatorLog("USER", "function-log", '{"foo":"bar"}'));

      expect(infoStub).to.have.been.calledOnce;
      const [text, data] = infoStub.firstCall.args as [string, LogData];
      expect(stripVTControlCharacters(text)).to.equal('>  {"foo":"bar"}');
      expect(data.user).to.deep.equal({ foo: "bar" });
    });

    it("formats simple functions.logger messages cleanly without JSON boilerplate", () => {
      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      emuLogger.handleRuntimeLog(
        new EmulatorLog(
          "USER",
          "function-log",
          JSON.stringify({ severity: "INFO", message: "functions.logger" }),
        ),
      );

      expect(infoStub).to.have.been.calledOnce;
      const [text, data] = infoStub.firstCall.args as [string, LogData];
      expect(stripVTControlCharacters(text)).to.equal(">  functions.logger");
      expect(data.user).to.be.undefined;
      expect(data.metadata?.level).to.equal("info");
      expect(data.metadata?.message).to.equal("functions.logger");
    });

    it("strips Cloud Logging trace metadata from simple messages", () => {
      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      emuLogger.handleRuntimeLog(
        new EmulatorLog(
          "USER",
          "function-log",
          JSON.stringify({
            "logging.googleapis.com/trace": "projects/demo/traces/abc",
            severity: "INFO",
            message: "traced log",
          }),
        ),
      );

      expect(infoStub).to.have.been.calledOnce;
      const [text, data] = infoStub.firstCall.args as [string, LogData];
      expect(stripVTControlCharacters(text)).to.equal(">  traced log");
      expect(data.user).to.be.undefined;
      expect(data.metadata?.level).to.equal("info");
      expect(data.metadata?.message).to.equal("traced log");
    });

    it("formats structured functions.logger logs with message first and strips severity/trace", () => {
      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      emuLogger.handleRuntimeLog(
        new EmulatorLog(
          "USER",
          "function-log",
          JSON.stringify({
            "logging.googleapis.com/trace": "projects/demo/traces/abc",
            structuredData: true,
            severity: "INFO",
            message: "functions.logger with structure",
          }),
        ),
      );

      expect(infoStub).to.have.been.calledOnce;
      const [text, data] = infoStub.firstCall.args as [string, LogData];
      expect(stripVTControlCharacters(text)).to.equal(
        '>  functions.logger with structure {"structuredData":true}',
      );
      expect(data.user).to.deep.equal({
        message: "functions.logger with structure",
        structuredData: true,
      });
      expect(data.metadata?.level).to.equal("info");
      expect(data.metadata?.message).to.equal(
        'functions.logger with structure {"structuredData":true}',
      );
    });

    it("handles structured logs with an empty string message", () => {
      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      emuLogger.handleRuntimeLog(
        new EmulatorLog(
          "USER",
          "function-log",
          JSON.stringify({
            structuredData: true,
            severity: "INFO",
            message: "",
          }),
        ),
      );

      expect(infoStub).to.have.been.calledOnce;
      const [text, data] = infoStub.firstCall.args as [string, LogData];
      expect(stripVTControlCharacters(text)).to.equal('>  {"structuredData":true}');
      expect(data.user).to.deep.equal({ structuredData: true });
      expect(data.metadata?.level).to.equal("info");
      expect(data.metadata?.message).to.equal('{"structuredData":true}');
    });

    it("maps Cloud Logging severities to LoggingEmulator metadata levels", () => {
      const cases: Array<{ severity: string; expectedLevel: string; expectedPrefix: string }> = [
        { severity: "DEBUG", expectedLevel: "debug", expectedPrefix: "" },
        { severity: "DEFAULT", expectedLevel: "info", expectedPrefix: "" },
        { severity: "INFO", expectedLevel: "info", expectedPrefix: "" },
        { severity: "NOTICE", expectedLevel: "info", expectedPrefix: "" },
        { severity: "WARNING", expectedLevel: "warn", expectedPrefix: "[WARN] " },
        { severity: "ERROR", expectedLevel: "error", expectedPrefix: "[ERROR] " },
        { severity: "CRITICAL", expectedLevel: "error", expectedPrefix: "[ERROR] " },
        { severity: "ALERT", expectedLevel: "error", expectedPrefix: "[ERROR] " },
        { severity: "EMERGENCY", expectedLevel: "error", expectedPrefix: "[ERROR] " },
      ];

      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      for (const { severity, expectedLevel, expectedPrefix } of cases) {
        infoStub.resetHistory();
        emuLogger.handleRuntimeLog(
          new EmulatorLog("USER", "function-log", JSON.stringify({ severity, message: "retry" })),
        );
        expect(infoStub).to.have.been.calledOnce;
        const [text, data] = infoStub.firstCall.args as [string, LogData];
        expect(stripVTControlCharacters(text)).to.equal(`>  ${expectedPrefix}retry`);
        expect(data.metadata?.level).to.equal(expectedLevel);
        expect(data.metadata?.message).to.equal("retry");
      }
    });

    it("adds warning/error markers to structured console output without changing UI message", () => {
      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      emuLogger.handleRuntimeLog(
        new EmulatorLog(
          "USER",
          "function-log",
          JSON.stringify({ severity: "WARNING", message: "retry", attempt: 2 }),
        ),
      );

      expect(infoStub).to.have.been.calledOnce;
      const [text, data] = infoStub.firstCall.args as [string, LogData];
      expect(stripVTControlCharacters(text)).to.equal('>  [WARN] retry {"attempt":2}');
      expect(data.metadata?.level).to.equal("warn");
      expect(data.metadata?.message).to.equal('retry {"attempt":2}');
      expect(data.user).to.deep.equal({ message: "retry", attempt: 2 });
    });

    it("preserves USER verbosity for warning and error logs", () => {
      const debugStub = sinon.stub(logger, "debug");
      const emuLogger = EmulatorLogger.forFunction("loggerTest");

      EmulatorLogger.setVerbosity(Verbosity.QUIET);
      emuLogger.handleRuntimeLog(
        new EmulatorLog(
          "USER",
          "function-log",
          JSON.stringify({ severity: "WARNING", message: "retry" }),
        ),
      );
      expect(infoStub).to.have.been.calledOnce;

      infoStub.resetHistory();
      EmulatorLogger.setVerbosity(Verbosity.SILENT);
      emuLogger.handleRuntimeLog(
        new EmulatorLog(
          "USER",
          "function-log",
          JSON.stringify({ severity: "ERROR", message: "retry" }),
        ),
      );
      expect(infoStub).to.not.have.been.called;
      expect(debugStub).to.have.been.calledOnce;
    });

    it("treats recognized envelopes with omitted message and no payload as empty messages", () => {
      const cases: Array<{
        payload: Record<string, unknown>;
        expectedConsole: string;
        expectedLevel: string;
      }> = [
        { payload: { severity: "INFO" }, expectedConsole: ">  ", expectedLevel: "info" },
        {
          payload: {
            "logging.googleapis.com/trace": "projects/demo/traces/abc",
            severity: "INFO",
          },
          expectedConsole: ">  ",
          expectedLevel: "info",
        },
        { payload: { severity: "WARNING" }, expectedConsole: ">  [WARN]", expectedLevel: "warn" },
        { payload: { severity: "ERROR" }, expectedConsole: ">  [ERROR]", expectedLevel: "error" },
      ];

      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      for (const { payload, expectedConsole, expectedLevel } of cases) {
        infoStub.resetHistory();
        emuLogger.handleRuntimeLog(EmulatorLog.fromJSON(JSON.stringify(payload)));
        expect(infoStub).to.have.been.calledOnce;
        const [text, data] = infoStub.firstCall.args as [string, LogData];
        expect(stripVTControlCharacters(text)).to.equal(expectedConsole);
        expect(data.user).to.be.undefined;
        expect(data.metadata?.level).to.equal(expectedLevel);
        expect(data.metadata?.message).to.equal("");
      }
    });

    it("preserves non-string message fields inside structured data", () => {
      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      emuLogger.handleRuntimeLog(
        new EmulatorLog(
          "USER",
          "function-log",
          JSON.stringify({ severity: "INFO", message: { nested: 1 } }),
        ),
      );

      expect(infoStub).to.have.been.calledOnce;
      const [text, data] = infoStub.firstCall.args as [string, LogData];
      expect(stripVTControlCharacters(text)).to.equal('>  {"message":{"nested":1}}');
      expect(data.user).to.deep.equal({ message: { nested: 1 } });
      expect(data.metadata?.level).to.equal("info");
    });

    it("does not treat objects with non-Cloud-Logging severity as structured logs", () => {
      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      const raw = JSON.stringify({ severity: "high", message: "domain event" });
      emuLogger.handleRuntimeLog(new EmulatorLog("USER", "function-log", raw));

      expect(infoStub).to.have.been.calledOnce;
      const [text, data] = infoStub.firstCall.args as [string, LogData];
      expect(stripVTControlCharacters(text)).to.equal(`>  ${raw}`);
      expect(data.user).to.deep.equal({ severity: "high", message: "domain event" });
      expect(data.metadata?.level).to.be.undefined;
    });
  });
});
