import assert from "node:assert/strict";
import test from "node:test";
import * as schema from "@/lib/db/schema";
import { loadServerModule } from "./helpers/server-module";

const { deliverOrderMessage } = loadServerModule<typeof import("@/lib/data/order-submission")>(
  new URL("../data/order-submission.ts", import.meta.url),
  { mocks: { "@/lib/db/client": { schema } } },
);

type State = "delivered" | "rejected" | "uncertain";
function sender(...answers: (State | "throw")[]) {
  const calls = { count: 0 };
  return {
    calls,
    send: async () => {
      const answer = answers[calls.count++] ?? "throw";
      if (answer === "throw") throw new Error("timed out");
      return { state: answer, messageId: answer === "delivered" ? "111111111111111111" : null };
    },
  };
}

test("a timeout is tried once more, and the webhook is never used after one", async () => {
  for (const second of ["throw", "uncertain", "rejected"] as const) {
    const bot = sender("throw", second);
    const webhook = sender("delivered");
    const result = await deliverOrderMessage({ bot: bot.send, webhook: webhook.send });
    assert.equal(result.state, "uncertain", second);
    assert.equal(bot.calls.count, 2);
    assert.equal(webhook.calls.count, 0, "the bot's message may already be there");
  }
  const recovered = sender("uncertain", "delivered");
  assert.equal((await deliverOrderMessage({ bot: recovered.send })).state, "delivered");
});

test("a clear refusal goes to the webhook, once", async () => {
  const bot = sender("rejected");
  const webhook = sender("delivered");
  assert.equal((await deliverOrderMessage({ bot: bot.send, webhook: webhook.send })).state, "delivered");
  assert.equal(bot.calls.count, 1);

  const timedOut = sender("throw");
  assert.equal((await deliverOrderMessage({ webhook: timedOut.send })).state, "uncertain");
  assert.equal(timedOut.calls.count, 1, "a webhook repeat would post twice");
  assert.equal((await deliverOrderMessage({ bot: sender("rejected").send })).state, "rejected");
});
