// A worker thread of the manifest tests (specs/web-fetch.md#tests): plain JavaScript, since a worker
// gets plain Node; it loads the job module through jiti with no alias, as pi-dent's job worker does
// (specs/web-fetch.md#package), and posts the type of its `run` and the outcome of one call of it.
import { parentPort, workerData } from "node:worker_threads";

import { createJiti } from "jiti";

const job = await createJiti(import.meta.url).import(workerData.module);
const controller = {
  signal: new AbortController().signal,
  progress() {},
  complete: () => Promise.reject(new Error("no completion is expected")),
};
const outcome = typeof job.run === "function" ? await job.run(workerData.input, controller) : null;
parentPort.postMessage({ run: typeof job.run, outcome });
