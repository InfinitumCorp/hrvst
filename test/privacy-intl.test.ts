import assert from "node:assert/strict";
import test from "node:test";
import { HrvstBackend, privacyFilter } from "../src/domain.ts";

test("email addresses in Cyrillic and other scripts are removed", () => {
  for (const email of ["иван@почта.рф", "Мария.Петрова@пример.рус", "ivan.petrov@yandex.ru"]) {
    const out = privacyFilter(`Пишите на ${email} до пятницы.`);
    assert.equal(out.text, "Пишите на [email] до пятницы.", email);
    assert.deepEqual(out.redactions, ["email"], email);
  }
});

test("phone numbers with any + country code are removed", () => {
  for (const phone of ["+44 20 7946 0958", "+49 30 12345678", "+380 44 123 4567", "+86 138 0013 8000", "+375 (29) 123-45-67", "+998 90 123 45 67"]) {
    const out = privacyFilter(`Call ${phone} after six.`);
    assert.equal(out.text, "Call [phone] after six.", phone);
    assert.deepEqual(out.redactions, ["phone"], phone);
  }
});

test("Russian identity numbers are removed: SNILS, INN with valid check digits, passport", () => {
  const cases: Array<[string, string]> = [
    ["СНИЛС 112-233-445 95, выдан давно", "СНИЛС [id], выдан давно"],
    ["ИНН 7707083893 у кассы", "ИНН [id] у кассы"],
    ["ИНН 500100732259 у кассы", "ИНН [id] у кассы"],
    ["паспорт 45 12 345678 лежал на стойке", "паспорт [id] лежал на стойке"],
    ["паспорт 4512 345678 лежал на стойке", "паспорт [id] лежал на стойке"],
  ];
  for (const [note, want] of cases) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["national-id"], note);
  }
});

test("an IBAN that passes the mod-97 check is removed whole", () => {
  for (const iban of ["DE89 3704 0044 0532 0130 00", "GB82WEST12345698765432", "FR14 2004 1010 0505 0001 3M02 606"]) {
    const out = privacyFilter(`Pay to ${iban} today.`);
    assert.equal(out.text, "Pay to [account] today.", iban);
    assert.deepEqual(out.redactions, ["bank-account"], iban);
  }
});

test("messenger and social handles are removed; Infinitum product mentions stay", () => {
  const out = privacyFilter("Owner is @ivan_petrov on Telegram, ask @conjure or @Search for more.");
  assert.equal(out.text, "Owner is [handle] on Telegram, ask @conjure or @Search for more.");
  assert.deepEqual(out.redactions, ["handle"]);
});

test("ordinary counts, prices, times and sizes still stay as written", () => {
  for (const note of [
    "Queue of 12 people at 14:30, price 99.90 RUB, 3 of 8 tills open.",
    "Цена 1 500 000 руб., площадь 45 м², 2026 год.",
    "+5 people joined, 10% off, door 90 cm wide.",
    "Meet @ 6pm at gate 4.",
    "ул. Ленина 5, кв. 12, этаж 3.",
  ]) {
    const out = privacyFilter(note);
    assert.equal(out.text, note, note);
    assert.deepEqual(out.redactions, [], note);
  }
});

test("the place label goes through the privacy filter too, since the market shows it to anyone", () => {
  const store = new HrvstBackend();
  const cap = store.capture({ owner: "cid:a", note: "Entry door does not lock.", placeLabel: "Ivan's door, call +7 916 123-45-67, ivan@mail.ru", placeClass: "street" });
  const packet = store.refine(cap.id).packet!;
  store.decide(packet.id, "list", 10);
  const label = store.market()[0]!.placeLabel;
  assert.doesNotMatch(label, /916|ivan@/);
  assert.match(label, /\[phone\]/);
  assert.equal(packet.placeLabel, label);
  assert.ok(cap.redactions.includes("phone") || cap.redactions.some((r) => /phone/.test(r)));
  // An ordinary label stays as written.
  const plain = store.capture({ owner: "cid:a", note: "Queue of twelve people.", placeLabel: "Pyaterochka, Tverskaya 12", placeClass: "retail" });
  assert.equal(store.refine(plain.id).packet!.placeLabel, "Pyaterochka, Tverskaya 12");
});

test("the filter stays linear on long words with no @ (the email pattern was quadratic)", () => {
  privacyFilter("warm up");
  const long = "я".repeat(20_000);
  const started = performance.now();
  privacyFilter(long);
  assert.ok(performance.now() - started < 400, `took ${(performance.now() - started).toFixed(0)} ms`);
  assert.equal(privacyFilter("пишите иван.петров@почта.рф или a.b+c@mail.example.com").text, "пишите [email] или [email]");
});
