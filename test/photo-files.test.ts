import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HrvstBackend, openBackend, photoDir } from "../src/domain.ts";
import type { StrippedPhoto } from "../src/photo.ts";

const photo = (fill: number): StrippedPhoto => ({ type: "image/png", bytes: Buffer.alloc(2048, fill), width: 32, height: 16, removed: [] });

function withFile(run: (file: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-photos-"));
  try {
    run(join(dir, "hrvst.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("photos are kept as their own files, not inside the data file, and come back after a restart", () => withFile((file) => {
  const s = openBackend(file);
  const cap = s.capture({ owner: "cid:a", note: "Graffiti on the underpass wall.", placeLabel: "Underpass", placeClass: "street" });
  s.addPhoto(cap.id, photo(7), true, "cid:a");
  s.save();
  const data = readFileSync(file, "utf8");
  assert.equal(data.includes(Buffer.alloc(2048, 7).toString("base64")), false, "no base64 picture in the data file");
  assert.deepEqual(JSON.parse(data).photoFiles, [{ captureId: cap.id, type: "image/png" }]);
  assert.deepEqual(readFileSync(join(photoDir(file), cap.id)), Buffer.alloc(2048, 7));
  const back = openBackend(file);
  assert.deepEqual(back.photoOfCapture(cap.id, "cid:a").bytes, Buffer.alloc(2048, 7));
}));

test("a photo file is written once; later saves do not rewrite it", () => withFile((file) => {
  const s = openBackend(file);
  const cap = s.capture({ owner: "cid:a", note: "Bin overflowing at the stop.", placeLabel: "Stop", placeClass: "street" });
  s.addPhoto(cap.id, photo(1), true, "cid:a");
  s.save();
  const target = join(photoDir(file), cap.id);
  // Plant a marker: a rewrite would replace it.
  writeFileSync(target, "marker");
  s.capture({ owner: "cid:b", note: "Another note.", placeLabel: "Elsewhere", placeClass: "street" });
  s.save();
  assert.equal(readFileSync(target, "utf8"), "marker");
  // After a restart the store knows the file is there too.
  const back = openBackend(file);
  back.capture({ owner: "cid:c", note: "Third note.", placeLabel: "There", placeClass: "street" });
  back.save();
  assert.equal(readFileSync(target, "utf8"), "marker");
}));

test("a removed or erased photo's file is deleted; a photo a buyer paid for stays", () => withFile((file) => {
  const s = openBackend(file);
  const gone = s.capture({ owner: "cid:a", note: "Loose cable on the pole.", placeLabel: "Pole", placeClass: "street" });
  s.addPhoto(gone.id, photo(2), true, "cid:a");
  const sold = s.capture({ owner: "cid:a", note: "Cracked kerb by the crossing.", placeLabel: "Crossing", placeClass: "street" });
  s.addPhoto(sold.id, photo(3), true, "cid:a");
  s.save();
  s.removePhoto(gone.id, "cid:a");
  s.save();
  assert.equal(existsSync(join(photoDir(file), gone.id)), false);
  const { packet } = s.refine(sold.id, false, "cid:a");
  s.decide(packet!.id, "list", 10, "cid:a");
  s.credit("cid:buyer", 10, "top up");
  s.license(packet!.id, "cid:buyer");
  s.eraseAccount("cid:a");
  s.save();
  assert.deepEqual(readdirSync(photoDir(file)), [sold.id]);
}));

test("a data file from before photo files, with pictures inline, still loads and moves them out on the next save", () => withFile((file) => {
  const s = new HrvstBackend();
  const cap = s.capture({ owner: "cid:a", note: "Puddle across the path.", placeLabel: "Path", placeClass: "street" });
  s.addPhoto(cap.id, photo(9), true, "cid:a");
  writeFileSync(file, JSON.stringify(s.toJSON()));
  const back = openBackend(file);
  assert.deepEqual(back.photoOfCapture(cap.id, "cid:a").bytes, Buffer.alloc(2048, 9));
  back.save();
  assert.equal(JSON.parse(readFileSync(file, "utf8")).photos, undefined, "no pictures inline any more");
  assert.ok(statSync(join(photoDir(file), cap.id)).isFile());
  assert.deepEqual(openBackend(file).photoOfCapture(cap.id, "cid:a").bytes, Buffer.alloc(2048, 9));
}));

test("a data file naming a photo id with a path in it is refused", () => withFile((file) => {
  const s = new HrvstBackend();
  writeFileSync(file, JSON.stringify({ ...s.toJSON(), photoFiles: [{ captureId: "../../etc/passwd", type: "image/png" }] }));
  assert.throws(() => openBackend(file), /bad photo id/);
}));

test("on open, temp files and photo files the data file no longer names are removed", () => withFile((file) => {
  const s = openBackend(file);
  const kept = s.capture({ owner: "cid:a", note: "Cracked step.", placeLabel: "Stairs", placeClass: "street" });
  s.addPhoto(kept.id, photo(1), true, "cid:a");
  s.save();
  // A crash after the data file stopped naming a photo, but before the photo file went; and mid-save.
  writeFileSync(join(photoDir(file), "cap_0000-orphan"), Buffer.alloc(16, 9));
  writeFileSync(join(photoDir(file), `${kept.id}.4242.tmp`), Buffer.alloc(16, 9));
  writeFileSync(`${file}.4242.tmp`, "{");
  writeFileSync(`${file}.notes`, "someone else's file");
  const back = openBackend(file);
  assert.deepEqual(readdirSync(photoDir(file)), [kept.id]);
  assert.equal(existsSync(`${file}.4242.tmp`), false);
  assert.equal(existsSync(`${file}.notes`), true, "only HRVST's own temp files go");
  assert.deepEqual(back.photoOfCapture(kept.id, "cid:a").bytes, Buffer.alloc(2048, 1));
}));
