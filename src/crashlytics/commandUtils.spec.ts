import * as chai from "chai";
import * as chaiAsPromised from "chai-as-promised";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";

import { Command } from "../command";
import { FirebaseError } from "../error";
import * as prompt from "../prompt";
import {
  CrashlyticsCommandOptions,
  CrashlyticsFilterCommandOptions,
  parseEnumOption,
  parseEventFilters,
  parsePositiveIntOption,
  requireAppId,
  requireIssueId,
  requireMobileApp,
  shortEventId,
  shortNoteId,
  VALID_ISSUE_STATES,
  withEventFilterOptions,
  writeOutputFileIfRequested,
} from "./commandUtils";
import { State } from "./types";

chai.use(chaiAsPromised);
const expect = chai.expect;

describe("crashlytics commandUtils", () => {
  const androidAppId = "1:1234567890:android:abcdef1234567890";
  const iosAppId = "1:1234567890:ios:abcdef1234567890";
  const webAppId = "1:1234567890:web:abcdef1234567890";

  afterEach(() => {
    sinon.restore();
  });

  describe("requireAppId", () => {
    it("should return trimmed appId when provided", () => {
      const options = { app: `  ${androidAppId}  ` } as CrashlyticsCommandOptions;
      expect(requireAppId(options)).to.equal(androidAppId);
    });

    it("should throw FirebaseError when appId is missing or blank", () => {
      expect(() => requireAppId({} as CrashlyticsCommandOptions)).to.throw(
        FirebaseError,
        "Must specify '--app <appId>'",
      );
      expect(() => requireAppId({ app: "   " } as CrashlyticsCommandOptions)).to.throw(
        FirebaseError,
        "Must specify '--app <appId>'",
      );
    });
  });

  describe("requireIssueId", () => {
    it("should return the trimmed issue ID when provided", () => {
      const options = { issueId: "  issue_123  " } as CrashlyticsFilterCommandOptions;
      expect(requireIssueId(options, androidAppId)).to.equal("issue_123");
    });

    it("should throw FirebaseError with a topIssues hint when the issue ID is missing or blank", () => {
      for (const options of [{}, { issueId: "   " }, { issueId: true }]) {
        expect(() =>
          requireIssueId(options as unknown as CrashlyticsFilterCommandOptions, androidAppId),
        ).to.throw(
          FirebaseError,
          `Must specify '--issue-id <id>'. Run 'firebase crashlytics:reports:get --app ${androidAppId} topIssues' to find issue IDs.`,
        );
      }
    });
  });

  describe("requireMobileApp", () => {
    it("should allow Android, Apple, and unrecognized App IDs", () => {
      for (const appId of [androidAppId, iosAppId, "1:1234567890:macos:abc", "not-an-app-id"]) {
        expect(() => requireMobileApp(appId, "crashlytics:notes:list")).to.not.throw();
      }
    });

    it("should throw FirebaseError naming the command for web App IDs", () => {
      expect(() => requireMobileApp(webAppId, "crashlytics:notes:list")).to.throw(
        FirebaseError,
        `'crashlytics:notes:list' is only supported for Android and Apple apps, but ${webAppId} is a web app.`,
      );
    });
  });

  describe("shortNoteId", () => {
    const noteId = "2c1f7e3a-9b1d-4c5e-8f7a-1234567890ab";

    it("should return the segment after /notes/ in a note resource name", () => {
      expect(
        shortNoteId(`projects/1234567890/apps/${androidAppId}/issues/issue_123/notes/${noteId}`),
      ).to.equal(noteId);
    });

    it("should pass through an already-short note ID", () => {
      expect(shortNoteId(`  ${noteId}  `)).to.equal(noteId);
    });

    it("should return an empty string for missing or malformed names", () => {
      expect(shortNoteId(undefined)).to.equal("");
      expect(shortNoteId("   ")).to.equal("");
      expect(shortNoteId(`projects/1234567890/apps/${androidAppId}/issues/issue_123`)).to.equal("");
      expect(shortNoteId(`projects/p/apps/a/issues/i/notes/`)).to.equal("");
    });
  });

  describe("shortEventId", () => {
    it("should return the {sessionId}_{eventId} segment of a mobile sampleEvent", () => {
      expect(
        shortEventId(`projects/1234567890/apps/${androidAppId}/events/69a1b2c3d4e5_abc123def456`),
      ).to.equal("69a1b2c3d4e5_abc123def456");
      expect(shortEventId(`projects/1234567890/apps/${iosAppId}/events/sess-1_789`)).to.equal(
        "sess-1_789",
      );
    });

    it("should strip the ?sessionEventKey query from a web sampleEvent", () => {
      expect(
        shortEventId(
          `projects/my-project-42039/apps/${webAppId}/events/1tsuq1we3blj5?sessionEventKey=sess-abc`,
        ),
      ).to.equal("1tsuq1we3blj5");
      expect(
        shortEventId(`projects/my-project-42039/apps/${webAppId}/events/1tsuq1we3blj5`),
      ).to.equal("1tsuq1we3blj5");
    });

    it("should pass through an already-short event ID", () => {
      expect(shortEventId("1tsuq1we3blj5")).to.equal("1tsuq1we3blj5");
      expect(shortEventId("1tsuq1we3blj5?sessionEventKey=sess-abc")).to.equal("1tsuq1we3blj5");
      expect(shortEventId("1tsuq1we3blj5?sessionEventKey=a/b")).to.equal("1tsuq1we3blj5");
    });

    it("should extract the event ID even when another path segment is named events", () => {
      expect(shortEventId(`projects/events/apps/${androidAppId}/events/evt_1`)).to.equal("evt_1");
    });

    it("should return an empty string for malformed or non-event resource paths", () => {
      expect(shortEventId(`projects/1234567890/apps/${androidAppId}`)).to.equal("");
      expect(shortEventId("projects/1234567890")).to.equal("");
      expect(shortEventId(`projects/1234567890/apps/${androidAppId}/issues/issue_123`)).to.equal(
        "",
      );
      expect(shortEventId(`projects/1234567890/apps/${androidAppId}/events/evt_1/extra`)).to.equal(
        "",
      );
      expect(shortEventId(`projects/1234567890/apps/${androidAppId}/events/evt_1/`)).to.equal("");
      expect(shortEventId(`projects/events/apps/${androidAppId}`)).to.equal("");
      expect(
        shortEventId(`projects/1234567890/apps/${androidAppId}?redirect=/events/evt_1`),
      ).to.equal("");
    });

    it("should return an empty string when there is no usable event ID", () => {
      expect(shortEventId(undefined)).to.equal("");
      expect(shortEventId("")).to.equal("");
      expect(shortEventId("   ")).to.equal("");
      expect(shortEventId(`projects/1234567890/apps/${androidAppId}/events/`)).to.equal("");
      expect(
        shortEventId(`projects/1234567890/apps/${androidAppId}/events/?sessionEventKey=sess-abc`),
      ).to.equal("");
      expect(shortEventId("?sessionEventKey=sess-abc")).to.equal("");
    });
  });

  describe("parsePositiveIntOption", () => {
    it("should return defaultValue when value is undefined or empty", () => {
      expect(parsePositiveIntOption(undefined, "--limit", { defaultValue: 10 })).to.equal(10);
      expect(parsePositiveIntOption("", "--limit", { defaultValue: 10 })).to.equal(10);
    });

    it("should parse valid positive integer strings and numbers", () => {
      expect(parsePositiveIntOption("5", "--limit", { defaultValue: 10, max: 100 })).to.equal(5);
      expect(parsePositiveIntOption(25, "--limit", { defaultValue: 10, max: 100 })).to.equal(25);
    });

    it("should throw FirebaseError for non-integers, zero, negative numbers, or values above max", () => {
      expect(() => parsePositiveIntOption("abc", "--limit", { defaultValue: 10 })).to.throw(
        FirebaseError,
        "'--limit' must be a positive integer.",
      );
      expect(() => parsePositiveIntOption("0", "--limit", { defaultValue: 10 })).to.throw(
        FirebaseError,
        "'--limit' must be a positive integer.",
      );
      expect(() => parsePositiveIntOption("-3", "--limit", { defaultValue: 10 })).to.throw(
        FirebaseError,
        "'--limit' must be a positive integer.",
      );
      expect(() =>
        parsePositiveIntOption("101", "--limit", { defaultValue: 10, max: 100 }),
      ).to.throw(FirebaseError, "'--limit' must be between 1 and 100.");
    });
  });

  describe("parseEnumOption", () => {
    it("should return undefined when the value is missing, blank, or not a string", () => {
      expect(parseEnumOption(undefined, VALID_ISSUE_STATES, "--state")).to.be.undefined;
      expect(parseEnumOption("", VALID_ISSUE_STATES, "--state")).to.be.undefined;
      expect(parseEnumOption("   ", VALID_ISSUE_STATES, "--state")).to.be.undefined;
      expect(parseEnumOption(true, VALID_ISSUE_STATES, "--state")).to.be.undefined;
    });

    it("should match case-insensitively and return the canonical uppercase value", () => {
      expect(parseEnumOption("closed", VALID_ISSUE_STATES, "--state")).to.equal(State.CLOSED);
      expect(parseEnumOption(" Muted ", VALID_ISSUE_STATES, "--state")).to.equal(State.MUTED);
      expect(parseEnumOption("OPEN", VALID_ISSUE_STATES, "--state")).to.equal(State.OPEN);
    });

    it("should throw FirebaseError listing valid values for unknown values", () => {
      expect(() => parseEnumOption("resolved", VALID_ISSUE_STATES, "--state")).to.throw(
        FirebaseError,
        "Invalid value 'resolved' for '--state'. Valid values are: OPEN, CLOSED, MUTED.",
      );
      expect(() => parseEnumOption("STATE_UNSPECIFIED", VALID_ISSUE_STATES, "--state")).to.throw(
        FirebaseError,
        "Invalid value 'STATE_UNSPECIFIED' for '--state'",
      );
    });
  });

  describe("writeOutputFileIfRequested", () => {
    it("should return false when output option is not set", async () => {
      const wrote = await writeOutputFileIfRequested({ ok: true }, {} as CrashlyticsCommandOptions);
      expect(wrote).to.be.false;
    });

    it("should write formatted JSON without prompting when file does not exist", async () => {
      sinon.stub(fs, "existsSync").returns(false);
      const writeStub = sinon.stub(fs, "outputFileSync");
      const confirmStub = sinon.stub(prompt, "confirm");

      const wrote = await writeOutputFileIfRequested({ id: "123" }, {
        output: "/tmp/out.json",
      } as CrashlyticsCommandOptions);

      expect(wrote).to.be.true;
      expect(confirmStub.called).to.be.false;
      expect(writeStub.calledOnceWithExactly("/tmp/out.json", '{\n  "id": "123"\n}\n', "utf8")).to
        .be.true;
    });

    describe("when the output file already exists", () => {
      let dir: string;
      let outputPath: string;
      let originalGlobalNonInteractive: boolean;

      beforeEach(() => {
        originalGlobalNonInteractive = prompt.isNonInteractive();
        prompt.setNonInteractive(false);
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "crashlytics-out-"));
        outputPath = path.join(dir, "out.json");
        fs.writeFileSync(outputPath, "original");
      });

      afterEach(() => {
        prompt.setNonInteractive(originalGlobalNonInteractive);
        fs.removeSync(dir);
      });

      it("should prompt in interactive mode and overwrite if confirmed", async () => {
        const confirmStub = sinon.stub(prompt, "confirm").resolves(true);

        const wrote = await writeOutputFileIfRequested({ id: "123" }, {
          output: outputPath,
          nonInteractive: false,
        } as CrashlyticsCommandOptions);

        expect(wrote).to.be.true;
        expect(confirmStub.calledOnce).to.be.true;
        expect(confirmStub.firstCall.args[0]).to.deep.include({
          message: `File ${outputPath} already exists. Overwrite?`,
          nonInteractive: false,
        });
        expect(fs.readFileSync(outputPath, "utf8")).to.equal('{\n  "id": "123"\n}\n');
      });

      it("should prompt in interactive mode and keep the file if declined", async () => {
        const confirmStub = sinon.stub(prompt, "confirm").resolves(false);

        const wrote = await writeOutputFileIfRequested({ id: "123" }, {
          output: outputPath,
          nonInteractive: false,
        } as CrashlyticsCommandOptions);

        expect(wrote).to.be.true;
        expect(confirmStub.calledOnce).to.be.true;
        expect(fs.readFileSync(outputPath, "utf8")).to.equal("original");
      });

      it("should throw an actionable --force error with --non-interactive and no --force", async () => {
        const confirmSpy = sinon.spy(prompt, "confirm");

        const err = await writeOutputFileIfRequested({ id: "123" }, {
          output: outputPath,
          nonInteractive: true,
        } as CrashlyticsCommandOptions).catch((e: unknown) => e);

        expect(err).to.be.instanceOf(FirebaseError);
        expect((err as FirebaseError).message).to.equal(
          `File ${outputPath} already exists. Pass --force to overwrite.`,
        );
        expect((err as FirebaseError).exit).to.equal(1);

        expect(confirmSpy.called).to.be.false;
        expect(fs.readFileSync(outputPath, "utf8")).to.equal("original");
      });

      it("should throw the --force error when non-interactive is set globally (e.g. --json)", async () => {
        prompt.setNonInteractive(true);
        const confirmSpy = sinon.spy(prompt, "confirm");

        await expect(
          writeOutputFileIfRequested({ id: "123" }, {
            output: outputPath,
          } as CrashlyticsCommandOptions),
        ).to.be.rejectedWith(FirebaseError, /Pass --force to overwrite\.$/);

        expect(confirmSpy.called).to.be.false;
        expect(fs.readFileSync(outputPath, "utf8")).to.equal("original");
      });

      it("should overwrite without prompting with --non-interactive and --force", async () => {
        const wrote = await writeOutputFileIfRequested({ id: "123" }, {
          output: outputPath,
          nonInteractive: true,
          force: true,
        } as CrashlyticsCommandOptions);

        expect(wrote).to.be.true;
        expect(fs.readFileSync(outputPath, "utf8")).to.equal('{\n  "id": "123"\n}\n');
      });

      it("should overwrite without prompting with --force in interactive mode", async () => {
        const wrote = await writeOutputFileIfRequested({ id: "123" }, {
          output: outputPath,
          nonInteractive: false,
          force: true,
        } as CrashlyticsCommandOptions);

        expect(wrote).to.be.true;
        expect(fs.readFileSync(outputPath, "utf8")).to.equal('{\n  "id": "123"\n}\n');
      });
    });

    it("should create missing parent directories for --output", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crashlytics-out-"));
      try {
        const outputPath = path.join(dir, "nested", "out.json");
        const wrote = await writeOutputFileIfRequested({ ok: true }, {
          output: outputPath,
        } as CrashlyticsCommandOptions);
        expect(wrote).to.be.true;
        expect(JSON.parse(fs.readFileSync(outputPath, "utf8"))).to.deep.equal({ ok: true });
      } finally {
        fs.removeSync(dir);
      }
    });

    it("should throw a FirebaseError when the output file cannot be written", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crashlytics-out-"));
      try {
        const blocker = path.join(dir, "not-a-dir");
        fs.writeFileSync(blocker, "x"); // a file where a directory is expected -> ENOTDIR
        await expect(
          writeOutputFileIfRequested({ ok: true }, {
            output: path.join(blocker, "out.json"),
          } as CrashlyticsCommandOptions),
        ).to.be.rejectedWith(FirebaseError, "Failed to write output to");
      } finally {
        fs.removeSync(dir);
      }
    });
  });

  describe("withEventFilterOptions and parseEventFilters", () => {
    it("should register filter options on a Command instance", () => {
      const cmd = withEventFilterOptions(new Command("crashlytics:events:list"));
      expect(cmd).to.be.instanceOf(Command);
    });

    it("should parse comma-separated filter flags into an EventFilter", () => {
      const options = {
        issueId: "issue_1",
        variantId: "variant_1",
        versions: "1.0.0 (100), 2.0.0 (200)",
        errorTypes: "FATAL, NON_FATAL",
        signals: "SIGNAL_FRESH,SIGNAL_REGRESSED",
        osNames: "Android (14)",
        deviceNames: "Google (Pixel 8)",
        deviceFormFactors: "PHONE, TABLET",
      } as CrashlyticsFilterCommandOptions;

      const filter = parseEventFilters(options, androidAppId);
      expect(filter).to.deep.equal({
        intervalStartTime: undefined,
        intervalEndTime: undefined,
        versionDisplayNames: ["1.0.0 (100)", "2.0.0 (200)"],
        issueId: "issue_1",
        issueVariantId: "variant_1",
        issueErrorTypes: ["FATAL", "NON_FATAL"],
        issueSignals: ["SIGNAL_FRESH", "SIGNAL_REGRESSED"],
        operatingSystemDisplayNames: ["Android (14)"],
        deviceDisplayNames: ["Google (Pixel 8)"],
        deviceFormFactors: ["PHONE", "TABLET"],
        browserFilterDisplayNames: undefined,
      });
    });

    it("should parse web filter flags including browser names", () => {
      const filter = parseEventFilters(
        {
          versions: "2.4.0, 2.4.1",
          browserNames: "Chrome (123), Firefox (120)",
        } as CrashlyticsFilterCommandOptions,
        webAppId,
      );
      expect(filter?.versionDisplayNames).to.deep.equal(["2.4.0", "2.4.1"]);
      expect(filter?.browserFilterDisplayNames).to.deep.equal(["Chrome (123)", "Firefox (120)"]);
    });

    it("should preserve commas inside parentheses for Apple device names", () => {
      const single = parseEventFilters(
        { deviceNames: "Apple (iPhone16,2)" } as CrashlyticsFilterCommandOptions,
        iosAppId,
      );
      expect(single?.deviceDisplayNames).to.deep.equal(["Apple (iPhone16,2)"]);

      const multiple = parseEventFilters(
        {
          deviceNames: "Apple (iPhone16,2), Apple (iPad12,1),Apple (Watch7,5), ",
        } as CrashlyticsFilterCommandOptions,
        iosAppId,
      );
      expect(multiple?.deviceDisplayNames).to.deep.equal([
        "Apple (iPhone16,2)",
        "Apple (iPad12,1)",
        "Apple (Watch7,5)",
      ]);
    });

    it("should still reject malformed device names with unbalanced parentheses", () => {
      expect(() =>
        parseEventFilters(
          { deviceNames: "Apple (iPhone16,2" } as CrashlyticsFilterCommandOptions,
          iosAppId,
        ),
      ).to.throw(FirebaseError, "--device-names must match pattern 'manufacturer (device)'");

      expect(() =>
        parseEventFilters(
          { deviceNames: "bad), Apple (iPhone16,2)" } as CrashlyticsFilterCommandOptions,
          iosAppId,
        ),
      ).to.throw(FirebaseError, "--device-names must match pattern 'manufacturer (device)'");
    });

    it("should throw FirebaseError on invalid enum values", () => {
      expect(() =>
        parseEventFilters(
          { errorTypes: "FATAL,INVALID_TYPE" } as CrashlyticsFilterCommandOptions,
          androidAppId,
        ),
      ).to.throw(FirebaseError, "Invalid value 'INVALID_TYPE' for '--error-types'");

      expect(() =>
        parseEventFilters(
          { signals: "SIGNAL_UNKNOWN" } as CrashlyticsFilterCommandOptions,
          androidAppId,
        ),
      ).to.throw(FirebaseError, "Invalid value 'SIGNAL_UNKNOWN' for '--signals'");

      expect(() =>
        parseEventFilters(
          { deviceFormFactors: "LAPTOP" } as CrashlyticsFilterCommandOptions,
          androidAppId,
        ),
      ).to.throw(FirebaseError, "Invalid value 'LAPTOP' for '--device-form-factors'");
    });

    it("should accept enum values in any case and normalize them to uppercase", () => {
      const filter = parseEventFilters(
        {
          errorTypes: "fatal, Non_Fatal",
          signals: "signal_fresh",
          deviceFormFactors: "Phone,tablet",
        } as CrashlyticsFilterCommandOptions,
        androidAppId,
      );
      expect(filter?.issueErrorTypes).to.deep.equal(["FATAL", "NON_FATAL"]);
      expect(filter?.issueSignals).to.deep.equal(["SIGNAL_FRESH"]);
      expect(filter?.deviceFormFactors).to.deep.equal(["PHONE", "TABLET"]);
    });

    it("should report the value as typed when a lowercase enum value is invalid", () => {
      expect(() =>
        parseEventFilters(
          { errorTypes: "fatal,crash" } as CrashlyticsFilterCommandOptions,
          androidAppId,
        ),
      ).to.throw(
        FirebaseError,
        "Invalid value 'crash' for '--error-types'. Valid values are: FATAL, NON_FATAL, ANR.",
      );
    });

    it("should include topVersions displayName hint when mobile version is missing build number", () => {
      expect(() =>
        parseEventFilters({ versions: "2.4.0" } as CrashlyticsFilterCommandOptions, androidAppId),
      ).to.throw(
        FirebaseError,
        `--versions must match pattern 'version (build)' (e.g. "2.4.0 (240)"). Run 'firebase crashlytics:reports:get --app ${androidAppId} topVersions' to list valid version display names.`,
      );
    });

    it("should allow plain version strings for web apps", () => {
      const filter = parseEventFilters(
        { versions: "2.4.0, 2.4.1" } as CrashlyticsFilterCommandOptions,
        webAppId,
      );
      expect(filter?.versionDisplayNames).to.deep.equal(["2.4.0", "2.4.1"]);
    });

    it("should reject mobile-only flags for web apps", () => {
      expect(() =>
        parseEventFilters(
          { signals: "SIGNAL_FRESH" } as CrashlyticsFilterCommandOptions,
          "1:1234567890:web:abcdef",
        ),
      ).to.throw(FirebaseError, "--signals is only supported for Android and Apple apps");

      expect(() =>
        parseEventFilters(
          {
            variantId: "v1",
            deviceNames: "Google (Pixel 8)",
            deviceFormFactors: "PHONE",
          } as CrashlyticsFilterCommandOptions,
          "1:1234567890:web:abcdef",
        ),
      ).to.throw(
        FirebaseError,
        "--variant-id, --device-names, --device-form-factors are only supported for Android and Apple apps",
      );

      expect(() =>
        parseEventFilters(
          { errorTypes: "FATAL" } as CrashlyticsFilterCommandOptions,
          "1:1234567890:web:abcdef",
        ),
      ).to.throw(FirebaseError, "--error-types is only supported for Android and Apple apps");
    });

    it("should reject web-only flags for mobile apps", () => {
      expect(() =>
        parseEventFilters(
          { browserNames: "Chrome (123)" } as CrashlyticsFilterCommandOptions,
          "1:1234567890:android:abcdef",
        ),
      ).to.throw(FirebaseError, "--browser-names is only supported for web apps");

      expect(() =>
        parseEventFilters(
          { browserNames: "Safari (17)" } as CrashlyticsFilterCommandOptions,
          "1:1234567890:ios:abcdef",
        ),
      ).to.throw(FirebaseError, "--browser-names is only supported for web apps");
    });

    it("should allow platform-specific flags when appId platform is unknown", () => {
      const filter = parseEventFilters(
        {
          signals: "SIGNAL_FRESH",
          browserNames: "Chrome (123)",
        } as CrashlyticsFilterCommandOptions,
        "1:1234567890:macos:abcdef",
      );
      expect(filter?.issueSignals).to.deep.equal(["SIGNAL_FRESH"]);
      expect(filter?.browserFilterDisplayNames).to.deep.equal(["Chrome (123)"]);
    });

    it("should translate validator field names to CLI flag names", () => {
      expect(() =>
        parseEventFilters(
          { deviceNames: "Pixel 8" } as CrashlyticsFilterCommandOptions,
          androidAppId,
        ),
      ).to.throw(FirebaseError, "--device-names must match pattern 'manufacturer (device)'");

      expect(() =>
        parseEventFilters(
          { osNames: "Android 14" } as CrashlyticsFilterCommandOptions,
          androidAppId,
        ),
      ).to.throw(FirebaseError, "--os-names must match pattern 'os (version)'");
    });

    describe("time flags", () => {
      const daysAgo = (n: number): Date => new Date(Date.now() - n * 24 * 60 * 60 * 1000);
      const recentDate = daysAgo(2).toISOString().slice(0, 10); // YYYY-MM-DD

      it("should reject non-ISO values with a format hint", () => {
        for (const startTime of ["10", "11/01/2026", "2026-11-01T08:00:00"]) {
          expect(() =>
            parseEventFilters({ startTime } as CrashlyticsFilterCommandOptions, androidAppId),
          ).to.throw(
            FirebaseError,
            `Invalid --start-time '${startTime}'. Use an ISO 8601 date or timestamp`,
          );
        }
        expect(() =>
          parseEventFilters(
            { endTime: "2026-11-01T08:00:00" } as CrashlyticsFilterCommandOptions,
            androidAppId,
          ),
        ).to.throw(
          FirebaseError,
          "Invalid --end-time '2026-11-01T08:00:00'. Use an ISO 8601 date or timestamp",
        );
      });

      it("should normalize date-only and offset timestamps to UTC", () => {
        const filter = parseEventFilters(
          {
            startTime: recentDate,
            endTime: `${recentDate}T08:00:00-07:00`,
          } as CrashlyticsFilterCommandOptions,
          androidAppId,
        );
        expect(filter?.intervalStartTime).to.equal(`${recentDate}T00:00:00.000Z`);
        expect(filter?.intervalEndTime).to.equal(`${recentDate}T15:00:00.000Z`);
      });

      it("should reject --start-time after or equal to --end-time", () => {
        expect(() =>
          parseEventFilters(
            {
              startTime: daysAgo(1).toISOString(),
              endTime: daysAgo(2).toISOString(),
            } as CrashlyticsFilterCommandOptions,
            androidAppId,
          ),
        ).to.throw(FirebaseError, "'--start-time' must be before '--end-time'.");

        expect(() =>
          parseEventFilters(
            {
              startTime: recentDate,
              endTime: `${recentDate}T00:00:00Z`,
            } as CrashlyticsFilterCommandOptions,
            androidAppId,
          ),
        ).to.throw(FirebaseError, "'--start-time' must be before '--end-time'.");
      });

      it("should use flag names in the 90-day error", () => {
        expect(() =>
          parseEventFilters(
            { startTime: daysAgo(120).toISOString() } as CrashlyticsFilterCommandOptions,
            androidAppId,
          ),
        ).to.throw(FirebaseError, "'--start-time' must be within the last 90 days");
      });

      it("should require --start-time when --end-time is set", () => {
        expect(() =>
          parseEventFilters(
            { endTime: daysAgo(1).toISOString() } as CrashlyticsFilterCommandOptions,
            androidAppId,
          ),
        ).to.throw(FirebaseError, "'--end-time' requires '--start-time'.");
      });
    });
  });
});
