// The PDF worker's entry (specs/web-fetch.md#package): plain JavaScript, since a worker gets plain
// Node, which does not strip TypeScript types under node_modules. It loads the package's
// TypeScript through jiti, as the host loads the extension; `pdf-worker-entry.ts` handles the
// messages.
import { createJiti } from "jiti";

await createJiti(import.meta.url).import("./pdf-worker-entry.ts");
