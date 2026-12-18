import * as vscode from "vscode";
import * as path from 'path';
import { Range, DiagnosticSeverity, Diagnostic, Uri, Position } from "vscode";
import fetch from "node-fetch";
import { Observable, of } from "rxjs";
import { backOff } from "exponential-backoff";
import { ResolvedDataConnectConfigs } from "./config";
import { GraphqlError, WarningLevel } from "../../src/dataconnect/types";

type DiagnosticTuple = [Uri, Diagnostic[]];
type CompilerResponse = { result?: { errors?: GraphqlError[] } };

const fdcDiagnosticCollection =
  vscode.languages.createDiagnosticCollection("Dataconnect");

export function clearCompilerDiagnostics() {
  fdcDiagnosticCollection.clear();
}

/**
 *
 * @param fdcEndpoint FDC Emulator endpoint
 */
export async function runDataConnectCompiler(
  configs: ResolvedDataConnectConfigs,
  fdcEndpoint: string,
  externalSignal?: AbortSignal,
): Promise<vscode.Disposable> {
  if (!configs?.values.length) {
    clearCompilerDiagnostics();
    return { dispose: () => undefined };
  }

  const abortController = new AbortController();
  let disposed = false;
  let subscription: { unsubscribe: () => void } | undefined;

  const onExternalAbort = () => {
    disposed = true;
    abortController.abort();
    subscription?.unsubscribe();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      return { dispose: () => undefined };
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const obsErrors = await getCompilerStream(
      configs,
      fdcEndpoint,
      abortController.signal,
    );
    if (disposed || abortController.signal.aborted) {
      return {
        dispose: () => {
          externalSignal?.removeEventListener("abort", onExternalAbort);
        },
      };
    }

    const obsConverter = {
      next(nextCompilerResponse: CompilerResponse) {
        if (disposed) {
          return;
        }
        if (nextCompilerResponse.result && nextCompilerResponse.result.errors) {
          fdcDiagnosticCollection.clear();
          const diagnostics = convertGQLErrorToDiagnostic(
            configs,
            nextCompilerResponse.result.errors,
          );
          fdcDiagnosticCollection.set(diagnostics);
        }
      },
      error(e: Error) {
        if (!disposed) {
          console.log("Stream closed with: ", e);
        }
      },
      complete() {
        if (!disposed) {
          console.log("Stream Closed");
        }
      },
    };
    subscription = obsErrors.subscribe(obsConverter);
  } catch (err) {
    if (!disposed && !abortController.signal.aborted) {
      console.log("Stream failed to connect with error: ", err);
    }
  }

  return {
    dispose: () => {
      disposed = true;
      externalSignal?.removeEventListener("abort", onExternalAbort);
      abortController.abort();
      subscription?.unsubscribe();
    },
  };
}

function convertGQLErrorToDiagnostic(
  configs: ResolvedDataConnectConfigs,
  gqlErrors: GraphqlError[],
): DiagnosticTuple[] {
  const perFileDiagnostics: Record<string, Diagnostic[]> = {};
  const dcPath = configs.values[0].path;
  for (const error of gqlErrors) {
    const file = error.extensions?.file;
    if (!file) {
      continue;
    }
    const absFilePath = path.join(dcPath, file);
    perFileDiagnostics[absFilePath] = perFileDiagnostics[absFilePath] || [];
    perFileDiagnostics[absFilePath].push({
      source: "Firebase SQL Connect: Compiler",
      message: error.message,
      severity: warningLevelToDiagnosticSeverity(error.extensions?.warningLevel),
      range: locationToRange(error.locations?.[0] || { line: 0, column: 0 }),
    });
  }
  return Object.keys(perFileDiagnostics).map((key) => {
    return [
      Uri.file(key),
      perFileDiagnostics[key],
    ] as DiagnosticTuple;
  });
}

function warningLevelToDiagnosticSeverity(level?: WarningLevel): DiagnosticSeverity {
  if (!level) {
    return DiagnosticSeverity.Error;
  }
  switch (level) {
    case "LOG_ONLY":
      return DiagnosticSeverity.Information;
    case "INTERACTIVE_ACK":
    case "REQUIRE_ACK":
      return DiagnosticSeverity.Warning;
    case "REQUIRE_FORCE":
      return DiagnosticSeverity.Error;
    default:
      return DiagnosticSeverity.Error;
  }
}

// Basic conversion from GraphQLError.SourceLocation to Range
function locationToRange(location: { line: number; column: number }): Range {
  const pos1 = new Position(location["line"] - 1, location["column"]);
  const pos2 = new Position(location["line"] - 1, location["column"]);
  return new Range(pos1, pos2);
}

async function abortableBackOff<T>(
  fn: () => Promise<T>,
  abortSignal?: AbortSignal,
): Promise<T> {
  const backoffPromise = backOff(fn, {
    retry: () => !abortSignal?.aborted,
  });
  if (!abortSignal) {
    return backoffPromise;
  }
  if (abortSignal.aborted) {
    throw new Error("Aborted");
  }
  // Keep backoffPromise handled if we bail early while sleeping between retries.
  backoffPromise.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Aborted"));
    abortSignal.addEventListener("abort", onAbort, { once: true });
    backoffPromise.then(
      (val) => {
        abortSignal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        abortSignal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Calls the DataConnect.StreamCompileErrors api.
 * Converts ReadableStream into Observable
 *  */

export async function getCompilerStream(
  configs: ResolvedDataConnectConfigs,
  dataConnectEndpoint: string,
  abortSignal?: AbortSignal,
): Promise<Observable<CompilerResponse>> {
  try {
    // TODO: eventually support multiple services
    const serviceId = configs.serviceIds[0];
    if (!serviceId || abortSignal?.aborted) {
      return of({});
    }
    const resp = await abortableBackOff(() => {
      if (abortSignal?.aborted) {
        return Promise.reject(new Error("Aborted"));
      }
      return fetch(
        dataConnectEndpoint + `/emulator/stream_errors?serviceId=${serviceId}`,
        {
          signal: abortSignal as any,
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "x-mantle-admin": "all",
          },
        },
      );
    }, abortSignal);

    if (abortSignal?.aborted || !resp.body) {
      (resp.body as any)?.destroy?.();
      return of({});
    }

    function fromStream(
      stream: NodeJS.ReadableStream,
      finishEventName = "end",
      dataEventName = "data",
    ): Observable<CompilerResponse> {
      stream.pause();

      return new Observable((observer) => {
        function dataHandler(data: string) {
          observer.next(JSON.parse(data));
        }

        function errorHandler(err: any) {
          if (abortSignal?.aborted) {
            observer.complete();
            return;
          }
          observer.error(JSON.parse(err));
        }

        function endHandler() {
          observer.complete();
        }

        stream.addListener(dataEventName, dataHandler);
        stream.addListener("error", errorHandler);
        stream.addListener(finishEventName, endHandler);

        stream.resume();

        return () => {
          stream.removeListener(dataEventName, dataHandler);
          stream.removeListener("error", errorHandler);
          stream.removeListener(finishEventName, endHandler);
          (stream as any)?.destroy?.();
        };
      });
    }
    return fromStream(resp.body);
  } catch (err) {
    if (!abortSignal?.aborted) {
      console.log("Stream failed to connect with error: ", err);
    }
    return of({});
  }
}
