// A worker thread of the lock tests (specs/web-fetch.md#tests): plain JavaScript, since a worker gets
// plain Node; it loads the lock module through jiti, as a job worker will. `loop` takes, renews and
// releases the entry's lock `rounds` times once it is loaded, marking each hold; `hold` takes it and
// keeps it until the worker is terminated.
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

import { createJiti } from "jiti";

const lock = await createJiti(import.meta.url).import("../../lib/lock.ts");
const { dir, mode, rounds, limits } = workerData;

/** Marks one hold with a file created exclusively: a hold that overlaps another finds it. */
async function inside() {
  const marker = join(dir, "inside");
  let handle;
  try {
    handle = await open(marker, "wx");
  } catch (error) {
    if (error.code === "EEXIST") return 1;
    throw error;
  }
  await handle.close();
  await sleep(3);
  await unlink(marker);
  return 0;
}

if (mode === "loop") {
  parentPort.postMessage({ ready: true });
  let overlaps = 0;
  for (let round = 0; round < rounds; round += 1) {
    await lock.withHolds({ limits }, () =>
      lock.withEntryLock(dir, async () => {
        overlaps += await inside();
      }),
    );
  }
  parentPort.postMessage({ overlaps });
} else {
  // The interval keeps the worker alive: the lease's own timer does not.
  setInterval(() => {}, 1000);
  await lock.withHolds({ limits }, () =>
    lock.withEntryLock(dir, async () => {
      parentPort.postMessage({ held: true });
      await new Promise(() => {});
    }),
  );
}
