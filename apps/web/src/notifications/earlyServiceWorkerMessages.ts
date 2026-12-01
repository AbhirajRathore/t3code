// Imports nothing: bootstrap runs this before the app chunk loads.
const NO_MESSAGES: ReadonlyArray<unknown> = [];
let buffered: Array<unknown> = [];
let stopBuffering = () => {};

/**
 * Run before the app loads. A notification tap that launches the app posts its thread path as soon
 * as the page has parsed, before the app's own listener exists, and an unheard message is lost.
 */
export function bufferServiceWorkerMessages(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const keep = (event: MessageEvent) => {
    buffered.push(event.data);
  };
  navigator.serviceWorker.addEventListener("message", keep);
  stopBuffering = () => navigator.serviceWorker.removeEventListener("message", keep);
}

/** Stops buffering and returns the data of messages that arrived before the app listened. */
export function takeEarlyServiceWorkerMessages(): ReadonlyArray<unknown> {
  stopBuffering();
  stopBuffering = () => {};
  const messages = buffered.length === 0 ? NO_MESSAGES : buffered;
  buffered = [];
  return messages;
}
