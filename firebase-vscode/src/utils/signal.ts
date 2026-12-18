import { ReadonlySignal, Signal } from "@preact/signals-react";

/** Waits for a signal value to not be undefined */
export async function firstWhereDefined<T>(
  signal: Signal<T | undefined> | ReadonlySignal<T | undefined>,
): Promise<T> {
  const result = await firstWhere(signal, (v) => v !== undefined);
  return result!;
}

/** Waits for a signal value to respect a certain condition */
export function firstWhere<T>(
  signal: Signal<T> | ReadonlySignal<T>,
  predicate: (value: T) => boolean,
  abortSignal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let dispose: (() => void) | undefined;

    const cleanup = () => {
      abortSignal?.removeEventListener("abort", onAbort);
      dispose?.();
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error("Aborted"));
    };

    if (abortSignal?.aborted) {
      onAbort();
      return;
    }

    abortSignal?.addEventListener("abort", onAbort, { once: true });

    dispose = signal.subscribe((value) => {
      if (settled) {
        return;
      }
      if (predicate(value)) {
        settled = true;
        abortSignal?.removeEventListener("abort", onAbort);
        dispose?.();
        resolve(value);
      }
    });

    // `@preact/signals` invokes `subscribe` synchronously with the initial value
    // before `dispose` is assigned, so ensure we unsubscribe if it matched immediately.
    if (settled) {
      dispose();
    }
  });
}

/** Calls a callback when the signal value changes.
 *
 * This will not call the callback immediately, but only after the value changes.
 */
export function onChange<T>(
  signal: Signal<T>,
  callback: (previous: T, value: T) => void,
): () => void {
  var previous: { value: T } | undefined = undefined;

  return signal.subscribe((value) => {
    // Updating "previous" before calling the callback,
    // to handle cases where the callback throws an error.
    const previousValue = previous;
    previous = { value };

    if (previousValue) {
      callback(previousValue.value, value);
    }
  });
}
