import assert from "node:assert/strict";
import test from "node:test";
import { filesToRemove, ownFileName } from "@/lib/storage/avatar-bucket-files";

// One bucket, two features. Profile photos land as avatar-*.webp and uploaded
// Minecraft skins as skin-raw-*.png / skin-head-*.png, side by side in the same
// per-user folder.
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const USER = "00000000-0000-4000-8000-000000000001";

test("only the file that was replaced goes; one uploaded a moment ago by another request stays", () => {
  // The bug: this swept everything but its own file, so two uploads at once
  // deleted each other's and the profile was left pointing at nothing.
  const mine = `avatar-${NOW - MINUTE}-a.webp`;
  const theirs = `avatar-${NOW}-b.webp`;
  const old = `avatar-${NOW - 5 * MINUTE}-old.webp`;
  assert.deepEqual(filesToRemove({ names: [old, mine, theirs], replaced: [old], referenced: [mine], now: NOW }), [old]);
});

test("a file still in use is never removed, even when named as replaced or long old", () => {
  const photo = `avatar-${NOW - 400 * DAY}.webp`;
  assert.deepEqual(filesToRemove({ names: [photo], replaced: [photo], referenced: [photo], now: NOW }), []);
});

test("changing the photo leaves the uploaded skin, and its raw file, alone", () => {
  const stamp = NOW - 30 * DAY;
  const names = [`skin-raw-${stamp}.png`, `skin-head-${stamp}.png`, `avatar-${NOW - MINUTE}.webp`];
  assert.deepEqual(
    filesToRemove({ names, replaced: [names[2]], referenced: [`skin-head-${stamp}.png`], now: NOW }),
    [names[2]],
  );
});

test("an upload nothing has pointed at for a day is swept, of either kind", () => {
  const names = [`avatar-${NOW - 2 * DAY}-x.webp`, `skin-raw-${NOW - 2 * DAY}123.png`, `skin-head-${NOW - 60 * MINUTE}123.png`];
  assert.deepEqual(filesToRemove({ names, replaced: [], referenced: [], now: NOW }), names.slice(0, 2));
});

test("an unrecognised name is left alone", () => {
  // Deleting what neither feature claims is how an unrelated file disappears.
  const odd = ["legacy.png", "", "avatar", "skin-", "skin-other-1.png", `other-${NOW - 9 * DAY}.png`];
  assert.deepEqual(filesToRemove({ names: odd, replaced: odd, referenced: [], now: NOW }), []);
});

test("only a file in the member's own folder is recognised from its URL", () => {
  const base = "https://project.example.com/storage/v1/object/public/profile-avatars/";
  assert.equal(ownFileName(`${base}${USER}/avatar-1.webp`, USER), "avatar-1.webp");
  assert.equal(ownFileName(`${base}00000000-0000-4000-8000-000000000002/avatar-1.webp`, USER), null);
  assert.equal(ownFileName(`${base}${USER}/deeper/avatar-1.webp`, USER), null);
  assert.equal(ownFileName("https://cdn.discordapp.com/avatars/1/a.png", USER), null);
  assert.equal(ownFileName(null, USER), null);
});
