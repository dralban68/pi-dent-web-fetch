// The extraction worker's entry (specs/web-fetch.md#package): plain JavaScript, since a worker gets
// plain Node, which does not strip TypeScript types under node_modules. It loads the package's
// TypeScript through jiti, as the host loads the extension; `extract-worker-entry.ts` handles the
// messages.
import { createJiti } from "jiti";

await createJiti(import.meta.url).import("./extract-worker-entry.ts");
