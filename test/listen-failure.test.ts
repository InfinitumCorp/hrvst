import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HrvstBackend } from "../src/domain.ts";

// A server that cannot get its port, restarted again and again by its service manager, must not add a backup
// each time: the newest `keep` would soon be copies from the failed starts, and the older good ones removed.
test("a server whose port is taken says so, exits and takes no backup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-port-taken-"));
  const busy = createServer();
  try {
    await new Promise<void>((resolve) => busy.listen(0, "0.0.0.0", resolve));
    const { port } = busy.address() as { port: number };
    const data = join(dir, "data.json");
    const store = new HrvstBackend();
    store.file = data;
    store.save();
    const before = readFileSync(data, "utf8");
    const backups = join(dir, "backups");
    // Its own settings file, so the test neither reads nor writes one in the repository.
    const settings = join(dir, "settings.json");
    writeFileSync(settings, "{}");

    const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../src/server.ts", import.meta.url))], {
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        HRVST_API_TOKEN: "svc",
        HRVST_DATA_FILE: data,
        HRVST_BACKUP_DIR: backups,
        HRVST_SETTINGS_PATH: settings,
      },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));

    assert.equal(code, 1, err);
    assert.match(err, new RegExp(`HRVST could not listen on port ${port}: `));
    assert.doesNotMatch(err, /\n\s+at /, "a message, not a stack trace");
    assert.doesNotMatch(out, /HRVST backup|HRVST listening/);
    assert.deepEqual(existsSync(backups) ? readdirSync(backups) : [], []);
    assert.equal(readFileSync(data, "utf8"), before, "the running server's data file is left as it was");
  } finally {
    busy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
