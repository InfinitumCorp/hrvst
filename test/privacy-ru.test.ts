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

test("links to a person's profile or chat are removed; a bare site name stays", () => {
  for (const link of [
    "t.me/ivan_petrov", "https://t.me/+AbCdEf123", "https://vk.com/id123456", "instagram.com/anna.smirnova/",
    "https://www.facebook.com/john.doe.12", "linkedin.com/in/john-doe", "wa.me/79123456789", "ok.ru/profile/5551234", "tiktok.com/@anna_k",
  ]) {
    const out = privacyFilter(`Пишите ${link} вечером.`);
    assert.equal(out.text, "Пишите [handle] вечером.", link);
    assert.deepEqual(out.redactions, ["handle"], link);
  }
  assert.equal(privacyFilter("Write to t.me/anna_k.").text, "Write to [handle].", "the full stop stays");
  for (const note of ["vk.com is down here", "The netflix.com/help poster is torn", "Sign says visit t.me for news"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("a Russian mobile written without 8 or +7 is removed", () => {
  for (const phone of ["912-345-67-89", "912 345 67 89", "(912) 345-67-89", "(912)345 67 89"]) {
    assert.equal(privacyFilter(`Тел. ${phone}, Иван.`).text, "Тел. [phone], Иван.", phone);
  }
  for (const note of ["Price 950 100 20 30 rubles".replace("950 100 20 30", "950, 100, 20, 30"), "Rooms 912-345 and 67-89"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("phone and ID numbers typed with dashes or full-width digits are removed", () => {
  for (const phone of [
    "+7 912 345\u201367\u201389", "8\u2011912\u2011345\u201167\u201189", "912\u2013345\u201367\u201389", "+44 20\u20137946\u20130958",
    "(555) 123\u20134567", "\uFF18\uFF19\uFF11\uFF12\uFF13\uFF14\uFF15\uFF16\uFF17\uFF18\uFF19",
  ]) {
    assert.equal(privacyFilter(`Тел. ${phone}, Иван.`).text, "Тел. [phone], Иван.", phone);
  }
  assert.equal(privacyFilter("СНИЛС 112\u2013233\u2013445 95").text, "СНИЛС [id]");
  assert.equal(privacyFilter("SSN 123\u201345\u20136789").text, "SSN [id]");
  assert.equal(privacyFilter("Открыто 10\u201318, этажи 2\u20135").text, "Открыто 10\u201318, этажи 2\u20135");
});

test("a Russian landline written without 8 or +7 is removed", () => {
  for (const phone of ["(495) 123-45-67", "(812)123 45 67", "495-123-45-67", "495 123-45-67", "343 123\u201345\u201367"]) {
    assert.equal(privacyFilter(`Тел. ${phone}, Иван.`).text, "Тел. [phone], Иван.", phone);
  }
  for (const note of ["Места 400 120 30 40", "Артикул 123-456-78-90"]) assert.equal(privacyFilter(note).text, note, note);
});

test("profile links on regional and mobile addresses are removed", () => {
  for (const link of ["https://ru-ru.facebook.com/john.doe", "mobile.twitter.com/jdoe", "vk.ru/ivan_petrov", "https://m.vk.ru/id12345"]) {
    assert.equal(privacyFilter(`Пишите ${link} вечером.`).text, "Пишите [handle] вечером.", link);
  }
});

test("phone and card numbers typed with dots, and card numbers with long dashes, are removed", () => {
  for (const phone of ["8.912.345.67.89", "+7.912.345.67.89", "8.912.345.6789"]) {
    assert.equal(privacyFilter(`Phone ${phone}.`).text, "Phone [phone].", phone);
  }
  for (const card of ["4111.1111.1111.1111", "4111–1111–1111–1111"]) {
    assert.equal(privacyFilter(`Card ${card}.`).text, "Card [card].", card);
  }
  // Coordinates, addresses, versions and dates keep their numbers.
  for (const plain of ["Point 59.9343, 30.3351", "Router 192.168.100.200", "Build 8.100.200.300", "Seen 08.12.2026 8.30", "Lot 1234.5678.9012.3456"]) {
    assert.equal(privacyFilter(plain).text, plain, plain);
  }
});

test("group invites, ok.ru pages and MAX profile links are removed", () => {
  for (const link of ["chat.whatsapp.com/AbCd1234EfGh", "https://ok.ru/ivan.petrov", "ok.ru/profile/123456789", "https://max.ru/u/abc123", "max.ru/join/AbC_12"]) {
    assert.equal(privacyFilter(`Write ${link}`).text, "Write [handle]", link);
  }
  for (const plain of ["ok.ru is slow today", "max.ru opened"]) assert.equal(privacyFilter(plain).text, plain, plain);
});
