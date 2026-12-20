import assert from "node:assert/strict";
import test from "node:test";
import { datePlaylist, playlistSettings, recentRecordIds, selectEndpoint } from "./datePlaylist";

test("moving an endpoint across the other keeps the picked day and a valid range", () => {
  const range = { from: "2026-12-01", to: "2026-12-14" };
  assert.deepEqual(selectEndpoint(range, "from", "2026-12-16"), { from: "2026-12-16", to: "2026-12-16" });
  assert.deepEqual(selectEndpoint(range, "to", "2026-11-30"), { from: "2026-11-30", to: "2026-11-30" });
  assert.deepEqual(selectEndpoint(range, "from", "2025-12-31"), { from: "2025-12-31", to: range.to });
});

test("replaying a long range preserves every ID and starts in full sequential mode", () => {
  const ids = Array.from({ length: 123 }, (_, i) => "card:" + i);
  const list = datePlaylist({ from: "2026-12-01", to: "2026-12-14" }, ids);
  const recent = JSON.parse(JSON.stringify({ ...list, recordIds: recentRecordIds(list.id, ids) }));
  assert.deepEqual(recent.recordIds, ids);
  assert.deepEqual(playlistSettings(recent.id, "shuffle", "sentence"), { order: "sequential", mode: "full" });
  assert.deepEqual(playlistSettings("folder:123", "shuffle", "sentence"), { order: "shuffle", mode: "sentence" });
});
