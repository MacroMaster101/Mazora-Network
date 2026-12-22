import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { hasOwnLoader, loadingLabelFor, loadingLayoutFor, loadingSceneFor } from "@/lib/loading-layout";

describe("loading placeholders", () => {
  test("each kind of page gets the shape it is laid out in", () => {
    const expected = {
      "/": "stage",
      "/store": "stage",
      "/store/made-up-rank": "article",
      "/news": "stage",
      "/news/made-up-story": "article",
      "/vote": "stage",
      "/players": "rows",
      "/players/Steve_42": "article",
      "/forums/topic/1": "rows",
      "/gallery": "cards",
      "/support": "cards",
      "/support/ticket": "columns",
      "/support/suggestions": "rows",
      "/terms": "legal",
      "/dashboard/settings": "account",
      "/admin": "account",
      "/two-factor": "ring",
      "/account-suspended": "ring",
    };
    for (const [path, layout] of Object.entries(expected)) assert.equal(loadingLayoutFor(path), layout, path);
  });

  test("pages with their own artwork keep it while loading", () => {
    assert.equal(loadingSceneFor("/store/made-up-rank"), "store");
    assert.equal(loadingSceneFor("/news"), "news");
    assert.equal(loadingSceneFor("/vote"), "vote");
    assert.equal(loadingSceneFor("/"), "valley");
  });

  test("the label names the destination", () => {
    assert.equal(loadingLabelFor("/game-modes/made-up-mode"), "Loading game modes");
    assert.equal(loadingLabelFor("/"), "Loading home");
  });

  test("only moves inside the dashboard or staff panel are left to their loading.tsx", () => {
    assert.equal(hasOwnLoader("/dashboard", "/dashboard/settings"), true);
    assert.equal(hasOwnLoader("/admin/users", "/admin"), true);
    assert.equal(hasOwnLoader("/", "/dashboard"), false);
    assert.equal(hasOwnLoader("/dashboard", "/admin"), false);
    assert.equal(hasOwnLoader("/store", "/news"), false);
    for (const area of ["dashboard", "admin"]) {
      assert.ok(existsSync(new URL(`../../app/${area}/loading.tsx`, import.meta.url)), area);
    }
  });

  test("public routes have no loading.tsx, which would turn a missing page's 404 into a 200", () => {
    for (const group of ["(site)", "(home)"]) {
      const files = readdirSync(new URL(`../../app/${group}`, import.meta.url), { recursive: true }).map(String);
      assert.deepEqual(files.filter((file) => /loading\.tsx$/.test(file)), [], group);
    }
  });

  test("the skeleton stays under the site header", () => {
    const css = readFileSync(new URL("../../styles/loading.css", import.meta.url), "utf8");
    const layer = Number(/\.page-skeleton \{[^}]*z-index: (\d+);/.exec(css)?.[1]);
    assert.ok(layer > 0 && layer < 50, "the header is z-50");
  });
});
