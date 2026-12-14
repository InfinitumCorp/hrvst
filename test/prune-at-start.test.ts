import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { USAGE_RETENTION_DAYS } from "../src/usage.ts";

// The hourly timer alone never fires on a server restarted more often than that, or for the first hour
// after a long stop, so events past their retention period stayed in the data file.
test("a starting server removes usage events past their retention period and saves the result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-prune-start-"));
  try {
    const store = getBackend();
    store.file = join(dir, "data.json");
    const old = Date.now() - (USAGE_RETENTION_DAYS + 5) * 86_400_000;
    store.usage.record("cid:ada", "veil", [{ name: "old.event" }], old);
    store.usage.record("cid:ada", "veil", [{ name: "new.event" }]);
    store.save();
    assert.equal(store.usage.events("cid:ada").length, 2);

    const server = createHrvstServer("svc");
    try {
      // Not before the caller's own start-up work (the backup of the file as it was) is done.
      assert.equal(store.usage.events("cid:ada").length, 2);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(store.usage.events("cid:ada").map((e) => e.name), ["new.event"]);
      const saved = readFileSync(store.file, "utf8");
      assert.ok(!saved.includes("old.event"), "the expired event is gone from the data file");
      assert.ok(saved.includes("new.event"));
    } finally {
      server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
