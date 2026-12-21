import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, getBackend } from "../src/domain.ts";
import { parseCsv } from "../src/bulk.ts";
import { createHrvstServer } from "../src/server.ts";

test("CSV: quotes, doubled quotes, CRLF, blank lines and loose column names", () => {
  const rows = parseCsv(
    '﻿Note,Place label,place_class,Tags\r\n' +
      '"Bin full, again",Bus stop,street,"bins;bus-stop"\r\n' +
      '\r\n' +
      '"She said ""closed""",Shop,retail,\n' +
      "Line\nbreak inside,,,",
  );
  assert.deepEqual(rows, [
    { note: "Bin full, again", placeLabel: "Bus stop", placeClass: "street", tags: "bins;bus-stop" },
    { note: 'She said "closed"', placeLabel: "Shop", placeClass: "retail" },
    { note: "Line" },
    { note: "break inside" },
  ], "an unquoted line break ends the row");
  assert.throws(() => parseCsv("note,email\nx,y"), /unknown column "email"/);
  assert.throws(() => parseCsv("placeLabel\nx"), /needs a note column/);
  assert.throws(() => parseCsv('note\n"open'), /unclosed quote/);
  assert.throws(() => parseCsv("note,note\nx,y"), /twice/);
  assert.throws(() => parseCsv("note\nx,y"), /line 2 has more fields/);
  assert.throws(() => parseCsv(""), /empty/);
  assert.throws(() => parseCsv(`note\n${"x\n".repeat(101)}`), /at most 100/);
  assert.deepEqual(parseCsv('note\n"multi\nline"'), [{ note: "multi\nline" }]);
});

test("an import adds good rows, reports bad ones and skips what is already there", () => {
  const s = new HrvstBackend();
  s.capture({ owner: "cid:a", note: "Already here.", placeLabel: "Park", placeClass: "field" });
  const result = s.importCaptures("cid:a", [
    { note: "Broken swing.", placeLabel: "Park", placeClass: "field", category: "maintenance", severity: 3 },
    { error: "invalid placeClass" },
    { note: "Already here.", placeLabel: "Park", placeClass: "field" },
    { note: "", placeLabel: "Park", placeClass: "field" },
    { note: "Broken swing.", placeLabel: "Park", placeClass: "field" },
    { note: "Tags wrong", placeLabel: "", placeClass: "street", tags: ["a b"] },
  ]);
  assert.equal(result.imported, 1);
  assert.deepEqual(result.duplicates, [3, 5], "both the old capture and a repeat inside the file count");
  assert.deepEqual(result.errors.map((e) => e.row), [2, 4, 6]);
  assert.equal(result.errors[0]!.error, "invalid placeClass");
  const made = s.captures.get(result.captureIds[0]!)!;
  assert.deepEqual([made.owner, made.category, made.severity, made.status], ["cid:a", "maintenance", 3, "captured"]);
  assert.throws(() => s.importCaptures("cid:a", []), /nothing to import/);
  assert.equal(s.importCaptures("cid:b", [{ note: "Already here.", placeLabel: "Park", placeClass: "field" }]).imported, 1, "duplicates are per owner");
});

test("an import matches earlier captures whatever whitespace or a missing place label came with", () => {
  const s = new HrvstBackend();
  s.capture({ owner: "cid:a", note: "Queue by door.", placeLabel: " Park ", placeClass: "field" });
  const first = s.importCaptures("cid:a", [
    { note: "Queue by door.", placeLabel: "Park", placeClass: "field" },
    { note: "No label given.", placeLabel: "", placeClass: "street" as const },
  ]);
  // The stored form is what counts: " Park " was kept as "Park", and no label as "unspecified".
  assert.deepEqual(first.duplicates, [1], "the padded label still matches");
  assert.deepEqual(first.imported, 1);
  s.capture({ owner: "cid:a", note: "No label given.", placeLabel: "", placeClass: "street" });
  const onceMore = s.importCaptures("cid:a", [
    { note: "No label given.", placeLabel: "", placeClass: "street" as const },
    { note: "No label given.", placeLabel: "", placeClass: "street" as const },
    { note: "Queue by door.", placeLabel: "  Park  ", placeClass: "field" },
  ]);
  assert.deepEqual(onceMore.duplicates, [1, 2, 3], "missing label column and extra whitespace dedupe");
  assert.deepEqual(onceMore.imported, 0);
});

test("with refine, each new capture is filtered into a packet; restricted places stay on the device", () => {
  const s = new HrvstBackend();
  const result = s.importCaptures(
    "cid:a",
    [
      { note: "Queue of 12 at the till, call 555-123-4567 for info.", placeLabel: "Till", placeClass: "retail" },
      { note: "Waiting room full.", placeLabel: "Ward", placeClass: "hospital" },
    ],
    true,
  );
  assert.deepEqual([result.imported, result.refined, result.excluded], [2, 1, 1]);
  const [till, clinic] = result.captureIds.map((id) => s.captures.get(id)!);
  assert.equal(till!.status, "refined");
  assert.match(till!.note, /\[phone\]/);
  assert.equal(clinic!.status, "excluded");
  assert.equal([...s.packets.values()].filter((p) => p.owner === "cid:a").length, 1);
});

test("POST /v1/captures/import takes CSV or rows", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown) =>
    fetch(`${base}/v1/captures/import`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const csv = "note,placeLabel,placeClass,category,severity,tags\n" +
      "Loose paving slab.,Market square,street,hazard,4,paving;trip\n" +
      "Nobody here,Nowhere,moon,,,\n" +
      "Lift out of order.,Station,public_building,accessibility,,lift\n";
    const res = await post({ owner: "cid:bulk", csv, refine: true });
    assert.equal(res.status, 201);
    const out = await res.json();
    assert.deepEqual([out.imported, out.refined, out.excluded], [2, 2, 0]);
    assert.deepEqual(out.errors, [{ row: 2, error: "invalid placeClass" }]);
    const slab = getBackend().captures.get(out.captureIds[0])!;
    assert.deepEqual([slab.category, slab.severity, slab.tags, slab.mediaKind], ["hazard", 4, ["paving", "trip"], "note"]);

    const again = await (await post({ owner: "cid:bulk", csv })).json();
    assert.equal(again.imported, 0, "the same file twice adds nothing");
    assert.deepEqual(again.duplicates, [1, 3]);

    const rows = await (await post({ owner: "cid:bulk", rows: [{ note: "Default place is the street." }, "text", { note: "x", area: { lat: 1, lon: 1 } }] })).json();
    assert.equal(rows.imported, 1);
    assert.deepEqual(rows.errors.map((e: { error: string }) => e.error), ["a row must be an object", "an import cannot carry an area"]);

    assert.equal((await post({ owner: "cid:bulk" })).status, 400);
    assert.equal((await post({ owner: "cid:bulk", csv: "note,ssn\nx,1" })).status, 400);
    assert.equal((await post({ owner: "cid:bulk", rows: Array.from({ length: 101 }, () => ({ note: "x" })) })).status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("CSV saved with semicolons (Excel in Russia) or pasted with tabs is read the same", () => {
  assert.deepEqual(parseCsv('\uFEFFnote;placeLabel;severity;tags\r\nМусор, снова;Остановка;3;"bins;bus-stop"\r\n"Яма; глубокая";;;\r\n'), [
    { note: "Мусор, снова", placeLabel: "Остановка", severity: "3", tags: "bins;bus-stop" },
    { note: "Яма; глубокая" },
  ]);
  assert.deepEqual(parseCsv("\nnote\tplace label\nBin full; again, still\tStop"), [{ note: "Bin full; again, still", placeLabel: "Stop" }]);
  // A comma header stays a comma file, whatever the rows hold.
  assert.deepEqual(parseCsv("note,tags\nOne; two,a;b"), [{ note: "One; two", tags: "a;b" }]);
  assert.deepEqual(parseCsv("note\nOne; two"), [{ note: "One; two" }]);
});

test("CSV: rows of empty cells and empty unnamed columns, as spreadsheets save them, are ignored", () => {
  assert.deepEqual(parseCsv("note,tags,,\r\nA,bins,,\r\n,,,\r\n , ,,\r\nB,,,\r\n"), [{ note: "A", tags: "bins" }, { note: "B" }]);
  assert.deepEqual(parseCsv(";;\nnote;;severity\nA;;2\n;;\n"), [{ note: "A", severity: "2" }]);
  assert.equal(parseCsv(`note,\n${"x,\n".repeat(100)}${",\n".repeat(50)}`).length, 100, "empty rows do not count");
  assert.throws(() => parseCsv("note,\nx,kept?"), /column 2 has values but no name/);
});

test("a large file of blank space is refused quickly, and blank lines before the header still work", () => {
  const start = performance.now();
  assert.throws(() => parseCsv(" ".repeat(190_000)), /empty/);
  assert.throws(() => parseCsv(`${" ".repeat(190_000)}\n\t`), /empty/);
  assert.ok(performance.now() - start < 5_000);
  assert.deepEqual(parseCsv("\n  \r\nnote;severity\nA bin;2\n"), [{ note: "A bin", severity: "2" }]);
});

test("CSV: quoted fields keep embedded line breaks and separators, and structural errors are refused", () => {
  assert.deepEqual(parseCsv('note,tags\r\n"line one\r\nline two","a,b"\r\n'), [{ note: "line one\r\nline two", tags: "a,b" }]);
  assert.throws(() => parseCsv('note\n"never closed\n'), /unclosed quote/);
  assert.throws(() => parseCsv("note\nA,extra\n"), /line 2 has more fields than the header/);
  assert.throws(() => parseCsv("note,Note\nA,B\n"), /a column appears twice/);
  assert.throws(() => parseCsv("tags\nx\n"), /needs a note column/);
  assert.throws(() => parseCsv("note\n" + "x\n".repeat(101)), /at most 100 rows/);
  assert.equal(parseCsv("note\n" + "x\n".repeat(100)).length, 100);
  assert.deepEqual(parseCsv("note\n"), [], "a header-only file has no rows");
});
