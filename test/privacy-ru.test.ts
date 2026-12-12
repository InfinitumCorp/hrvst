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

test("phones, cards and addresses written with dots, invisible characters or odd spaces are still removed", () => {
  for (const [note, label] of [
    ["Звоните 8.912.345.67.89, спросить Ивана.", "phone"],
    ["Звоните +7.912.345.67.89, спросить Ивана.", "phone"],
    ["Звоните 912.345.67.89, спросить Ивана.", "phone"],
    ["Звоните 495.123.45.67, спросить Ивана.", "phone"],
    ["Звоните +7 912 345​67 89, спросить Ивана.", "phone"],
    ["Звоните 8 912 345 67 89, спросить Ивана.", "phone"],
    ["Пишите ivan​@mail.ru, спросить Ивана.", "email"],
    ["Пишите ivan＠mail．ru, спросить Ивана.", "email"],
    ["Пишите ｉｖａｎ＠ｍａｉｌ．ｒｕ, спросить Ивана.", "email"],
    ["Карта 4111 1111 1111 1111, спросить Ивана.", "card"],
    ["Карта 4111 1111 1111 1111, спросить Ивана.", "card"],
    ["Карта 4111–1111–1111–1111, спросить Ивана.", "card"],
    ["Карта 4111.1111.1111.1111, спросить Ивана.", "card"],
    ["Звоните ٨٩١٢٣٤٥٦٧٨٩, спросить Ивана.", "phone"],
    ["Звоните ८ ९१२ ३४५ ६७ ८९, спросить Ивана.", "phone"],
  ] as const) {
    const out = privacyFilter(note);
    assert.match(out.text, new RegExp(`^\\S+ \\[${label}\\], спросить Ивана\\.$`), note);
    assert.deepEqual(out.redactions, [label], note);
  }
});

test("dotted numbers that are not phones or cards stay, and emoji keep their joiners", () => {
  for (const note of ["Version 1.123.45.67 shipped", "Build 2.10.0.1 out", "Prices 12.50 13.40 15.20 16.80 17.10", "Family 👨‍👩‍👧 at the gate"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("Russian phones broken up digit by digit, in odd groups or with underscores or slashes, and lower-case IBANs, are removed", () => {
  for (const [note, label] of [
    ["Звоните 8 9 1 2 3 4 5 6 7 8 9, спросить Ивана.", "phone"],
    ["Звоните +7 9 1 2 3 4 5 6 7 8 9, спросить Ивана.", "phone"],
    ["Звоните 89 12 34 56 78 9, спросить Ивана.", "phone"],
    ["Звоните 8_912_345_67_89, спросить Ивана.", "phone"],
    ["Звоните 8/912/345/67/89, спросить Ивана.", "phone"],
    ["Звоните 7 912 345 67 89, спросить Ивана.", "phone"],
    ["Звоните 8.9.1.2.3.4.5.6.7.8.9, спросить Ивана.", "phone"],
    ["Счёт de89 3704 0044 0532 0130 00, спросить Ивана.", "bank-account"],
    ["Счёт de89370400440532013000, спросить Ивана.", "bank-account"],
  ] as const) {
    const out = privacyFilter(note);
    const token = label === "phone" ? "phone" : "account";
    assert.equal(out.text, `${note.split(" ")[0]} [${token}], спросить Ивана.`, note);
    assert.deepEqual(out.redactions, [label], note);
  }
});

test("rows of prices, sizes, times and dates are not taken for a broken-up phone", () => {
  for (const note of ["Prices 8 400 300 250 120 rub", "Open 8:00-21:00, 7 days", "Queue 7 people, 3 tills, wait 15 min", "From 8.12.2026 to 9.12.2026", "Sizes 38 39 40 41 42 43", "Rooms 7 8 9 10 11 12 13 14"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("a profile link's query, Telegram and Viber app links, and punycode email domains are removed whole", () => {
  for (const [note, token] of [
    ["Профиль https://www.facebook.com/profile.php?id=1000123, спросить Ивана.", "handle"],
    ["Профиль t.me/ivan_petrov?start=1, спросить Ивана.", "handle"],
    ["Профиль tg://resolve?domain=ivan_petrov, спросить Ивана.", "handle"],
    ["Профиль viber://chat?number=%2B79123456789, спросить Ивана.", "handle"],
    ["Почта ivan@xn--80a1acny.xn--p1ai, спросить Ивана.", "email"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, `${note.split(" ")[0]} [${token}], спросить Ивана.`, note);
    assert.deepEqual(out.redactions, [token], note);
  }
});

test("bracketed-@ emails, slashed cards, and Discord, GitHub, MAX, Dzen, ok.ru, Skype and WhatsApp links are removed", () => {
  for (const [note, token] of [
    ["Почта ivan[at]mail.ru, спросить Ивана.", "email"],
    ["Почта ivan (at) mail (dot) ru, спросить Ивана.", "email"],
    ["Почта ivan(собака)mail.ru, спросить Ивана.", "email"],
    ["Почта ivan [at] gmail [dot] com, спросить Ивана.", "email"],
    ["Карта 4111/1111/1111/1111, спросить Ивана.", "card"],
    ["Профиль https://discord.com/users/123456789012345678, спросить Ивана.", "handle"],
    ["Профиль discord.gg/abcd123, спросить Ивана.", "handle"],
    ["Профиль github.com/ivanpetrov, спросить Ивана.", "handle"],
    ["Профиль max.ru/u/ivan_petrov, спросить Ивана.", "handle"],
    ["Профиль dzen.ru/ivan_petrov, спросить Ивана.", "handle"],
    ["Профиль ok.ru/ivan.petrov, спросить Ивана.", "handle"],
    ["Профиль youtube.com/@ivanpetrov, спросить Ивана.", "handle"],
    ["Профиль skype:ivan.petrov?call, спросить Ивана.", "handle"],
    ["Профиль whatsapp://send?phone=79123456789, спросить Ивана.", "handle"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, `${note.split(" ")[0]} [${token}], спросить Ивана.`, note);
    assert.deepEqual(out.redactions, [token], note);
  }
});

test("an unbracketed 'at', a bare site name, and slashed rows of numbers stay", () => {
  for (const note of ["Meet at mail.ru office", "Write me (at) noon. Thanks", "Prices 1200/1500/1800/2000", "Years 2024/2025/2026/2027", "ok.ru is slow today", "youtube.com was down"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("long digit runs go whole, not leaving a prefix; dotted handles and old-layout licences are removed", () => {
  for (const [note, token] of [
    ["Счёт 40817810099910004312, спросить Ивана.", "account"],
    ["Полис 1234567890123456, спросить Ивана.", "id"],
    ["Номер 12345678901234, спросить Ивана.", "id"],
    ["Инстаграм @ivan.petrov, спросить Ивана.", "handle"],
    ["Права 77 АВ 123456, спросить Ивана.", "id"],
    ["СТС 77АВ123456, спросить Ивана.", "id"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, `${note.split(" ")[0]} [${token}], спросить Ивана.`, note);
    assert.equal(out.redactions.length, 1, note);
  }
  assert.equal(privacyFilter("Size 42 EU 123456, write @ivan_petrov.").text, "Size 42 EU 123456, write [handle].");
});

test("vehicle identification numbers are removed; a plain digit run or a code with I, O or Q is not one", () => {
  for (const note of ["VIN XTA210990Y2766389, спросить Ивана.", "VIN 1hgcm82633a004352, спросить Ивана."]) {
    const out = privacyFilter(note);
    assert.equal(out.text, "VIN [id], спросить Ивана.", note);
    assert.deepEqual(out.redactions, ["vehicle-id"], note);
  }
  assert.equal(privacyFilter("SKU ABC123DEF456GHI78").text, "SKU ABC123DEF456GHI78");
  assert.deepEqual(privacyFilter("No 12345678901234567").redactions, ["national-id"]);
});

test("network addresses (MAC, IPv6, IPv4) are removed; versions, dates, times and dotted phones are not taken for one", () => {
  for (const addr of ["00:1A:2B:3C:4D:5E", "00-1a-2b-3c-4d-5e", "2001:db8::8a2e:370:7334", "2001:0db8:85a3:0000:0000:8a2e:0370:7334", "fe80::1", "192.168.1.15"]) {
    const out = privacyFilter(`Роутер ${addr}, спросить Ивана.`);
    assert.equal(out.text, "Роутер [id], спросить Ивана.", addr);
    assert.deepEqual(out.redactions, ["network-address"], addr);
  }
  for (const note of ["Release v1.2.3.4 is out", "Open 10.12.2026 at 12:30:45", "Score 10::30", "Build 1.2.3.4.5", "Mark cafe:beef"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
  assert.deepEqual(privacyFilter("Call 8.912.345.67.89").redactions, ["phone"]);
});

test("a bare handle named by its site goes and the site name stays; a plain word after the site name stays", () => {
  for (const [note, want] of [["telegram: ivan_petrov", "telegram: [handle]"], ["Telegram - ivan.petrov, call", "Telegram - [handle], call"], ["skype ivan.petrov88", "skype [handle]"], ["вк ivan_99", "вк [handle]"], ["whatsapp:ivan_99", "whatsapp:[handle]"]] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["handle"], note);
  }
  for (const note of ["telegram channel is busy", "Telegram: down", "VK: 2 reviews", "tg: v1.2"]) assert.equal(privacyFilter(note).text, note, note);
});

test("an email with a space around the @ or the last dot is removed; an @ in ordinary text stays", () => {
  for (const note of ["write ivan.petrov @ mail.ru", "write ivan.petrov @mail.ru", "write ivan.petrov@ mail.ru", "write ivan@mail. ru", "write ivan.petrov@gmail .com"]) {
    const out = privacyFilter(note);
    assert.equal(out.text, "write [email]", note);
    assert.deepEqual(out.redactions, ["email"], note);
  }
  for (const note of ["price @ 50 rub", "meet @ the gate", "ivan@home. Then we left", "lunch @ cafe. Me too", "Queue @ 5pm. Then"]) assert.equal(privacyFilter(note).text, note, note);
});

test("crypto wallet addresses (Ethereum, Bitcoin, Litecoin, TRON, TON) are removed whole; a near miss or a long word stays", () => {
  for (const addr of [
    "0x52908400098527886E0F7030069857D2E4169EE7",
    "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
    "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy",
    "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
    "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4",
    "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0",
    "TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7",
    "EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N",
  ]) {
    const out = privacyFilter(`Кошелёк ${addr}, спросить Ивана.`);
    assert.equal(out.text, "Кошелёк [id], спросить Ивана.", addr);
    assert.deepEqual(out.redactions, ["crypto-wallet"], addr);
  }
  for (const note of [
    "Кошелёк 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb",
    "Кошелёк bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdx",
    "Кошелёк EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2M",
    "Supercalifragilisticexpialidocious, 0xdeadbeef",
  ]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("a password, PIN or door code after its name goes and the name stays; the name alone or with a plain word stays", () => {
  for (const [note, want] of [
    ["пароль: qwerty123", "пароль: [secret]"],
    ["Password: hunter2.", "Password: [secret]."],
    ["Wi-Fi пароль 12345678, спросить Ивана.", "Wi-Fi пароль [secret], спросить Ивана."],
    ["пароль от wi-fi: Home_2024!", "пароль от wi-fi: [secret]!"],
    ["код подъезда 1234", "код подъезда [secret]"],
    ["Код от домофона — 47К1234.", "Код от домофона — [secret]."],
    ["домофон 47К1234", "домофон [secret]"],
    ["пин-код 1234", "пин-код [secret]"],
    ["pin-код: 0000", "pin-код: [secret]"],
    ["gate code 4512#", "gate code [secret]"],
    ["пароль: 89123456789", "пароль: [secret]"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["secret"], note);
  }
  for (const note of ["пароль простой", "Password reset desk on floor 2", "pin 2 is loose", "домофона нет", "спроси пароль у Ивана"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("a Russian full name with a patronymic or initials goes; a patronymic alone, a place or a name in a street's name stays", () => {
  for (const [note, want] of [
    ["Иванов Иван Иванович живёт тут", "[name] живёт тут"],
    ["Спросить Ивана Петровича у входа", "Спросить [name] у входа"],
    ["Позвонить Анне Сергеевне.", "Позвонить [name]."],
    ["Звонила Мария Ильинична Петрова, жалоба", "Звонила [name], жалоба"],
    ["Директор Петров П.П., кабинет 3", "Директор [name], кабинет 3"],
    ["Ответил И. И. Иванов", "Ответил [name]"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["name"], note);
  }
  for (const note of [
    "Спросить Петровича", "Звонил И.И.", "Старый Москвич стоит", "Город Барановичи", "Петровский парк", "Кафе Спящая Царевна",
    "улица Адама Мицкевича, 5", "Школа им. Дмитрия Шостаковича", "памятник Ивану Петровичу",
  ]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("an INN or OGRN after its name goes as a document number, not a phone; a 12-digit INN goes by its check digits", () => {
  for (const [note, want] of [
    ["ИНН 7707083893, звонить днём", "ИНН [id], звонить днём"],
    ["ИНН: 500100732259", "ИНН: [id]"],
    ["инн 500100732259", "инн [id]"],
    ["ИНН\u20137707083893", "ИНН\u2013[id]"],
    ["ОГРН 1027700132195", "ОГРН [id]"],
    ["ОГРНИП 304500116000157", "ОГРНИП [id]"],
    ["INN 7707083893", "INN [id]"],
    ["Клиент 500100732259 ждёт", "Клиент [id] ждёт"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["national-id"], note);
  }
  // A 12-digit run that fails the INN check digits, or a phone, keeps its old label; a word ending in "инн" is no name.
  for (const [note, label] of [["заказ 123456789012", "phone"], ["Тел. 89123456789", "phone"], ["МИННЕСОТА 7707083893", "phone"]] as const) {
    assert.deepEqual(privacyFilter(note).redactions, [label], note);
  }
});

test("a document number after its name goes whole, spaced or not: SNILS, OMS policy, passport", () => {
  for (const [note, want] of [
    ["полис ОМС 7700 0000 1234 5678", "полис ОМС [id]"],
    ["паспорт 4510№123456", "паспорт [id]"],
    ["паспорт серия 4510 номер 123456, выдан 12.03.2015", "паспорт серия [id], выдан 12.03.2015"],
    ["снилс 11223344595", "снилс [id]"],
    ["Passport no. 4510123456", "Passport no. [id]"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["national-id"], note);
  }
  for (const note of ["полис на 2 года", "ОМС 12 шт по 300 р", "полис до 2027 года 15 000 руб", "passport photos 3 x 4 cm 100 руб"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("a product barcode after its name stays; a phone or a wrong check digit after the same name does not", () => {
  for (const note of [
    "Штрихкод 4607001771234, цена 89.90",
    "штрих-код: 4607001771234",
    "EAN-13: 4 600494 000010",
    "EAN 4600494000010",
    "UPC-A 036000291452",
    "GTIN-14 14600494000017",
    "ШК № 4607001771234",
    "barcode 46006050273496",
  ]) {
    const out = privacyFilter(note);
    assert.equal(out.text, note, note);
    assert.deepEqual(out.redactions, [], note);
  }
  // A phone never has a barcode's length (11 digits), a wrong check digit is no barcode, an unnamed one may be an
  // ОГРН, and the phone after a barcode in the same note still goes.
  for (const [note, want] of [
    ["штрихкод 8 912 345 67 89", "штрихкод [phone]"],
    ["EAN 89123456789", "EAN [phone]"],
    ["EAN 4600494000013", "EAN [phone]"],
    ["Звоните 4600494000010", "Звоните [phone]"],
    ["EAN 4600494000010 тел 89123456789", "EAN 4600494000010 тел [phone]"],
  ] as const) {
    assert.equal(privacyFilter(note).text, want, note);
  }
  // The private-use characters that hide a barcode from the rules cannot be typed in to hide a phone.
  assert.equal(privacyFilter("\uE008\uE009 89123456789 \uE001").text, "[phone]");
});

test("a card security code or a one-time code after its name goes and the name stays; the name alone stays", () => {
  for (const [note, want] of [
    ["CVV 123, срок 12/27", "CVV [secret], срок 12/27"],
    ["cvc: 456", "cvc: [secret]"],
    ["CVC2 789", "CVC2 [secret]"],
    ["карта 4111 1111 1111 1111 cvv 123", "карта [card] cvv [secret]"],
    ["код безопасности 321", "код безопасности [secret]"],
    ["смс-код 482913", "смс-код [secret]"],
    ["код из смс: 4829", "код из смс: [secret]"],
    ["код подтверждения 123-456", "код подтверждения [secret]"],
    ["OTP 998877", "OTP [secret]"],
    ["verification code: 551204", "verification code: [secret]"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.ok(out.redactions.includes("secret"), note);
    assert.ok(!out.redactions.includes("plate-like"), note);
  }
  for (const note of ["CVV на обороте карты", "код подтверждения не пришёл", "OTP приходит долго", "security code is on the back"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("a flat number after its name goes and the street stays; a flat's size, a room count or a quarter of the year stays", () => {
  for (const [note, want] of [
    ["ул. Ленина, д. 5, кв. 12", "ул. Ленина, д. 5, кв. [address]"],
    ["квартира 45, 3 этаж", "квартира [address], 3 этаж"],
    ["кв 45, подъезд 2, этаж 5", "кв [address], подъезд 2, этаж 5"],
    ["кв. 7б, домофон 7", "кв. [address], домофон 7"],
    ["Flat 3, 12 High St", "Flat [address], 12 High St"],
    ["apt 4B", "apt [address]"],
    ["Apartment 12.", "Apartment [address]."],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["home-address"], note);
  }
  for (const note of [
    "2-комн. кв. 54 м2", "кв. 54 кв.м", "45 кв. м", "кв.м 45", "цена за кв. метр", "в квартире 3 комнаты", "кв. 2 спальни",
    "в 3 кв. 2025 года", "1 кв. 2026 г.", "4 кв 2025", "flat 20 minute walk", "flat 5% fee",
  ]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("a foreign passport number after its name goes, spaced or not", () => {
  for (const [note, want] of [
    ["загранпаспорт 751234567", "загранпаспорт [id]"],
    ["загран 75 1234567", "загран [id]"],
    ["загранпаспорт № 75 1234567", "загранпаспорт № [id]"],
    ["заграничный паспорт 751234567", "заграничный паспорт [id]"],
  ] as const) {
    assert.equal(privacyFilter(note).text, want, note);
  }
});

test("map coordinates are removed as a location; prices, thousands, versions, times, angles and small measurements stay", () => {
  for (const [note, want] of [
    ["Точка 55.7558, 37.6173, спросить Ивана.", "Точка [location], спросить Ивана."],
    ["Точка 55,7558 37,6173, спросить Ивана.", "Точка [location], спросить Ивана."],
    ["Точка N 55.7558 E 37.6173, спросить Ивана.", "Точка [location], спросить Ивана."],
    ["Точка 55.7558° с.ш. 37.6173° в.д., спросить Ивана.", "Точка [location], спросить Ивана."],
    ["Точка 55.755° N 37.617° E, спросить Ивана.", "Точка [location], спросить Ивана."],
    ["Точка 51.5074, -0.1278, спросить Ивана.", "Точка [location], спросить Ивана."],
    ["Точка https://maps.google.com/?q=55.7558,37.6173 спросить Ивана.", "Точка https://maps.google.com/?q=[location] спросить Ивана."],
    ["Точка https://yandex.ru/maps/?ll=37.617635,55.755814&z=17 спросить Ивана.", "Точка https://yandex.ru/maps/?ll=[location]&z=17 спросить Ивана."],
    ["Точка google.com/maps/@55.7558246,37.6172999,17z спросить Ивана.", "Точка google.com/maps/@[location],17z спросить Ивана."],
    ["Точка geo:55.755,37.617?z=16 спросить Ивана.", "Точка geo:[location]?z=16 спросить Ивана."],
    ["Точка 55°45'21\"N 37°37'04\"E, спросить Ивана.", "Точка [location] [location], спросить Ивана."],
    ["Точка N 55°45.350' E 037°37.067', спросить Ивана.", "Точка [location] [location], спросить Ивана."],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["location"], note);
  }
  for (const note of ["Цены 12.500, 13.750 руб", "Цены 12,500 13,750", "Итого 1,250,000", "Version 1.2345 2.3456", "Время 12.30 13.45",
    "Курс 91.2345 99.8765", "Угол 30°15'", "Жара 25°", "Вес 1.250 кг и 2.500 кг", "Зазор 0.0123 0.0456", "Сетка ll=37.61,55.75"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("a birth date after its name, or before г.р., is removed and the name stays; a date with no such name stays", () => {
  for (const [note, want] of [
    ["Дата рождения: 12.03.1985, Москва", "Дата рождения: [date], Москва"],
    ["У Ивана др 12.03, позвать", "У Ивана др [date], позвать"],
    ["д.р. 12 марта 1985 г.", "д.р. [date]"],
    ["Родился 5 мая 1990 года в Твери", "Родился [date] в Твери"],
    ["12.03.1985 г.р., Тверь", "[date] г.р., Тверь"],
    ["born on March 12, 1985 in Tver", "born on [date] in Tver"],
    ["DOB: 1985-03-12", "DOB: [date]"],
    ["D.O.B. 12 Mar 1985", "D.O.B. [date]"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["birth-date"], note);
  }
  for (const note of ["Приём 12.03.2026 в 10:00", "Родился в Москве", "Дата рождения неизвестна", "born in 1985", "После рождения 2 детей", "Open 10.12.2026"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
});

test("cadastral numbers and postal tracking numbers with a right check digit are removed; times and wrong check digits stay", () => {
  for (const [note, want, label] of [
    ["Кадастровый номер 77:01:0001001:1234, спросить Ивана.", "Кадастровый номер [id], спросить Ивана.", "property-id"],
    ["Трек RA123456785RU, спросить Ивана.", "Трек [id], спросить Ивана.", "parcel-id"],
    ["Трек ra 123 456 785 ru, спросить Ивана.", "Трек [id], спросить Ивана.", "parcel-id"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, [label], note);
  }
  for (const note of ["Код RA123456780RU", "Время 12:30:45", "Счёт 12:30", "Матч 2:1"]) assert.equal(privacyFilter(note).text, note, note);
});

test("a 16- to 19-digit number after a card's name goes as a card even when the Luhn check fails", () => {
  for (const [note, want] of [
    ["Карта 4276 3800 1234 5678, спросить Ивана.", "Карта [card], спросить Ивана."],
    ["Номер карты: 2200 1234 5678 9012", "Номер карты: [card]"],
    ["Card 5469-3800-1234-5678", "Card [card]"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["card"], note);
  }
  for (const note of ["Карта 2 шт 1234", "Мир 2022 года", "Карта 4276 3800 1234"]) assert.equal(privacyFilter(note).text, note, note);
});

test("a full UK postcode goes whole as an address, also in a place label; its outward half alone stays a plate", () => {
  for (const [note, want] of [
    ["Shop at 10 Downing St, SW1A 2AA, ask Ivan.", "Shop at 10 Downing St, [address], ask Ivan."],
    ["Flat in M1 1AE near the station", "Flat in [address] near the station"],
    ["EC1A 1BB", "[address]"],
    ["Ramp at B33 8TH.", "Ramp at [address]."],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, ["postcode"], note);
  }
  assert.equal(privacyFilter("Corner of SW1A 2AA", { plates: false }).text, "Corner of [address]");
});

test("UK and other national-form phone numbers, NI numbers and spaced SSNs go whole", () => {
  for (const [note, want, label] of [
    ["Call 020 7946 0958 please", "Call [phone] please", "phone"],
    ["Mob 07700 900123.", "Mob [phone].", "phone"],
    ["Tel 0161 496 0000", "Tel [phone]", "phone"],
    ["Ruf 030 12345678 an", "Ruf [phone] an", "phone"],
    ["NI number QQ 12 34 56 C", "NI number [id]", "national-id"],
    ["NINO AB123456D ok", "NINO [id] ok", "national-id"],
    ["US SSN 123 45 6789", "US SSN [id]", "national-id"],
    ["Social security number: 123.45.6789", "Social security number: [id]", "national-id"],
  ] as const) {
    const out = privacyFilter(note);
    assert.equal(out.text, want, note);
    assert.deepEqual(out.redactions, [label], note);
  }
  for (const note of ["Цена 0.5 кг", "Score 0 12 34", "Open 08:30 to 17:00", "Rows 0123 4567 8901 2345 6789", "Счёт 0:1", "Version 0.10.2"]) {
    assert.equal(privacyFilter(note).text, note, note);
  }
  for (const note of ["Gate A1 2 floors up", "Size M 2XL", "Room B2 3rd floor"]) {
    assert.ok(!privacyFilter(note).redactions.includes("postcode"), note);
  }
});
