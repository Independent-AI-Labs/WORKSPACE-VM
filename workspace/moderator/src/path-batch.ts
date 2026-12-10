import type { ModeratorClient } from "./adapter.ts";
import type { GenerateFn } from "./generate.ts";
import type { ModelSelector } from "./model-select.ts";
import { moderatePathAccessBatch, type PathRequest } from "./path-access.ts";

export const PATH_BATCH_WINDOW_MS = 400;

interface Bucket {
  requests: PathRequest[];
  timer: NodeJS.Timeout | undefined;
}

const buckets = new Map<string, Bucket>();

export interface PathQueueInput {
  client: ModeratorClient;
  request: PathRequest;
  selectors: readonly ModelSelector[];
  generate?: GenerateFn;
}

export function queuePathAccess(input: PathQueueInput): void {
  const sessionID = input.request.sessionID;
  if (typeof sessionID !== "string") {
    moderatePathAccessBatch({ client: input.client, requests: [input.request], selectors: input.selectors, generate: input.generate }).catch((error: unknown) => {
      console.error(`moderator path access error: ${String(error)}`);
    });
    return;
  }
  let bucket = buckets.get(sessionID);
  if (bucket === undefined) {
    bucket = { requests: [], timer: undefined };
    buckets.set(sessionID, bucket);
  }
  bucket.requests.push(input.request);
  if (bucket.timer !== undefined) clearTimeout(bucket.timer);
  bucket.timer = setTimeout(() => { flush(sessionID, input); }, PATH_BATCH_WINDOW_MS);
}

function flush(sessionID: string, input: PathQueueInput): void {
  const bucket = buckets.get(sessionID);
  if (bucket === undefined) return;
  buckets.delete(sessionID);
  moderatePathAccessBatch({ client: input.client, requests: bucket.requests, selectors: input.selectors, generate: input.generate }).catch((error: unknown) => {
    console.error(`moderator path access error: ${String(error)}`);
  });
}
