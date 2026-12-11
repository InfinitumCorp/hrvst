import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, getBackend } from "../src/domain.ts";
import { parseCsv } from "../src/bulk.ts";
import { createHrvstServer } from "../src/server.ts";

test("CSV saved by Excel with Russian or European settings (semicolons between fields) is read too", () => {
  const rows = parseCsv(
    "﻿\r\nNote;Place label;Place class;Tags\r\n" +
      'Очередь 12 человек, 2 кассы;Магазин;retail;"queue;tills"\r\n' +
      '"Цена 89,50 руб; акция";Рынок;retail;\r\n',
  );
  assert.deepEqual(rows, [
    { note: "Очередь 12 человек, 2 кассы", placeLabel: "Магазин", placeClass: "retail", tags: "queue;tills" },
    { note: "Цена 89,50 руб; акция", placeLabel: "Рынок", placeClass: "retail" },
  ]);
  // Only the header decides: a one-column file keeps a semicolon typed in a note, and a comma header stays commas.
  assert.deepEqual(parseCsv("note\nQueue long; two tills\nfine"), [{ note: "Queue long; two tills" }, { note: "fine" }]);
  assert.deepEqual(parseCsv("note,tags\nA;B,x;y"), [{ note: "A;B", tags: "x;y" }]);
});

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
  // The line in the file, past blank lines and a quoted note that runs over two lines (LF, CRLF or CR).
  for (const nl of ["\n", "\r\n", "\r"]) {
    assert.throws(() => parseCsv(["note", "", "\"two" + nl + "lines\"", "fine", "x,y"].join(nl)), /line 6 has more fields/, JSON.stringify(nl));
  }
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
    const odd = await (await post({ owner: "cid:bulk", rows: [{ note: { text: "hi" } }, { note: "Broken bench in the park.", placeLabel: ["Park"] }] })).json();
    assert.equal(odd.imported, 0, "an object or list is not text, so no \"[object Object]\" capture is made");
    assert.deepEqual(odd.errors.map((e: { error: string }) => e.error), ["note must be text", "placeLabel must be text"]);
    // null or blank area and placeClass are "not given", as a blank CSV cell is: the place is the street.
    const blanks = await (await post({ owner: "cid:bulk", rows: [{ note: "Blank place class.", placeClass: "" }, { note: "Null place class.", placeClass: null, area: null }, { note: "Blank area.", area: "" }] })).json();
    assert.deepEqual([blanks.imported, blanks.errors], [3, []]);
    assert.deepEqual(blanks.captureIds.map((id: string) => getBackend().captures.get(id)!.placeClass), ["street", "street", "street"]);

    assert.equal((await post({ owner: "cid:bulk" })).status, 400);
    assert.equal((await post({ owner: "cid:bulk", csv: "note,ssn\nx,1" })).status, 400);
    assert.equal((await post({ owner: "cid:bulk", rows: Array.from({ length: 101 }, () => ({ note: "x" })) })).status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
