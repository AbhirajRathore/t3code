import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";
import { bufferServiceWorkerMessages } from "./notifications/earlyServiceWorkerMessages";

handleChunkLoadErrors();
// Before the app chunk loads: a push notification tap that launches the app posts its thread then.
bufferServiceWorkerMessages();

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = import("./main")
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
