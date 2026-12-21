import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import { PassThrough } from "stream";
import * as tmp from "tmp";

import * as apiv2 from "./apiv2";
import { FirebaseError } from "./error";
import { logger } from "./logger";
import { ProfileReport } from "./profileReport";
import { profiler } from "./profiler";
import { SAMPLE_INPUT_PATH } from "./test/fixtures/profiler-data";
import nock from "./test/helpers/nock";

const TEST_DB_URL = "https://test-db.firebaseio.com";
const SAMPLE_SSE_EVENT = [
  "event: log",
  'data: {"allowed":true,"bytes":12,"millis":2,"name":"rest-read","path":["foo"],"timestamp":1000}',
  "",
  "event: log",
  'data: {"allowed":true,"bytes":8,"millis":3,"name":"rest-read","path":["foo"],"timestamp":1005}',
  "",
].join("\n");

describe("profiler", () => {
  let outDir: tmp.DirResult;

  beforeEach(() => {
    outDir = tmp.dirSync({ unsafeCleanup: true });
    apiv2.setAccessToken("test-token");
    sinon.stub(logger, "info");
    sinon.stub(logger, "error");
  });

  afterEach(() => {
    sinon.restore();
    nock.cleanAll();
    apiv2.setAccessToken();
    outDir.removeCallback();
  });

  it("cleans up the temporary file immediately after generating a report", async () => {
    const fileSpy = sinon.spy(tmp, "fileSync");
    const outputPath = path.join(outDir.name, "report.json");

    nock(TEST_DB_URL).get("/.settings/profile.json").reply(200, SAMPLE_SSE_EVENT);

    const result = await profiler({
      instance: "test-db",
      instanceDetails: { databaseUrl: TEST_DB_URL },
      duration: 0.01,
      output: outputPath,
      parent: { json: true },
    });

    expect(result).to.equal(outputPath);
    expect(fileSpy.callCount).to.equal(1);
    const tmpFilePath = fileSpy.returnValues[0].name;
    expect(fs.existsSync(tmpFilePath)).to.be.false;

    const written = JSON.parse(fs.readFileSync(outputPath, "utf8")) as { totalTime: number };
    expect(written.totalTime).to.equal(5);
    expect(nock.isDone()).to.be.true;
  });

  it("cleans up temporary files across repeated profiling runs", async () => {
    const fileSpy = sinon.spy(tmp, "fileSync");
    const createdPaths: string[] = [];

    for (let i = 0; i < 3; i++) {
      nock(TEST_DB_URL).get("/.settings/profile.json").reply(200, SAMPLE_SSE_EVENT);
      const outputPath = path.join(outDir.name, `report-${i}.json`);

      await profiler({
        instance: "test-db",
        instanceDetails: { databaseUrl: TEST_DB_URL },
        duration: 0.01,
        output: outputPath,
        parent: { json: true },
      });

      const tmpFilePath = fileSpy.returnValues[i].name;
      createdPaths.push(tmpFilePath);
      expect(fs.existsSync(tmpFilePath)).to.be.false;
    }

    expect(createdPaths).to.have.lengthOf(3);
    for (const p of createdPaths) {
      expect(fs.existsSync(p)).to.be.false;
    }
  });

  it("cleans up the temporary file when the response stream emits an error", async () => {
    const fileSpy = sinon.spy(tmp, "fileSync");
    const bodyStream = new PassThrough();

    sinon.stub(apiv2.Client.prototype, "request").resolves({
      status: 200,
      response: { status: 200 } as apiv2.ClientResponse<PassThrough>["response"],
      body: bodyStream,
    });

    const profilerPromise = profiler({
      instance: "test-db",
      instanceDetails: { databaseUrl: TEST_DB_URL },
      duration: 0.02,
      parent: { json: true },
    });

    setTimeout(() => {
      bodyStream.emit("error", new Error("stream failure"));
    }, 5);

    await expect(profilerPromise).to.eventually.be.rejectedWith("stream failure");
    expect(fileSpy.callCount).to.equal(1);
    expect(fs.existsSync(fileSpy.returnValues[0].name)).to.be.false;
  });

  it("cleans up the temporary file when report generation fails", async () => {
    const fileSpy = sinon.spy(tmp, "fileSync");

    nock(TEST_DB_URL).get("/.settings/profile.json").reply(200, SAMPLE_SSE_EVENT);
    sinon.stub(ProfileReport.prototype, "generate").rejects(new FirebaseError("report failed"));

    await expect(
      profiler({
        instance: "test-db",
        instanceDetails: { databaseUrl: TEST_DB_URL },
        duration: 0.01,
        parent: { json: true },
      }),
    ).to.eventually.be.rejectedWith(FirebaseError, "report failed");

    expect(fileSpy.callCount).to.equal(1);
    expect(fs.existsSync(fileSpy.returnValues[0].name)).to.be.false;
  });

  it("does not create a temporary file when reading from an input file", async () => {
    const fileSpy = sinon.spy(tmp, "fileSync");
    const outputPath = path.join(outDir.name, "from-input.json");

    const result = await profiler({
      input: SAMPLE_INPUT_PATH,
      output: outputPath,
      parent: { json: true },
    });

    expect(result).to.equal(outputPath);
    expect(fileSpy.called).to.be.false;
    expect(fs.existsSync(outputPath)).to.be.true;
  });

  it("does not create a temporary file when the HTTP request fails with status >= 400", async () => {
    const fileSpy = sinon.spy(tmp, "fileSync");
    nock(TEST_DB_URL).get("/.settings/profile.json").reply(403, { error: "Permission denied" });

    await expect(
      profiler({
        instance: "test-db",
        instanceDetails: { databaseUrl: TEST_DB_URL },
        duration: 0.01,
        parent: { json: true },
      }),
    ).to.eventually.be.rejectedWith(FirebaseError);

    expect(fileSpy.called).to.be.false;
  });
});
