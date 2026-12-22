import assert from "node:assert/strict";
import test from "node:test";
import { requestPath } from "./health-path.js";

test("returns the path without its query", () => {
  assert.equal(requestPath("/health"), "/health");
  assert.equal(requestPath("/health?check=1"), "/health");
  assert.equal(requestPath("/?check=1"), "/");
  assert.equal(requestPath("?check=1"), "/");
  assert.equal(requestPath(undefined), "/");
});

test("does not throw on malformed addresses", () => {
  for (const url of ["//", "///", "http://", "//[", "/%", "*"]) assert.doesNotThrow(() => requestPath(url), url);
  assert.notEqual(requestPath("//"), "/");
});
