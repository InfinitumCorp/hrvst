import assert from "node:assert/strict";
import test from "node:test";
import { privacyFilter } from "../src/domain.ts";

test("Russian phone numbers in their usual spellings are removed", () => {
  for (const phone of ["+7 912 345 67 89", "+7 (912) 345-67-89", "8 (912) 345-67-89", "89123456789", "+79123456789", "8-912-345-67-89"]) {
    const out = privacyFilter(`Звоните ${phone}, спросить Ивана.`);
    assert.equal(out.text, "Звоните [phone], спросить Ивана.", phone);
    assert.deepEqual(out.redactions, ["phone"], phone);
  }
});

test("Russian number plates are removed, in Cyrillic or look-alike Latin letters", () => {
  for (const plate of ["А123ВС77", "а 123 вс 177", "A123BC77", "К 001 МР"]) {
    const out = privacyFilter(`Машина ${plate} стоит на тротуаре.`);
    assert.equal(out.text, "Машина [plate] стоит на тротуаре.", plate);
    assert.ok(out.redactions.includes("plate-like"), plate);
  }
});

test("card numbers that pass the Luhn check are removed; other digit runs stay", () => {
  const card = privacyFilter("Lost card 4111 1111 1111 1111 near the gate.");
  assert.equal(card.text, "Lost card [card] near the gate.");
  assert.deepEqual(card.redactions, ["card"]);
  assert.equal(privacyFilter("Terminal said 2200-1234-5678-9010 was declined").text.includes("[card]"), false, "fails Luhn");
});

test("ordinary observations keep their numbers", () => {
  for (const note of [
    "Очередь 14 человек, открыто 2 кассы из 6, ждали 15 минут.",
    "Молоко 89 рублей за литр, хлеб 45.",
    "Ступенек у входа 3, дверь 80 см.",
    "Bus 8 came at 18:05, about 20 people waiting.",
    "Опора освещения номер 123 не горит с 2024 года.",
  ]) {
    const out = privacyFilter(note);
    assert.equal(out.text, note, note);
    assert.deepEqual(out.redactions, [], note);
  }
});

test("SNILS, passport numbers, international phone numbers and IBANs are removed", () => {
  const cases: Array<[string, string, string]> = [
    ["СНИЛС 112-233-445 95 на стенде", "СНИЛС [id] на стенде", "national-id"],
    ["Паспорт 4510 123456 забыли у кассы", "Паспорт [id] забыли у кассы", "national-id"],
    ["Паспорт 45 10 123456 забыли", "Паспорт [id] забыли", "national-id"],
    ["Call +44 20 7946 0958 for the key", "Call [phone] for the key", "phone"],
    ["Звонить +375 29 123-45-67", "Звонить [phone]", "phone"],
    ["Sign says +49 30 12345678", "Sign says [phone]", "phone"],
    ["Pay to GB33 BUKB 2020 1555 5555 55 today", "Pay to [account] today", "bank-account"],
    ["IBAN DE89370400440532013000.", "IBAN [account].", "bank-account"],
  ];
  for (const [note, text, label] of cases) {
    const out = privacyFilter(note);
    assert.equal(out.text, text, note);
    assert.deepEqual(out.redactions, [label], note);
  }
  assert.equal(privacyFilter("Code AB12 CDEF 1234 5678 90 on the box").text.includes("[account]"), false, "fails the IBAN check");
  for (const note of ["Скамеек 12 из 40, 25 12 2026", "Цена 1 200 000 рублей", "+5 degrees at 10:30", "Подъезд 3, этажи 12-15"]) {
    assert.deepEqual(privacyFilter(note).redactions, [], note);
  }
});

test("Cyrillic email addresses and @handles are removed; a lone @ stays", () => {
  assert.deepEqual(privacyFilter("Пишите иван@почта.рф вечером"), { text: "Пишите [email] вечером", redactions: ["email"] });
  assert.deepEqual(privacyFilter("Telegram @ivan_petrov, ask for keys"), { text: "Telegram [handle], ask for keys", redactions: ["handle"] });
  assert.deepEqual(privacyFilter("Mail ivan.petrov@yandex.ru"), { text: "Mail [email]", redactions: ["email"] });
  for (const note of ["Meet @ the gate at 10:00", "Apples @5 each", "Bench @ 3rd street"]) assert.deepEqual(privacyFilter(note).redactions, [], note);
});

test("a place label goes through the filter before it reaches the market, keeping gate and road codes", async () => {
  const { HrvstBackend } = await import("../src/domain.ts");
  const s = new HrvstBackend();
  const cap = s.capture({ owner: "cid:field", note: "Broken step by the entrance.", placeLabel: "Ivan's porch, call +7 912 345 67 89 or ivan@mail.ru", placeClass: "street" });
  const { capture, packet } = s.refine(cap.id);
  assert.equal(packet!.placeLabel, "Ivan's porch, call [phone] or [email]");
  assert.deepEqual(capture.redactions.sort(), ["email", "phone"]);
  assert.equal(capture.placeLabel, "Ivan's porch, call +7 912 345 67 89 or ivan@mail.ru", "the owner's own capture keeps what they typed");
  s.decide(packet!.id, "list", 30);
  assert.doesNotMatch(JSON.stringify(s.market()), /912|ivan@/);
  assert.equal(s.verifyChain().ok, true);
  // A follow-up starts from the place the owner typed, not the filtered copy, and is filtered again for the market.
  const later = s.followUp(packet!.id, { note: "Step fixed now.", status: "fixed" });
  assert.equal(later.placeLabel, capture.placeLabel);
  assert.equal(s.refine(later.id).packet!.placeLabel, "Ivan's porch, call [phone] or [email]");

  for (const label of ["Gate B12", "M25 junction 4", "Aisle 6", "Building C3"]) {
    const c = s.capture({ owner: "cid:field", note: `Queue at ${label}.`, placeLabel: label, placeClass: "street" });
    assert.equal(s.refine(c.id).packet!.placeLabel, label, label);
  }
  assert.equal(privacyFilter("Gate B12").text, "Gate [plate]", "notes still take Latin plate-like codes");
});
