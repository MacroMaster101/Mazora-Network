import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { fetchBedrockOnline } from "@/lib/data/status";

const realFetch = globalThis.fetch;
const address = { bedrockIp: "bedrock.example.com", bedrockPort: "19132" };

/** Answers each provider by host; a missing one fails like a network error. */
function providers(answers: Record<string, unknown>) {
  const asked: string[] = [];
  globalThis.fetch = (async (input: string) => {
    asked.push(input);
    const host = new URL(input).hostname;
    if (!(host in answers)) throw new Error("unreachable");
    return Response.json(answers[host]);
  }) as typeof fetch;
  return asked;
}

describe("fetchBedrockOnline", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("asks the Bedrock endpoints about the Bedrock address and port", async () => {
    const asked = providers({});
    await fetchBedrockOnline(address);
    assert.equal(asked.length, 2);
    for (const url of asked) assert.match(url, /\/bedrock\/.*bedrock\.example\.com%3A19132$/);
  });

  test("is online when any provider reaches it", async () => {
    providers({ "api.mcsrvstat.us": { online: false }, "api.mcstatus.io": { online: true } });
    assert.equal(await fetchBedrockOnline(address), true);
  });

  test("is offline when the providers that answer say so", async () => {
    providers({ "api.mcstatus.io": { online: false } });
    assert.equal(await fetchBedrockOnline(address), false);
  });

  test("is unknown when no provider gives an answer", async () => {
    providers({ "api.mcsrvstat.us": { error: "busy" } });
    assert.equal(await fetchBedrockOnline(address), null);
  });
});
