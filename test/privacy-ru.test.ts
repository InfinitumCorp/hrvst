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
