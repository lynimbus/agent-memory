/**
 * Compatibility facade re-exporting the main-thread read worker client.
 */

export {
  getReadWorkerThreadId,
  runReadInWorker,
  shutdownReadWorker,
  terminateReadWorker,
} from "./read-worker-client.mjs";
