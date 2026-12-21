import { expect } from "chai";
import * as sinon from "sinon";
import { stripVTControlCharacters } from "node:util";

import { logger } from "../logger";
import { EmulatorLogger, Verbosity } from "./emulatorLogger";
import { LogData } from "./loggingEmulator";
import { EmulatorLog } from "./types";

describe("EmulatorLogger", () => {
  let infoStub: sinon.SinonStub;

  beforeEach(() => {
    EmulatorLogger.setVerbosity(Verbosity.DEBUG);
    infoStub = sinon.stub(logger, "info");
  });

  afterEach(() => {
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
      const cases: Array<{ severity: string; expectedLevel: string }> = [
        { severity: "DEBUG", expectedLevel: "debug" },
        { severity: "DEFAULT", expectedLevel: "info" },
        { severity: "INFO", expectedLevel: "info" },
        { severity: "NOTICE", expectedLevel: "info" },
        { severity: "WARNING", expectedLevel: "warn" },
        { severity: "ERROR", expectedLevel: "error" },
        { severity: "CRITICAL", expectedLevel: "error" },
        { severity: "ALERT", expectedLevel: "error" },
        { severity: "EMERGENCY", expectedLevel: "error" },
      ];

      const emuLogger = EmulatorLogger.forFunction("loggerTest");
      for (const { severity, expectedLevel } of cases) {
        infoStub.resetHistory();
        emuLogger.handleRuntimeLog(
          new EmulatorLog(
            "USER",
            "function-log",
            JSON.stringify({ severity, message: `msg-${severity}` }),
          ),
        );
        const [text, data] = infoStub.firstCall.args as [string, LogData];
        expect(stripVTControlCharacters(text)).to.equal(`>  msg-${severity}`);
        expect(data.metadata?.level).to.equal(expectedLevel);
        expect(data.metadata?.message).to.equal(`msg-${severity}`);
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
