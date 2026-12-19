import * as fs from "fs";
import * as ora from "ora";
import * as readline from "readline";
import { Readable } from "stream";
import * as tmp from "tmp";

import { Client } from "./apiv2";
import { realtimeOriginOrEmulatorOrCustomUrl } from "./database/api";
import { FirebaseError } from "./error";
import { logger } from "./logger";
import { ProfileReport, ProfileReportOptions } from "./profileReport";
import { responseToError } from "./responseToError";
import * as utils from "./utils";

export interface ProfilerOptions {
  instance?: string;
  instanceDetails?: { databaseUrl: string };
  output?: string;
  raw?: boolean;
  parent?: { json?: boolean };
  collapse?: boolean;
  input?: string;
  duration?: number;
}

function closeWriteStream(stream: fs.WriteStream): Promise<void> {
  if (stream.closed) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    stream.once("close", () => resolve());
    stream.once("error", () => resolve());
    stream.end();
  });
}

/**
 * Profiles a database.
 * @param options the CLI options object.
 */
export async function profiler(options: ProfilerOptions): Promise<unknown> {
  const outputPath = options.output;
  const fileOut = !!outputPath;
  const outputFormat = options.raw ? "RAW" : options.parent?.json ? "JSON" : "TXT";
  const reportOptions: ProfileReportOptions = {
    format: outputFormat,
    isFile: fileOut,
    isInput: !!options.input,
    collapse: options.collapse,
  };

  if (options.input) {
    // If there is input, don't contact the server.
    const outStream = outputPath ? fs.createWriteStream(outputPath) : process.stdout;
    const report = new ProfileReport(options.input, outStream, reportOptions);
    return report.generate();
  }

  if (!options.instance || !options.instanceDetails) {
    throw new FirebaseError("Database instance details are required to profile.", { exit: 1 });
  }

  const origin = realtimeOriginOrEmulatorOrCustomUrl(options.instanceDetails.databaseUrl);
  const url = new URL(utils.getDatabaseUrl(origin, options.instance, "/.settings/profile.json?"));

  // Controller is used to stop the request stream when the user stops the
  // command or the duration passes.
  const controller = new AbortController();
  const c = new Client({ urlPrefix: url.origin, auth: true });
  const res = await c.request<unknown, Readable>({
    method: "GET",
    path: url.pathname,
    responseType: "stream",
    resolveOnHTTPError: true,
    headers: {
      Accept: "text/event-stream",
    },
    signal: controller.signal,
  });

  if (res.response.status >= 400) {
    throw responseToError(res.response, await utils.streamToString(res.body));
  }

  const rl = options.duration ? undefined : readline.createInterface({ input: process.stdin });
  const tmpFile = tmp.fileSync({ discardDescriptor: true });
  const tmpStream = fs.createWriteStream(tmpFile.name);
  const spinner = ora({
    text: "0 operations recorded. Press [enter] to stop",
    color: "yellow",
  });

  const generateReport = async (): Promise<unknown> => {
    rl?.close();
    spinner.stop();
    controller.abort();
    res.body.unpipe(tmpStream);
    await closeWriteStream(tmpStream);
    const outStream = outputPath ? fs.createWriteStream(outputPath) : process.stdout;
    const report = new ProfileReport(tmpFile.name, outStream, reportOptions);
    return report.generate();
  };

  try {
    if (!options.duration) {
      spinner.start();
    }

    let counter = 0;
    let resError: Error | undefined;
    // Pipe to tmpStream before attaching "data" so flowing mode never drops initial chunks.
    res.body.pipe(tmpStream);
    res.body.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("event: log")) {
        counter++;
        spinner.text = `${counter} operations recorded. Press [enter] to stop`;
      }
    });
    // If the response stream is closed, this handler is called (not
    // necessarily an error condition).
    res.body.on("end", () => {
      spinner.text = `${counter} operations recorded.\n`;
    });
    // If the duration passes or another exception happens, this handler is
    // called.
    res.body.on("error", (e: Error & { type?: string }) => {
      if (e.type !== "aborted") {
        resError = e;
        logger.error("Unexpected error from response stream:", e);
      }
    });

    return await new Promise((resolve, reject) => {
      const fn = (): void => {
        // Use the signal to stop the ongoing request.
        controller.abort();
        if (resError) {
          return reject(resError);
        }
        resolve(generateReport());
      };
      if (options.duration) {
        setTimeout(fn, options.duration * 1000);
      } else {
        // On newline, generate the report.
        rl?.question("", fn);
      }
    });
  } finally {
    rl?.close();
    spinner.stop();
    controller.abort();
    res.body.unpipe(tmpStream);
    await closeWriteStream(tmpStream);
    tmpFile.removeCallback();
  }
}
