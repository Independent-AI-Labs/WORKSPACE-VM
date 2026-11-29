import test from "node:test";
import assert from "node:assert/strict";
import {
  classificationHeaders,
  PURPOSE_HEADER,
  PURPOSE_MODERATION,
} from "../src/generate.ts";

test("classification headers tag the gateway purpose as moderation", () => {
  const headers = classificationHeaders({}, "ses_1");
  assert.equal(headers[PURPOSE_HEADER], PURPOSE_MODERATION);
});

test("classification headers keep the moderated session id", () => {
  const headers = classificationHeaders({}, "ses_1");
  assert.equal(headers["x-opencode-session"], "ses_1");
});

test("classification headers preserve provider route headers", () => {
  const headers = classificationHeaders(
    { "X-User-ID": "agent", "X-Tenant-ID": "default" },
    "ses_1",
  );
  assert.equal(headers["X-User-ID"], "agent");
  assert.equal(headers["X-Tenant-ID"], "default");
  assert.equal(headers[PURPOSE_HEADER], PURPOSE_MODERATION);
});

test("purpose marker cannot be overridden by route headers", () => {
  const headers = classificationHeaders(
    { [PURPOSE_HEADER]: "agent" },
    "ses_1",
  );
  assert.equal(headers[PURPOSE_HEADER], PURPOSE_MODERATION);
});