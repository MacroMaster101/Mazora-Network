import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { metaDescription, plainDescription } from "@/lib/meta-description";

describe("plainDescription", () => {
  test("removes Markdown and line breaks", () => {
    assert.equal(
      plainDescription("## Big news\n\n**A new pass** is *here*.\n- `/warp` open\n> See [the store](https://example.com/store)"),
      "Big news A new pass is here. /warp open See the store",
    );
  });

  test("removes bold markers whose closing half was cut off", () => {
    assert.equal(plainDescription("Rewards: **Crates and"), "Rewards: Crates and");
  });

  test("removes Discord emoji, mentions and dividers", () => {
    assert.equal(plainDescription("<:gem:123456789012345678> Hi <@&111111111111111111>\n---\nBye"), "Hi Bye");
  });

  test("keeps underscores in names, and ordinary symbols", () => {
    assert.equal(plainDescription("Steve_42 and Alex_Builder pay 5 * 3 * 2 - ok"), "Steve_42 and Alex_Builder pay 5 * 3 * 2 - ok");
    assert.equal(plainDescription("__Under__ and _slanted_"), "Under and slanted");
  });
});

describe("metaDescription", () => {
  test("leaves short text alone", () => {
    assert.equal(metaDescription("Short and sweet."), "Short and sweet.");
    assert.equal(metaDescription(""), "");
  });

  test("shortens long text at a word boundary", () => {
    const result = metaDescription("word, ".repeat(60));
    assert.ok(result.length <= 156);
    assert.match(result, /word…$/);
  });

  test("never ends on half an emoji", () => {
    assert.doesNotMatch(metaDescription(`a${"\u{1F600}".repeat(100)}`), /[\uD800-\uDBFF]…$/);
  });
});
