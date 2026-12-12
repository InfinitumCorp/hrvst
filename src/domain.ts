import { createHash, randomBytes } from "node:crypto";
import {
  cohortPrice,
  cohortShownPeople,
  describeUsage,
  UsageLedger,
  USAGE_MIN_EVENTS,
  type CohortReport,
  type UsageEvent,
  type UsageState,
  type UsageSummary,
} from "./usage.ts";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { StrippedPhoto } from "./photo.ts";
import {
  CONTRIBUTOR_SHARE_BPS,
  PLATFORM_FEE_BPS,
  type Activity,
  type ActivityKind,
  CATEGORIES,
  type Area,
  type Answer,
  type ArchitectSignal,
  type Question,
  type QuestionKind,
  type Category,
  type Details,
  type Board,
  type ChainReport,
  type Capture,
  FOLLOW_UP_STATUSES,
  type FollowUpStatus,
  type PhotoRef,
  type CreditEntry,
  type Delivery,
  type Grant,
  type Listing,
  type Mission,
  type Recurrence,
  type Packet,
  type PlaceClass,
  type ProofCheck,
  type SubmissionPreview,
  type FactValue,
  type BooksReport,
} from "./types.ts";
import { CHECKLISTS } from "./checklists.ts";
import { getMasterKey, openValue, SealCache } from "./atrest.ts";
import {
  SUMMARY_MAX_PACKETS,
  SUMMARY_MIN_PACKETS,
  SUMMARY_MIN_PEOPLE,
  SUMMARY_PRICE_PER_PACKET,
  summarise,
  type FactSummary,
} from "./summary.ts";

/** What a summary would cover, shown free before buying: sizes and which fields were answered, no figures. */
export interface SummaryOffer {
  category: Category;
  packets: number;
  contributors: number;
  fields: Array<{ key: string; answered: number }>;
  priceCredits: number;
  /** False, with the reason, while it covers too few packets or people. */
  available: boolean;
  reason?: string;
}

export { CONTRIBUTOR_SHARE_BPS, PLATFORM_FEE_BPS };
export type { ArchitectSignal, Board, Capture, Delivery, Grant, Listing, Mission, Packet, PlaceClass };

export type MarketSort = "newest" | "cheapest" | "quality" | "urgent";

/** What one capture needs; see HrvstBackend.capture. */
export type CaptureInput = Parameters<HrvstBackend["capture"]>[0];

/** The outcome of a bulk import. Row numbers count from 1, the first data row. */
export interface ImportResult {
  imported: number;
  /** New captures turned into packets (with refine). */
  refined: number;
  /** New captures at restricted places, kept on the device (with refine). */
  excluded: number;
  duplicates: number[];
  errors: Array<{ row: number; error: string }>;
  captureIds: string[];
}

/**
 * Narrow the market: place text, minimum quality (0 to 1), maximum price, a permitted use, a category,
 * a tag and a minimum severity; and an order ("urgent" puts the most severe first).
 */
export interface MarketFilter {
  q?: string;
  minQuality?: number;
  maxPrice?: number;
  use?: string;
  category?: Category;
  tag?: string;
  minSeverity?: number;
  /** With `withinKm`: only packets whose area lies that close to this point (snapped to the grid). */
  near?: Area;
  withinKm?: number;
  /** Only packets that come with a photo. */
  withPhoto?: boolean;
  /** Only packets with this checklist field filled in (see checklists.ts). */
  fact?: string;
  /** Only packets about the product with this barcode. */
  barcode?: string;
  /** Only packets in this line of observations (a packet id: the first one, or any one in it). */
  thread?: string;
  sort?: MarketSort;
}

/** Stands in for another person's Cumulus ID in what one person sees. */
export const ANONYMOUS = "anonymous";
/** How many activity lines the store keeps in all; a person's board shows their latest 50. */
export const ACTIVITY_CAP = 20_000;
/**
 * How many activity lines one account keeps. Without it, one person claiming and releasing someone's
 * mission over and over (each a line for the buyer) could fill the shared store and push out everyone's feed.
 */
export const ACTIVITY_PER_ACCOUNT = 200;
/** Holds mission rewards between posting and acceptance. */
export const ESCROW = "escrow";

/** After this long without a submission, the buyer may cancel a claimed mission. */
export const CLAIM_TIMEOUT_MS = 1000 * 60 * 60 * 24 * 7;
/**
 * How many missions one person can hold claimed (not yet submitted) at a time, so nobody can claim every
 * open mission and sit on them until the buyers may cancel.
 */
export const OPEN_CLAIMS_PER_PERSON = 10;
/** After giving a mission back, the same person waits this long to claim it again (each claim and release tells the buyer). */
export const RECLAIM_WAIT_MS = 10 * 60_000;

const RESTRICTED = new Set<PlaceClass>(["private_residence", "school", "hospital", "military", "home_interior"]);

/** A restricted observation may stay in the silo. It is never listed, licensed, or paid through a mission. */
function restrictedSalePlace(packet: { permittedUses: string[] }): string | null {
  const mark = packet.permittedUses.find((use) => use.startsWith("restricted:"));
  return mark ? mark.slice("restricted:".length) : null;
}

/** Activity lines whose title is a packet's place name (the others carry a mission title, a category or an app). */
const PLACE_TITLED = new Set<ActivityKind>(["sold", "packet_expired", "look_again", "follow_up_asked", "follow_up_listed"]);

export class HrvstError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "HrvstError";
    this.status = status;
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Bytes(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The most copies one mission can be posted in. */
export const MISSION_MAX_COPIES = 20;
/** The longest a look-again reminder can be set ahead. */
export const REMIND_MAX_DAYS = 90;
/** A licensee can ask for a follow-up on the same licence once in this time. */
export const FOLLOW_UP_ASK_GAP_MS = 7 * 24 * 60 * 60 * 1000;
/** How far from a mission's area a submission may be when the buyer does not say. */
export const MISSION_DEFAULT_KM = 5;
/** A repeating mission comes back every 1 to this many days. */
export const RECUR_MAX_EVERY_DAYS = 30;
/** ...and at most this many times, the first included. */
export const RECUR_MAX_TIMES = 12;
const DAY_MS = 24 * 60 * 60 * 1000;

/** How far back a capture sent late may say it was seen. */
export const OBSERVED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** How many photos one person can keep on captures at a time. */
export const PHOTO_LIMIT = 50;

/**
 * How many captures one person can hold at a time (deleted ones do not count). The store is one data file,
 * so without a ceiling one account inside the write rate limit could add tens of thousands a day.
 */
export const CAPTURES_PER_PERSON = 25_000;

/**
 * A new id: 80 random bits as 20 hex digits. (It was 36 bits, so two of 20,000 captures shared an id
 * about once in 300 stores, and the newer silently replaced the older in its map.) Ids already stored
 * keep their shorter form.
 */
function nid(prefix: string): string {
  return `${prefix}_${randomBytes(10).toString("hex")}`;
}

function iso(ms = Date.now()): string {
  return new Date(ms).toISOString();
}

/**
 * Every decimal digit in any script (Arabic-Indic ٨٩١, Devanagari, full-width ８, and so on) as its ASCII digit,
 * so the number rules and the "five or more digits" checks see it. Unicode lays each script's digits out as one
 * run of 0 to 9 (some runs hold several sets back to back), so a digit's value is its distance from the start of
 * its run, modulo 10.
 */
export function asciiDigits(text: string): string {
  return text.replace(/[^\x00-\x7F]/gu, (c) => {
    if (!/\p{Nd}/u.test(c)) return c;
    let cp = c.codePointAt(0)!;
    let n = 0;
    while (/\p{Nd}/u.test(String.fromCodePoint(cp - 1))) { cp--; n++; }
    return String(n % 10);
  });
}

/**
 * What a password, PIN or entry code is called, in Russian and English, as the start of a word: "пароль",
 * "пароль от wi-fi", "pin-код", "код подъезда", "код от домофона", "домофон", "door code", "wifi password".
 */
const SECRET_NAME =
  "(?<![\\p{L}\\p{N}])(?:(?:пароль|password|passwd|pwd|пин(?:[\\s-]?(?:код|code))?|pin(?:[\\s-]?(?:code|код))?)(?:\\sот\\s(?:wi-?fi|вай-?фая|сети|роутера|почты|аккаунта|двери|сейфа)|\\sfor\\s(?:the\\s)?(?:wi-?fi|network|router))?" +
  "|код(?:\\sот)?\\s(?:домофона|подъезда|двери|калитки|ворот|замка|сейфа|сигнализации)|кодовый\\sзамок|домофон" +
  "|(?:door|gate|entry|entrance|access|alarm|keypad|lockbox)\\s?code" +
  // A card's security code, and a one-time code from a text message, let a buyer pay with the card or take the account.
  "|cvv2?|cvc2?|cvn|csc|код\\sбезопасности|security\\scode" +
  "|(?:смс|sms)[\\s-]?(?:код|code)|код\\sиз\\s(?:смс|sms)|код\\sподтверждения|одноразов(?:ый|ого)\\sкод|otp|one[\\s-]time\\s(?:code|password)|verification\\scode)";
/** The value: one run of up to 64 characters without spaces, commas or semicolons, not ending in a full stop or bracket. */
const SECRET_VALUE = "[^\\s,;]{0,63}[^\\s,;.!?:)\\]»\"'](?=$|[\\s,;.!?:)\\]»\"'])";

/** What a birth date is called: "дата рождения", "д.р.", "др", "день рождения", "родился", "born (on)", "date of birth", "DOB", "birthday". */
const BIRTH_NAME =
  "(?<![\\p{L}\\p{N}])(?:дата\\sрождения|д\\.\\s?р\\.|др|день\\sрождения|родил(?:ся|ась)|рожд(?:ения|ен[аы]?|\\.)|born(?:\\son)?|date\\sof\\sbirth|birth\\s?date|d\\.?o\\.?b\\.?|birthday)";
const RU_MONTH = "(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)";
const EN_MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
/** A day and month, with or without the year: 12.03.1985, 12/03/85, 12.03, 1985-03-12, 12 марта 1985 г., March 12, 1985, 12 Mar 1985. */
const BIRTH_DATE =
  "(?:\\d{1,2}[./-]\\d{1,2}(?:[./-](?:\\d{4}|\\d{2}))?|\\d{4}[./-]\\d{1,2}[./-]\\d{1,2}" +
  `|\\d{1,2}\\s${RU_MONTH}(?:\\s\\d{4}(?:\\s?(?:года|г\\.?))?)?|\\d{1,2}\\s${EN_MONTH}\\.?(?:,?\\s\\d{4})?|${EN_MONTH}\\.?\\s\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s\\d{4})?)(?![\\p{L}\\p{N}]|[./-]\\d)`;

/** A day and month that exist (31.02 does not), whichever order the digits come in (day first, or a year first). */
function realDate(match: string): boolean {
  if (/\p{L}/u.test(match)) return true; // "12 марта 1985", "March 12": the month is a word
  const n = match.match(/\d+/g)!.map(Number);
  const [day, month] = n[0]! > 31 ? [n[2]!, n[1]!] : [n[0]!, n[1]!];
  return day >= 1 && day <= 31 && month >= 1 && month <= 12;
}

/** A capitalised Cyrillic word, maybe double-barrelled (Римский-Корсаков). */
const RU_WORD = "[А-ЯЁ][а-яё]+(?:-[А-ЯЁ][а-яё]+)?";
/** A word that ends like a Russian surname, in any case: Иванов(а/у/ым/ой), Пушкин, Достоевский, Сидоренко, Ковальчук, Черных. */
const RU_SURNAME = "[А-ЯЁ][а-яё]*(?:-[А-ЯЁ][а-яё]+)?(?:(?:ов|ев|ёв|ин|ын)(?:а|у|ым|ой|е|ым)?|(?:ск|цк)(?:ий|ая|ого|ой|ому|им|ую)|енко|ук|юк|их|ых)";
/**
 * A word that makes the name after it part of a place (улица Адама Мицкевича, им. Дмитрия Шостаковича, памятник
 * Петру Ильичу), so the name stays.
 */
const RU_PLACE_WORD =
  "(?:[Уу]лиц[аеыу]|[Уу]л\\.|[Пп]роспект[аеу]?|[Пп]р-т|[Пп]р\\.|[Пп]ереул(?:ок|ка|ке)|[Пп]ер\\.|[Пп]лощад[ьи]|[Пп]л\\.|[Бб]ульвар[аеу]?|[Бб]-р|" +
  "[Нн]абережн(?:ая|ой)|[Нн]аб\\.|[Шш]оссе|[Пп]роезд[аеу]?|[Пп]арк[аеу]?|[Сс]квер[аеу]?|[Ии]мени|[Ии]м\\.|[Пп]амятник[аеу]?|[Мм]узе[йяюе]|" +
  "[Сс]танци[яиюе]|[Мм]етро|[Тт]еатр[аеу]?|[Шш]кол[аеыу]|[Бб]иблиотек[аеиу])";
/** A patronymic in any case: Петрович(а/у/ем/е), Сергеевич, Петровна, Ильинична. Not Царевна or Королевна. */
const RU_PATRONYMIC = "(?!Царевн|Королевн)[А-ЯЁ][а-яё]+(?:(?:ов|ев)ич(?:а|у|ем|е)?|(?:ов|ев|ич)н(?:а|ы|е|у|ой))";

/** With `plates: false`, number plates stay: in a place name, "Gate A12" or "M25 services" is not one. */
export function privacyFilter(raw: string, { plates = true } = {}): { text: string; redactions: string[] } {
  const redactions: string[] = [];
  // Digits in any script (full-width from an East Asian keyboard, Arabic-Indic, ...) become ordinary ones, or no number rule would see them.
  // Phone keyboards also turn a hyphen into a dash, so the phone and ID rules accept those (\u2010-\u2015, \u2212).
  // The same for full-width Latin letters and the @ + - . _ that addresses and numbers use, as in a full-width email address.
  let text = asciiDigits(raw).replace(/[\uFF21-\uFF3A\uFF41-\uFF5A\uFF20\uFF0B\uFF0D\uFF0E\uFF3F]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  // Invisible characters inside a number or address (pasted from a chat, or put there to slip past) would
  // split it so no rule sees it whole. Zero-width space, word joiner, BOM and soft hyphen always go; the
  // zero-width joiner and non-joiner go only next to a Latin letter, digit or punctuation mark, so emoji
  // sequences and Persian or Indic words keep theirs.
  text = text
    .replace(/[\u200B\u2060\uFEFF\u00AD\u180E]/g, "")
    .replace(/[\u200C\u200D]+(?=[\x21-\x7E])|(?<=[\x21-\x7E])[\u200C\u200D]+/g, "")
    // Any space (no-break, thin, figure) becomes a plain one; the result is collapsed to plain spaces anyway.
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  // A product barcode after its name ("штрихкод 4607001771234", "EAN-13: 4 600494 000013", "UPC 036000291452")
  // names a product, not a person, but the digit rules below would take it for a phone. When the digits pass
  // the GS1 check digit they are hidden from the rules (as private-use characters,
  // with any digits in the name, so "EAN-13" is not taken for a plate) and put back at the end.
  // Only after its name: an unnamed 13 digits could be an ОГРН, which a barcode check digit does not rule out.
  // Those private-use characters are taken out of what the person typed first, or they would come back as digits no rule saw.
  text = text.replace(/[\uE000-\uE009]/g, "");
  text = text.replace(
    /(?<![\p{L}\p{N}])(?:штрих[\s\u2010-\u2015\u2212-]?код\p{L}{0,2}|шк|ean(?:[\u2010-\u2015\u2212-]?(?:8|13))?|upc(?:[\u2010-\u2015\u2212-]?a)?|gtin(?:[\u2010-\u2015\u2212-]?(?:8|12|13|14))?|barcode)(?:\s?[:№#\u2010-\u2015\u2212-]\s?|\s)(\d(?:[\s\u2010-\u2015\u2212-]?\d){7,13})(?![\p{L}\p{N}])/giu,
    (m, code: string) => (isGtin(code.replace(/\D/g, "")) ? m.replace(/\d/g, (d) => String.fromCharCode(0xe000 + Number(d))) : m),
  );
  // [pattern, token, label, check]: check, when given, must accept a match before it is replaced.
  const rules: Array<[RegExp, string, string, ((match: string) => boolean)?]> = [
    // A password, PIN or door code after its name ("пароль: qwerty123", "Wi-Fi password 12345678", "код подъезда 1234",
    // "домофон 47К1234", "gate code 4512#") lets a buyer into someone's network, flat or account. The name stays
    // and the value goes. After a colon, dash or = any value counts; after a plain space it must hold a digit,
    // so "пароль простой" or "password reset desk" stays. First, so no other rule takes a piece of the value.
    [new RegExp(`(?<=${SECRET_NAME}(?:\\s?[:=]\\s?|\\s[\\u2010-\\u2015\\u2212-]\\s))${SECRET_VALUE}`, "giu"), "[secret]", "secret"],
    [new RegExp(`(?<=${SECRET_NAME}\\s)(?=[^\\s,;]{0,63}\\d)(?=[^\\s,;]{3})${SECRET_VALUE}`, "giu"), "[secret]", "secret"],
    // A birth date after its name ("дата рождения 12.03.1985", "д.р. 12 марта 1985 г.", "born on March 12, 1985",
    // "DOB: 1985-03-12") or before "г.р." ("12.03.1985 г.р."). With a town or a first name it singles one person out.
    // The name stays and the date goes; a date without one ("приём 12.03.2026") stays.
    [new RegExp(`(?<=${BIRTH_NAME}(?:\\s?[:\\u2010-\\u2015\\u2212-]\\s?|\\s))${BIRTH_DATE}`, "giu"), "[date]", "birth-date", realDate],
    [new RegExp(`(?<![\\p{L}\\p{N}])${BIRTH_DATE}(?=\\s?г\\.\\s?р\\.|\\s?года\\sрождения)`, "giu"), "[date]", "birth-date", realDate],
    // A flat number after its name ("ул. Ленина, д. 5, кв. 12", "квартира 45", "apt 4B", "Flat 3,") turns a street
    // address into one home. The street and house stay, since a shop or a stop has them too; the flat number goes.
    // Not a flat's size (кв. 54 м2, кв.м), a count (в квартире 3 комнаты), a quarter of the year (3 кв. 2025 года)
    // or "flat 20 minute walk": in English the number must end the phrase.
    [/(?<=(?<![\p{L}\p{N}])(?<!\d[\s-]?)(?:кв\.?|квартир\p{L}{0,2})\s?(?:№\s?)?)\d{1,4}(?:[а-яёa-z](?![\p{L}\p{N}]))?(?![\p{L}\p{N}]|[.,]\d|\s?(?:м\.?(?![\p{L}])|м2|м²|кв\.?\s?м|метр\p{L}*|sq|год\p{L}*|г\.?(?![\p{L}])|\s(?:комн|спал|окн|чел|жил|сануз|балкон|шт|раз)))/giu, "[address]", "home-address"],
    [/(?<=(?<![\p{L}\p{N}])(?:apt\.?|apartment|flat)\s?(?:(?:#|№|no\.)\s?)?)\d{1,4}[a-z]?(?=$|[,;)]|\.(?:\s|$))/giu, "[address]", "home-address"],
    // Latin or Cyrillic addresses (ivan@mail.ru, иван@почта.рф).
    // Each address rule starts only where a run of address characters starts: a match inside a run could start at
    // the run's start just as well, and trying every position made one long word cost quadratic time.
    // The top-level name may be in letters or in its punycode form (ivan@xn--80a1acny.xn--p1ai, which is почта.рф).
    [/(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.(?:xn--[a-z0-9-]*[a-z0-9]|\p{L}{2,})/giu, "[email]", "email"],
    // The same with the @ (and maybe the dots) written in brackets, the usual way to dodge a filter:
    // ivan[at]mail.ru, ivan (at) mail (dot) ru, ivan(собака)mail.ru. Only the bracketed word counts, so
    // "meet at mail.ru's office" stays; a plain dot must touch both labels, so a sentence's full stop is not one.
    [/(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+\s?[\[({<]\s?(?:at|собака|sobaka)\s?[\])}>]\s?[\p{L}\p{N}-]+(?:(?:\.|\s?[\[({<]\s?(?:dot|точка|tochka)\s?[\])}>]\s?)[\p{L}\p{N}-]+)*(?:\.|\s?[\[({<]\s?(?:dot|точка|tochka)\s?[\])}>]\s?)(?:xn--[a-z0-9-]*[a-z0-9]|\p{L}{2,})(?![\p{L}\p{N}])/giu, "[email]", "email"],
    // An address with a space around the @ (ivan @ mail.ru, ivan @mail.ru). The local part and the domain are
    // both needed for that, so "meet @ the gate" or "price @ 50" stays. With the space only before the @, the ending must
    // be a common one, so a dotted handle after a word (Инстаграм @ivan.petrov) is left to the handle rule.
    [/(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]*[\p{L}\p{N}](?:\s?@\s[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:xn--[a-z0-9-]*[a-z0-9]|\p{L}{2,})|\s@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:ru|рф|su|com|net|org|info|biz|kz|ua|uz|xn--p1ai))(?![\p{L}\p{N}])/giu, "[email]", "email"],
    // ...or around the last dot (ivan@mail. ru, ivan@gmail .com). Only with a common ending, so "ivan@home. Then"
    // still leaves the next sentence.
    [/(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]*[\p{L}\p{N}]\s?@\s?[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*(?:\s\.\s?|\.\s)(?:ru|рф|su|com|net|org|info|biz|kz|ua|uz|xn--p1ai)(?![\p{L}\p{N}])/giu, "[email]", "email"],
    // A link to someone's profile or chat (t.me/ivan_petrov, https://vk.com/id123456, wa.me/79123456789,
    // discord.com/users/<id>, github.com/ivanpetrov, max.ru/u/ivan, youtube.com/@ivanpetrov).
    // The bare site name ("vk.com is down") stays. Before phones, which would take only the digits.
    [/(?<![\p{L}\p{N}.-])(?:https?:\/\/)?(?:www\.|m\.|mobile\.|[a-z]{2}-[a-z]{2}\.)?(?:t\.me|telegram\.me|vk\.com|vk\.me|vk\.ru|ok\.ru|instagram\.com|facebook\.com|fb\.com|linkedin\.com\/in|twitter\.com|x\.com|tiktok\.com|wa\.me|discord\.gg|discord(?:app)?\.com\/users|github\.com|dzen\.ru|max\.ru\/u|youtube\.com(?=\/@)|threads\.net(?=\/@))\/[@+]?[\p{L}\p{N}_.\/-]{0,99}[\p{L}\p{N}_]\/?(?:\?[\p{L}\p{N}_.=&%+-]*)?/giu, "[handle]", "handle"],
    // The query goes too: facebook.com/profile.php?id=1000123 names the person by its id. So do Telegram
    // and Viber app links (tg://resolve?domain=ivan_petrov, viber://chat?number=...), WhatsApp and Signal
    // ones, and Skype or callto: links, which may leave out the // (skype:ivan.petrov?call).
    [/(?<![\p{L}\p{N}.-])(?:(?:tg|viber|whatsapp|sgnl):\/\/|(?:skype|callto):(?:\/\/)?)[\p{L}\p{N}_.\/?=&%+-]*[\p{L}\p{N}_]/giu, "[handle]", "handle"],
    // A handle that names a person on Telegram, VK, Instagram and the like (@ivan_petrov): 4 to 32
    // letters, digits or _, starting with a letter. Not after a letter or digit, so an email is not split.
    // A dot between them counts too (Instagram's @ivan.petrov); a full stop at the end of a sentence does not.
    [/(?<![\p{L}\p{N}_.@])@[A-Za-z](?:[A-Za-z0-9_]|\.(?=[A-Za-z0-9_])){3,31}(?![A-Za-z0-9_])/gu, "[handle]", "handle"],
    // A bare handle named by its site or as a login ("telegram: ivan_petrov", "тг - ivan.petrov", "skype ivan88",
    // "логин: ivan_petrov88"). The site name
    // stays and the handle goes: 5 to 32 Latin letters, digits, _ or dots, starting with a letter and holding a digit,
    // _ or dot, so "telegram channel" or "telegram: down" stays. (A handle of plain letters is too like a word to tell.)
    [/(?<=(?<![\p{L}\p{N}])(?:telegram|tg|телеграмм?|телега|тг|vk|вк|vkontakte|вконтакте|instagram|insta|инстаграмм?|инста|whatsapp|ватсап|вотсап|viber|вайбер|discord|дискорд|skype|скайп|логин|login|username|user\s?name|юзернейм|никнейм|nickname|ник)(?:\s?[:\u2010-\u2015\u2212-]\s?|\s))[A-Za-z](?=[A-Za-z0-9_.]*[0-9_.][A-Za-z0-9_])(?:[A-Za-z0-9_]|\.(?=[A-Za-z0-9_])){4,31}(?![\p{L}\p{N}_])/giu, "[handle]", "handle"],
    // A Russian full name: a first name and patronymic (Иван Петрович, Анне Сергеевне), with the surname before it
    // when that word ends like one (Иванов, Петровой, Сидоренко) and any capitalised word after it; or a surname with
    // initials (Иванов И.И., И. И. Иванов). A patronymic alone, a word before it ending like a verb (Спросить
    // Петровича), a place (Барановичи) or a name that is part of one (улица Адама Мицкевича) stays.
    [new RegExp(`(?<![\\p{L}\\p{N}])(?<!${RU_PLACE_WORD}\\s?)(?:${RU_SURNAME}\\s)?${RU_WORD}(?<!ть|ти|сь|ся)\\s${RU_PATRONYMIC}(?:\\s${RU_WORD})?(?![\\p{L}\\p{N}])`, "gu"), "[name]", "name"],
    [new RegExp(`(?<![\\p{L}\\p{N}])(?:${RU_SURNAME}\\s?[А-ЯЁ]\\.\\s?[А-ЯЁ]\\.|[А-ЯЁ]\\.\\s?[А-ЯЁ]\\.\\s?${RU_WORD})(?![\\p{L}\\p{N}])`, "gu"), "[name]", "name"],
    // A crypto wallet address names whoever holds it, and every payment to or from it is public. Before the
    // card and digit rules, which would cut an Ethereum address into a [card] and a readable rest. Each form
    // must pass its own checksum (Ethereum has none that every wallet writes, but "0x" and 40 hex digits is
    // nothing else), so a long word or code is not taken for one.
    [/(?<![\p{L}\p{N}])0x[0-9a-f]{40}(?![\p{L}\p{N}])/giu, "[id]", "crypto-wallet"],
    [/(?<![\p{L}\p{N}])(?:bc|tb|ltc)1[02-9ac-hj-np-z]{6,87}(?![\p{L}\p{N}])/giu, "[id]", "crypto-wallet", bech32],
    [/(?<![\p{L}\p{N}])[1-9A-HJ-NP-Za-km-z]{26,35}(?![\p{L}\p{N}])/gu, "[id]", "crypto-wallet", base58Check],
    [/(?<![\p{L}\p{N}_+\/-])[A-Za-z0-9_+\/-]{48}(?![\p{L}\p{N}_+\/=-])/gu, "[id]", "crypto-wallet", tonAddress],
    // Map coordinates point at one spot, while a packet's own area is only ever a 0.01° (about 1 km) square:
    // "55.7558, 37.6173", "55,7558 37,6173", "N 55.7558 E 37.6173", "55.7558° с.ш. 37.6173° в.д." or the pair in
    // a map link (maps.google.com/?q=55.7558,37.6173, geo:55.7558,37.6173). See coordinatePair() for what counts.
    // Degrees, minutes and seconds (55°45'21"N 37°37'04"E) go too when seconds or decimal minutes pin the spot,
    // so an angle (30°15') stays. Before the digit rules, which would take pieces of them.
    [new RegExp(`(?<![\\p{L}\\p{N}.,])(?<!(?:^|[^\\p{L}])(?:[Vv]ersion|[Vv]er\\.?|[Bb]uild|[Вв]ерсия|[Сс]борка)\\s?)(?:[NS]\\s?)?${COORD}${HEMI_LAT}(?:\\s?[,;]\\s?|\\s+)(?:[EW]\\s?)?${COORD}${HEMI_LON}(?![\\p{N}]|\\.\\d)`, "gu"), "[location]", "location", coordinatePair],
    // In a map link (geo:55.755,37.617, ?q=, ?ll=, /@55.755,37.617,17z) the pair is a place even with three decimals.
    [/(?<=(?<![\p{L}])geo:|[?&](?:q|ll|sll|query|center|pt|daddr|saddr|destination)=|\/@)[-\u2212]?\d{1,3}\.\d{3,},\s?[-\u2212]?\d{1,3}\.\d{3,}(?![\p{N}]|\.\d)/gu, "[location]", "location", (m) => coordinatePair(`${m}°`)],
    [/(?<![\p{L}\p{N}])(?:[NSEW]\s?)?\d{1,3}\s?°\s?\d{1,2}(?:[.,]\d+)?\s?['′’](?:\s?\d{1,2}(?:[.,]\d+)?\s?(?:["″”]|['′’]{2}))?(?:\s?(?:[NSEWСЮВЗ](?![\p{L}])|[сю]\.?\s?ш\.?|[вз]\.?\s?д\.?))?/gu, "[location]", "location", (m) => /[.,]\d+\s?['′’]|['′’]\s?\d/.test(m)],
    // A Russian cadastral number (77:01:0001001:1234) names one plot, house or flat in the public property register.
    [/(?<![\p{L}\p{N}:])\d{2}:\d{2}:\d{6,7}:\d{1,7}(?![\p{L}\p{N}]|:\d)/gu, "[id]", "property-id"],
    // An international postal tracking number (RA123456789RU, LP123456785CN) leads to the parcel's addressee.
    // Two letters, eight digits, the UPU check digit, a country code; the check digit must be right.
    [/(?<![\p{L}\p{N}])[A-Z]{2}\s?\d{3}\s?\d{3}\s?\d{3}\s?[A-Z]{2}(?![\p{L}\p{N}])/giu, "[id]", "parcel-id", upuTracking],
    // A network address points at one home connection or one device: a MAC address (00:1A:2B:3C:4D:5E,
    // 00-1a-2b-3c-4d-5e), an IPv6 address (2001:db8::8a2e:370:7334) or an IPv4 one (192.168.1.15). Not after a
    // letter, digit or dot, or after "version" or "build", so a version (v1.2.3.4, Version 1.123.45.67) stays; an IPv4 part must be 0 to 255, so a date (10.12.2026)
    // or a dotted phone is not one; an IPv6 one must pass ipv6(), so a time (12:30:45) is not one.
    [/(?<![\p{L}\p{N}:.-])[0-9A-F]{2}([:-])(?:[0-9A-F]{2}\1){4}[0-9A-F]{2}(?![\p{L}\p{N}:-])/giu, "[id]", "network-address"],
    [/(?<![\p{L}\p{N}:.])(?:[0-9A-F:]{0,37}::|[0-9A-F:]{1,38}[0-9A-F])(?![\p{L}\p{N}]|:[0-9A-F])/giu, "[id]", "network-address", ipv6],
    [/(?<![\p{L}\p{N}.])(?<!(?:^|[^\p{L}])(?:version|ver\.?|build|версия|сборка)\s?)(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\p{L}\p{N}]|\.\d)/giu, "[id]", "network-address"],
    // Bank account numbers in IBAN form, with their mod-97 check. Before phones and plates, which would take pieces of it.
    // Upper or lower case (de89 3704 …): the check works on the upper-case form. Every IBAN holds at least ten
    // digits, so a run of ordinary words that happens to pass mod 97 is not taken for one.
    [/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,3})?\b/gi, "[account]", "bank-account", (m) => iban(m) && digitCount(m, 10, 34)],
    // A vehicle identification number names a car and so its owner: 17 characters without I, O or Q, the last
    // four digits (XTA210990Y2766389, 1HGCM82633A004352). At least one letter, so a plain digit run is left to the rules below.
    [/(?<![\p{L}\p{N}])[A-HJ-NPR-Z0-9]{13}\d{4}(?![\p{L}\p{N}])/giu, "[id]", "vehicle-id", (m) => /[A-Z]/i.test(m)],
    // A document number after its name (ИНН 7707083893, ОГРН 1027700132195, СНИЛС 11223344595, полис ОМС 7700 0000
    // 1234 5678, паспорт серия 4510 номер 123456, passport no. 4510123456): the name stays and the number goes as a
    // document number, spaced or not, rather than as the phone the digit rules below would call it or, where no rule
    // knows its layout, not at all. Nine digits at least, so "полис на 2 года" stays. A 12-digit personal INN also
    // goes by its two check digits without the name; no phone or card has 12 bare digits, so it is nothing else.
    [/(?<=(?<![\p{L}\p{N}])(?:ИНН|INN|ОГРНИП|ОГРН|OGRNIP|OGRN|СНИЛС|SNILS|ОМС|ДМС|OMS|полис\p{L}{0,2}|policy|(?:загран)?паспорт\p{L}{0,2}|загран|passport)(?:\s?(?:[:№#\u2010-\u2015\u2212-]|ОМС|ДМС|серия|series|номер|no\.?|number))*\s?)\d(?:(?:\s?(?:№|номер|no\.?|number)\s?|[\s\u2010-\u2015\u2212-])?\d){8,19}(?!\d)/giu, "[id]", "national-id"],
    [/(?<![\d+])\d{12}(?!\d)/g, "[id]", "national-id", inn12],
    // After its name ("карта 4276 3800 1234 5678", "номер карты: 2200…", "card 5469 3800 …", "Visa 4111…") a 16- to
    // 19-digit number goes as a card even when the Luhn check fails: a number with one digit mistyped still gives
    // the rest away. 13 to 15 digits are left to the Luhn rule below, as they could be anything.
    [/(?<=(?<![\p{L}\p{N}])(?:карт\p{L}{0,3}|card|visa|mastercard|maestro|мир|mir|unionpay)(?:\s?[:№#\u2010-\u2015\u2212-]\s?|\s))\d(?:[ \u2010-\u2015\u2212-]?\d){15,18}(?!\d)/giu, "[card]", "card"],
    // Payment cards: 13 to 19 digits, spaced or not, that pass the Luhn check. Before phones, which
    // would otherwise take a piece of the number.
    // Spaces or any dash between digits; dots or slashes only in the 4-4-4-4 card layout, so a row of prices is not one.
    [/(?<!\d)\d(?:[ \u2010-\u2015\u2212-]?\d){12,18}(?!\d)|(?<![\d.\/])\d{4}(?:([.\/])\d{4})(?:\1\d{4}){2}(?![\d.\/])/g, "[card]", "card", luhn],
    // A long unbroken run of digits that is no card names an account, a policy or a document, and the phone
    // rules below would take only its last digits and leave the rest. Twenty digits is the layout of a Russian
    // bank account (40817810099910004312); any other run of 14 or more (a 16-digit OMS policy) goes whole too.
    [/(?<!\d)\d{20}(?!\d)/g, "[account]", "bank-account"],
    [/(?<!\d)\d{14,}(?!\d)/g, "[id]", "national-id"],
    // Russian numbers: +7 or 8, then 10 digits grouped 3-3-2-2 or 3-3-4, with spaces, hyphens or brackets.
    [/(?:\+7|(?<!\d)8)[\s\u2010-\u2015\u2212-]*\(?\d{3}\)?[\s\u2010-\u2015\u2212-]*\d{3}[\s\u2010-\u2015\u2212-]*\d{2}[\s\u2010-\u2015\u2212-]*\d{2}(?!\d)/g, "[phone]", "phone"],
    // The same written with dots (8.912.345.67.89, +7.912.345.67.89, 912.345.67.89, 495.123.45.67). Every group
    // needs its dot, and a mobile or landline without the prefix must start with 9, 3, 4 or 8, so no such
    // number can be an IP address (the first part would be over 255) or a decimal.
    [/(?<![\d.])(?:(?:\+7|8)\.?)?[3489]\d{2}\.\d{3}\.\d{2}\.\d{2}(?![\d.])|(?<![\d.])(?:\+7|8)\.?\(\d{3}\)\.?\d{3}\.\d{2}\.\d{2}(?![\d.])/g, "[phone]", "phone"],
    // A Russian number broken up any other way: digit by digit (8 9 1 2 3 4 5 6 7 8 9), in odd groups
    // (89 12 34 56 78 9), or with underscores or slashes (8_912_345_67_89). +7, 7 or 8, then exactly ten
    // digits starting with 3, 4, 8 or 9 (the Russian mobile and landline codes), with up to three separators
    // between digits and no further digit after, so a longer row of numbers is not cut into one.
    [/(?<![\d+])(?:\+\s?7|7|8)(?:[\s._\/()\u2010-\u2015\u2212-]{0,3})[3489](?:[\s._\/()\u2010-\u2015\u2212-]{0,3}\d){9}(?![\s._\/()\u2010-\u2015\u2212-]{0,3}\d)/g, "[phone]", "phone"],
    [/(?:\+?\d{1,3}[\s.\u2010-\u2015\u2212-]?)?(?:\(?\d{3}\)?[\s.\u2010-\u2015\u2212-]*)\d{3}[\s.\u2010-\u2015\u2212-]*\d{4}\b/g, "[phone]", "phone"],
    // A Russian mobile without the 8 or +7, grouped 3-3-2-2 and starting with 9 (912-345-67-89).
    [/(?<![\d\u2010-\u2015\u2212-])(?:\(9\d{2}\)\s?|9\d{2}[\s\u2010-\u2015\u2212-])\d{3}[\s\u2010-\u2015\u2212-]\d{2}[\s\u2010-\u2015\u2212-]\d{2}(?![\d\u2010-\u2015\u2212-])/g, "[phone]", "phone"],
    // A Russian landline without the 8 or +7: (495) 123-45-67 or 495 123-45-67. Without brackets the last
    // two groups need their dashes, so a row of prices is not taken for one.
    [/(?<![\d\u2010-\u2015\u2212-])(?:\([348]\d{2}\)\s?\d{3}[\s\u2010-\u2015\u2212-]\d{2}[\s\u2010-\u2015\u2212-]\d{2}|[348]\d{2}[\s\u2010-\u2015\u2212-]\d{3}[\u2010-\u2015\u2212-]\d{2}[\u2010-\u2015\u2212-]\d{2})(?![\d\u2010-\u2015\u2212-])/g, "[phone]", "phone"],
    // Any other number written in international form (+44 20 7946 0958, +375 29 123-45-67): a plus,
    // then 8 to 15 digits in groups.
    [/(?<![\w+])\+\d{1,3}(?:[\s.\u2010-\u2015\u2212-]?\(?\d{1,5}\)?){2,6}(?!\d)/g, "[phone]", "phone", (m) => digitCount(m, 8, 15)],
    // A number in national form with its leading 0 (UK 020 7946 0958, 07700 900123, 0161 496 0000; German
    // 030 12345678): 0, then 10 or 11 digits in all, in up to four groups. A decimal (0.5), a time or a
    // number glued to another stays.
    [/(?<![\d+.,:\/\u2010-\u2015\u2212-])0[1-9]\d{1,4}(?:[ \u2010-\u2015\u2212-]?\d{2,4}){1,3}(?![\d]|[.,:\/]\d)/g, "[phone]", "phone", (m) => digitCount(m, 10, 11)],
    [/\b\d{3}[\u2010-\u2015\u2212-]\d{2}[\u2010-\u2015\u2212-]\d{4}\b/g, "[id]", "national-id"],
    // A US social security number after its name, spaced or dotted (SSN 123 45 6789); the name stays.
    [/(?<=(?<![\p{L}\p{N}])(?:ssn|social security(?:\s(?:number|no\.?))?)\s?[:#\u2116]?\s?)\d{3}[ .]?\d{2}[ .]?\d{4}(?!\d)/giu, "[id]", "national-id"],
    // A UK National Insurance number (QQ 12 34 56 C, AB123456D): two capital letters (any, so the QQ of the
    // official example counts too), six digits, a letter A to D. Before the plate rule, which took only its first half.
    [/(?<![\p{L}\d])[A-Z]{2} ?\d{2} ?\d{2} ?\d{2} ?[A-D](?![\p{L}\d])/gu, "[id]", "national-id"],
    // Russian SNILS (112-233-445 95) and passport series and number (4510 123456, 45 10 123456).
    [/(?<![\d\u2010-\u2015\u2212-])\d{3}[\u2010-\u2015\u2212-]\d{3}[\u2010-\u2015\u2212-]\d{3}[\s\u2010-\u2015\u2212-]\d{2}(?![\d\u2010-\u2015\u2212-])/g, "[id]", "national-id"],
    [/(?<![\d-])\d{2}\s?\d{2}\s(?:№\s?)?\d{6}(?![\d-])/g, "[id]", "national-id"],
    // A Russian driving licence or vehicle registration certificate of the older layout: two digits, two
    // capital letters of the 12 the plates use, six digits (77 АВ 123456, 77АВ123456).
    [/(?<![\p{L}\d-])\d{2}\s?[АВЕКМНОРСТУХABEKMHOPCTYX]{2}\s?(?:№\s?)?\d{6}(?![\p{L}\d-])/gu, "[id]", "national-id"],
    // A full UK postcode (SW1A 1AA, M1 1AE, EC1A 1BB) names about fifteen homes; the plate rule below took only
    // its first half and left "[plate] 1AA". Capitals with the one space, and only the letters the Royal Mail
    // uses in each place, so a model number or a grid square (A1 2) is not one. Runs with plates off too.
    [/(?<![\p{L}\d])[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]? \d[ABD-HJLNP-UW-Z]{2}(?![\p{L}\d])/gu, "[address]", "postcode"],
    // Russian plates: letter, 3 digits, 2 letters, 2 or 3 digit region (A123BC 77). Only the 12 letters
    // that look alike in both alphabets are used on plates; either alphabet is accepted.
    [/(?<![\p{L}\d])[АВЕКМНОРСТУХABEKMHOPCTYX]\s?\d{3}\s?[АВЕКМНОРСТУХABEKMHOPCTYX]{2}(?:\s?\d{2,3})?(?![\p{L}\d])/giu, "[plate]", "plate-like"],
    // Not the name of a card's security code (CVV2, CVC2), whose value the secret rule has already taken.
    [/\b(?!(?:CVV|CVC)2\b)[A-Z]{1,3}[\s-]?\d{1,4}[\s-]?[A-Z]{0,3}\b/g, "[plate]", "plate-like"],
  ];
  for (const [pattern, token, label, check] of rules) {
    if (!plates && label === "plate-like") continue;
    let hit = false;
    text = text.replace(pattern, (match) => {
      if (check && !check(match)) return match;
      hit = true;
      return token;
    });
    if (hit && !redactions.includes(label)) redactions.push(label);
  }
  text = text.replace(/[\uE000-\uE009]/g, (c) => String(c.charCodeAt(0) - 0xe000));
  return { text: text.replace(/\s+/g, " ").trim(), redactions };
}

/** A product barcode: EAN-8, UPC-A (12), EAN-13 or GTIN-14, with the GS1 check digit (weights 3,1 from the right). */
export function isGtin(digits: string): boolean {
  if (!/^\d+$/.test(digits) || ![8, 12, 13, 14].includes(digits.length)) return false;
  let sum = 0;
  for (let i = digits.length - 2, w = 3; i >= 0; i--, w = 4 - w) sum += Number(digits[i]) * w;
  return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1]);
}

/**
 * Whether the match is an IPv6 address: eight groups of 1 to 4 hex digits, or fewer with one "::" standing for
 * the rest. A shortened one needs two groups and one of 3 or 4 digits (fe80::1, 2001:db8::), so a time (10::30)
 * or a word pair is not taken for one.
 */
function ipv6(match: string): boolean {
  const halves = match.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((h) => (h ? h.split(":") : []));
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return false;
  if (halves.length === 1) return groups.length === 8;
  return groups.length >= 2 && groups.length <= 7 && groups.some((g) => g.length >= 3);
}

/** Whether the match holds from `min` to `max` digits. */
function digitCount(match: string, min: number, max: number): boolean {
  const n = match.replace(/\D/g, "").length;
  return n >= min && n <= max;
}

/** The IBAN check: country and check digits moved to the end, letters as 10-35, the number mod 97 is 1. */
function iban(match: string): boolean {
  const compact = match.replace(/\s/g, "").toUpperCase();
  if (compact.length < 15 || compact.length > 34) return false;
  const moved = compact.slice(4) + compact.slice(0, 4);
  let rest = 0;
  for (const ch of moved) {
    const v = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rest = (rest * 10 + Number(d)) % 97;
  }
  return rest === 1;
}

/** One decimal coordinate: an optional minus, up to three whole digits, a dot or comma, three or more decimals. */
const COORD = "[-\\u2212]?\\d{1,3}[.,]\\d{3,}";
/** An optional degree sign and hemisphere after a latitude (N, S, с.ш., ю.ш.) or a longitude (E, W, в.д., з.д.). */
const HEMI_LAT = "(?:\\s?°)?(?:\\s?(?:[NS](?![\\p{L}])|[сю]\\.?\\s?ш(?:\\.|(?![\\p{L}]))))?";
const HEMI_LON = "(?:\\s?°)?(?:\\s?(?:[EW](?![\\p{L}])|[вз]\\.?\\s?д(?:\\.|(?![\\p{L}]))))?";

/**
 * Two decimal numbers that make a point on a map: one within ±90 and the other within ±180 (Yandex writes the
 * longitude first), each with three or more decimals (about 100 m or finer). Two numbers with exactly three
 * decimals each could be thousands ("12.500, 13.750 руб"), so those count only with a degree sign or hemisphere.
 */
function coordinatePair(match: string): boolean {
  const numbers = match.match(/[-−]?\d{1,3}[.,]\d+/g) ?? [];
  if (numbers.length !== 2) return false;
  const [a, b] = numbers.map((n) => Number(n.replace(",", ".").replace("−", "-")));
  const fits = (Math.abs(a!) <= 90 && Math.abs(b!) <= 180) || (Math.abs(a!) <= 180 && Math.abs(b!) <= 90);
  // Both under 1 is open sea off West Africa, and far likelier a pair of measurements (0.0123 0.0456).
  if (!fits || (Math.abs(a!) < 1 && Math.abs(b!) < 1)) return false;
  const decimals = numbers.map((n) => n.split(/[.,]/)[1]!.length);
  return decimals.some((d) => d > 3) || /[°NSEWшд]/.test(match);
}

/** The UPU S10 check digit of a tracking number: weights 8 6 4 2 3 5 9 7 over the first eight digits, 11 minus the sum mod 11 (10 is 0, 11 is 5). */
function upuTracking(match: string): boolean {
  const d = match.replace(/\D/g, "");
  const sum = [8, 6, 4, 2, 3, 5, 9, 7].reduce((total, w, i) => total + w * Number(d[i]), 0);
  const check = 11 - (sum % 11);
  return (check === 10 ? 0 : check === 11 ? 5 : check) === Number(d[8]);
}

/** A 12-digit Russian personal INN: two check digits, each a weighted sum mod 11 mod 10 (one run in 121 passes by chance). */
function inn12(match: string): boolean {
  const d = [...match].map(Number);
  const check = (weights: number[]) => (weights.reduce((sum, w, i) => sum + w * d[i], 0) % 11) % 10;
  return check([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[10] && check([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[11];
}

/** The Luhn checksum that payment card numbers carry; random digit runs fail it nine times in ten. */
function luhn(match: string): boolean {
  const digits = match.replace(/\D/g, "");
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/**
 * A Base58Check wallet address (Bitcoin 1… and 3…, Litecoin, Dogecoin, TRON T…): 25 bytes once decoded, the
 * last four the start of a double SHA-256 of the rest. A word or code that merely looks like one fails the
 * checksum all but once in four billion tries.
 */
function base58Check(match: string): boolean {
  let n = 0n;
  for (const ch of match) n = n * 58n + BigInt(BASE58.indexOf(ch));
  const hex = n.toString(16).padStart(50, "0");
  const lead = match.length - match.replace(/^1+/, "").length;
  if (hex.length !== 50 || lead !== (hex.match(/^(?:00)*/)![0].length / 2)) return false;
  const bytes = Buffer.from(hex, "hex");
  const sum = createHash("sha256").update(createHash("sha256").update(bytes.subarray(0, 21)).digest()).digest();
  return sum.subarray(0, 4).equals(bytes.subarray(21));
}

/** A Bech32 or Bech32m address (bc1…, ltc1…): one case throughout and a valid checksum. */
function bech32(match: string): boolean {
  if (match !== match.toLowerCase() && match !== match.toUpperCase()) return false;
  const s = match.toLowerCase();
  const sep = s.lastIndexOf("1");
  const values = [...s.slice(0, sep)].map((c) => c.charCodeAt(0) >> 5).concat(0, [...s.slice(0, sep)].map((c) => c.charCodeAt(0) & 31));
  for (const c of s.slice(sep + 1)) values.push("qpzry9x8gf2tvdw0s3jn54khce6mua7l".indexOf(c));
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i]!;
  }
  return chk === 1 || chk === 0x2bc830a3;
}

/** A TON wallet address in its 48-character form (EQ…, UQ…): 36 bytes, a known flag byte, a CRC-16 at the end. */
function tonAddress(match: string): boolean {
  const bytes = Buffer.from(match.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (bytes.length !== 36 || ![0x11, 0x51, 0x91, 0xd1].includes(bytes[0]!)) return false;
  let crc = 0;
  for (const b of bytes.subarray(0, 34)) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc === bytes.readUInt16BE(34);
}

/** Upper bounds that keep one request from bloating the store. */
export const LIMITS = { id: 200, label: 120, title: 120, brief: 2000, credits: 1_000_000 } as const;

function bounded(value: string, max: number, what: string): string {
  const text = value.trim();
  if (text.length > max) throw new HrvstError(`${what} is too long (at most ${max} characters)`);
  return text;
}

/**
 * Text, or a number written out; missing or null is "". Anything else is refused: String() would keep an object as
 * "[object Object]", and one carrying its own "toString" key would throw instead of being a 400.
 */
export function textFrom(value: unknown, what: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw new HrvstError(`${what} must be text`);
}

function creditsIn(value: number, what: string): number {
  if (!Number.isFinite(value) || value < 1) throw new HrvstError(`${what} must be at least 1 credit`);
  if (value > LIMITS.credits) throw new HrvstError(`${what} cannot exceed ${LIMITS.credits} credits`);
  return Math.round(value);
}

/** A person (actor) may only act on what they own. Services pass no actor. */
function mustBe(actor: string | undefined, owner: string | undefined, what: string) {
  if (actor !== undefined && actor !== owner) throw new HrvstError(`only the ${what} can do that`, 403);
}

/** Refuse work on a mission whose deadline has passed (the sweep will cancel and refund it). */
function lapsed(mission: Mission) {
  if (mission.deadline && new Date(mission.deadline).getTime() < Date.now()) {
    throw new HrvstError("the mission's deadline has passed", 409);
  }
}

const TAG = /^[\p{Ll}\p{N}][\p{Ll}\p{N}-]{0,23}$/u;

/**
 * Check the optional structure on a capture. Tags are short lower-case labels; one with five or more
 * digits in a row is refused, since that is how a phone or ID number would slip past the note filter.
 */
/** The area grid: 0.01 degrees, about 1.1 km north to south. */
export const AREA_GRID = 0.01;

/**
 * A number given as a number or as a numeric string. Anything else (null, true, "", [], an object) is NaN,
 * where Number() would have turned null, "" and [] into 0 and true into 1.
 */
export function numberFrom(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim()) return Number(v);
  return NaN;
}

/** Snap a point to the area grid. Anything finer than the grid never reaches the store. */
export function coarseArea(lat: unknown, lon: unknown): Area {
  const la = numberFrom(lat);
  const lo = numberFrom(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) {
    throw new HrvstError("area needs a latitude from -90 to 90 and a longitude from -180 to 180");
  }
  const snap = (v: number) => Math.round(Math.round(v / AREA_GRID) * AREA_GRID * 100) / 100;
  return { lat: snap(la), lon: snap(lo) };
}

/** Great-circle distance in kilometres between two areas. */
export function distanceKm(a: Area, b: Area): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const QUESTION_KINDS: QuestionKind[] = ["yesno", "number", "choice", "text"];

/** Check a buyer's questions: at most 10, each up to 200 characters; a choice has 2 to 8 options. */
export function questionsFrom(input: unknown): Question[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new HrvstError("questions must be a list");
  if (input.length > 10) throw new HrvstError("at most 10 questions");
  return input.map((raw, i) => {
    const q = (raw ?? {}) as Record<string, unknown>;
    const text = bounded(textFrom(q.text, "question"), LIMITS.title + 80, "question").trim();
    if (!text) throw new HrvstError(`question ${i + 1} has no text`);
    const kind = (textFrom(q.kind, "kind") || "text") as QuestionKind;
    if (!QUESTION_KINDS.includes(kind)) throw new HrvstError(`question ${i + 1}: kind must be yesno, number, choice or text`);
    const question: Question = { id: `q${i + 1}`, text, kind, required: q.required !== false };
    if (kind === "choice") {
      const options = Array.isArray(q.options) ? [...new Set(q.options.map((o) => textFrom(o, "option").trim()).filter(Boolean))] : [];
      if (options.length < 2 || options.length > 8) throw new HrvstError(`question ${i + 1}: a choice needs 2 to 8 options`);
      for (const o of options) bounded(o, 60, "option");
      question.options = options;
    }
    return question;
  });
}

/**
 * Check a contributor's answers against the questions. Every required question needs an answer, nothing
 * else may be answered, and a text answer goes through the same privacy filter as a capture's note.
 */
export function answersFor(questions: Question[], input: unknown): Record<string, Answer> {
  const given = (input ?? {}) as Record<string, unknown>;
  if (typeof given !== "object" || Array.isArray(given)) throw new HrvstError("answers must be an object keyed by question id");
  const out: Record<string, Answer> = {};
  for (const key of Object.keys(given)) {
    if (!questions.some((q) => q.id === key)) throw new HrvstError(`there is no question ${key}`);
  }
  for (const q of questions) {
    const value = given[q.id];
    if (value === undefined || value === null || value === "") {
      if (q.required) throw new HrvstError(`please answer: ${q.text}`);
      continue;
    }
    if (q.kind === "yesno") {
      if (typeof value !== "boolean") throw new HrvstError(`${q.id}: answer yes or no`);
      out[q.id] = value;
    } else if (q.kind === "number") {
      const n = numberFrom(value);
      if (!Number.isFinite(n) || Math.abs(n) > 1_000_000_000) throw new HrvstError(`${q.id}: answer with a number`);
      out[q.id] = n;
    } else if (q.kind === "choice") {
      const picked = textFrom(value, q.id);
      if (!q.options!.includes(picked)) throw new HrvstError(`${q.id}: pick one of the options`);
      out[q.id] = picked;
    } else {
      const text = bounded(textFrom(value, q.id), 300, "answer");
      out[q.id] = privacyFilter(text).text;
    }
  }
  return out;
}

export function details(input: Details): Details {
  const out: Details = {};
  if (input.category !== undefined) {
    if (!CATEGORIES.includes(input.category)) throw new HrvstError(`category must be one of ${CATEGORIES.join(", ")}`);
    out.category = input.category;
  }
  if (input.severity !== undefined) {
    if (!Number.isInteger(input.severity) || input.severity < 1 || input.severity > 5) throw new HrvstError("severity must be a whole number from 1 to 5");
    out.severity = input.severity;
  }
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > 5) throw new HrvstError("at most 5 tags");
    const tags = [...new Set(input.tags.map((t) => textFrom(t, "a tag").trim().toLowerCase()).filter(Boolean))];
    for (const tag of tags) {
      if (!TAG.test(tag)) throw new HrvstError("a tag is up to 24 letters, digits or hyphens");
      if (/\d{5,}/.test(asciiDigits(tag))) throw new HrvstError("a tag cannot hold a long number");
    }
    if (tags.length) out.tags = tags;
  }
  if (input.facts !== undefined) {
    const facts = checklistFacts(out.category ?? "other", input.facts);
    if (Object.keys(facts).length) out.facts = facts;
  }
  return out;
}

/**
 * Check checklist answers against the category's fields: known keys only, each value of the field's
 * kind and within its bounds. Text is trimmed and goes through the privacy filter like a note.
 */
export function checklistFacts(category: Category, input: unknown): Record<string, FactValue> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new HrvstError("facts must be an object of field: value");
  const entries = Object.entries(input as Record<string, unknown>).filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (!entries.length) return {};
  const fields = CHECKLISTS[category];
  if (!fields) throw new HrvstError(`category ${category} has no checklist; pick a category to add facts`);
  const out: Record<string, FactValue> = {};
  for (const [key, value] of entries) {
    const field = fields.find((f) => f.key === key);
    if (!field) throw new HrvstError(`${key} is not on the ${category} checklist (${fields.map((f) => f.key).join(", ")})`);
    if (field.kind === "yesno") {
      if (typeof value !== "boolean") throw new HrvstError(`${key} must be true or false`);
      out[key] = value;
    } else if (field.kind === "number") {
      const n = typeof value === "number" ? value : NaN;
      if (!Number.isFinite(n) || n < (field.min ?? 0) || n > (field.max ?? 1e9)) throw new HrvstError(`${key} must be a number from ${field.min ?? 0} to ${field.max ?? 1e9}`);
      if (field.whole && !Number.isInteger(n)) throw new HrvstError(`${key} must be a whole number`);
      out[key] = Math.round(n * 100) / 100;
    } else if (field.kind === "choice") {
      if (typeof value !== "string" || !field.options!.includes(value)) throw new HrvstError(`${key} must be one of ${field.options!.join(", ")}`);
      out[key] = value;
    } else if (field.kind === "gtin") {
      const digits = typeof value === "string" || typeof value === "number" ? String(value).replace(/[\s-]/g, "") : "";
      if (!isGtin(digits)) throw new HrvstError(`${key} must be a product barcode of 8, 12, 13 or 14 digits with a valid check digit`);
      out[key] = digits;
    } else {
      if (typeof value !== "string") throw new HrvstError(`${key} must be text`);
      const text = value.trim();
      if (text.length > (field.maxLength ?? 60)) throw new HrvstError(`${key} is longer than ${field.maxLength ?? 60} characters`);
      if (text) out[key] = privacyFilter(text).text;
    }
  }
  return out;
}

/** Longer, public and structured observations are worth more to a buyer. Capped at 0.99. */
function qualityOf(text: string, placeClass: PlaceClass, extra: Details = {}): number {
  const words = text.split(/\s+/).filter(Boolean).length;
  let score = Math.min(0.95, 0.35 + words * 0.04);
  if (placeClass === "street" || placeClass === "retail" || placeClass === "field") score += 0.05;
  if (extra.category && extra.category !== "other") score += 0.03;
  if (extra.severity) score += 0.01;
  // A filled checklist is easier to compare and count: up to 0.03 more.
  score += Math.min(3, Object.keys(extra.facts ?? {}).length) * 0.01;
  score = Math.min(0.99, score);
  return Math.round(score * 100) / 100;
}

/** A poster's own id for a mission request (POST /v1/missions `clientRef`), like a capture's clientRef. */
export const MISSION_REF = /^[A-Za-z0-9_-]{8,64}$/;

/** A payment reference on a top-up (POST /v1/credits `ref`). */
const TOP_UP_REF = /^[A-Za-z0-9._:-]{1,120}$/;

export class HrvstBackend {
  captures = new Map<string, Capture>();
  packets = new Map<string, Packet>();
  missions = new Map<string, Mission>();
  recurrences = new Map<string, Recurrence>();
  grants: Grant[] = [];
  ledger: CreditEntry[] = [];
  signals: ArchitectSignal[] = [];
  activity: Activity[] = [];
  /** Built-in usage collection for Infinitum user files; see usage.ts. */
  usage = new UsageLedger();
  /** Group report sales, so one buyer cannot compare two reports on the same app within a window. */
  /** Group reports sold: who bought which app's report when, and the report itself (records before it was kept have none). */
  cohortSales: Array<{ buyer: string; app: string; at: string; report?: CohortReport }> = [];
  /** Checklist summaries sold in the last 30 days, with the packets each covered (see buySummary). */
  summarySales: SummarySale[] = [];
  /** Photo files by capture id, metadata already stripped. Kept apart from the board, which only shows PhotoRef. */
  photos = new Map<string, { type: PhotoRef["type"]; bytes: Buffer }>();
  balances = new Map<string, number>();
  private chainTip: string | null = null;
  /** Sealed values from the last save; see SealCache. */
  private seals = new SealCache();

  constructor() {
    this.credit("platform", 0, "open");
  }

  /** Add a line to one person's activity feed. The oldest lines go once the feed store passes its cap. */
  private notify(account: string, kind: ActivityKind, title: string, extra: Pick<Activity, "packetId" | "missionId" | "credits"> = {}) {
    const count = this.activityCounts();
    let mine = (count.get(account) ?? 0) + 1;
    this.activity.push({ id: nid("act"), account, kind, at: iso(), title, ...extra });
    // Past the cap this account's oldest lines go, so its feed stays at the cap without touching anyone else's.
    while (mine > ACTIVITY_PER_ACCOUNT) {
      this.activity.splice(this.activity.findIndex((a) => a.account === account), 1);
      mine--;
    }
    count.set(account, mine);
    if (this.activity.length > ACTIVITY_CAP) {
      for (const gone of this.activity.splice(0, this.activity.length - ACTIVITY_CAP)) count.set(gone.account, (count.get(gone.account) ?? 1) - 1);
    }
  }

  /** Account to its number of activity lines, built once per activity list. */
  private activityCount?: { of: Activity[]; count: Map<string, number> };

  private activityCounts(): Map<string, number> {
    if (this.activityCount?.of !== this.activity) {
      const count = new Map<string, number>();
      for (const a of this.activity) count.set(a.account, (count.get(a.account) ?? 0) + 1);
      this.activityCount = { of: this.activity, count };
    }
    return this.activityCount.count;
  }

  credit(account: string, delta: number, reason: string, ref?: string) {
    const next = (this.balances.get(account) ?? 0) + delta;
    if (next < 0) throw new HrvstError(`${account} does not have enough Harvest Credits`);
    this.balances.set(account, next);
    this.ledger.push({ id: nid("led"), account, delta, reason, at: iso(), ...(ref !== undefined ? { ref } : {}) });
  }

  balance(account: string): number {
    return this.balances.get(account) ?? 0;
  }

  /**
   * Do the money books hold? Every balance must equal the sum of that account's credit lines and not be
   * below zero, and escrow must hold exactly the rewards of missions still to be decided. At most 20
   * problems are listed.
   */
  checkBooks(): BooksReport {
    const sums = new Map<string, number>();
    for (const e of this.ledger) sums.set(e.account, (sums.get(e.account) ?? 0) + e.delta);
    const problems: string[] = [];
    let credits = 0;
    for (const account of new Set([...this.balances.keys(), ...sums.keys()])) {
      const balance = this.balance(account);
      const sum = sums.get(account) ?? 0;
      credits += balance;
      if (balance !== sum) problems.push(`${account}: balance ${balance}, but its credit lines add up to ${sum}`);
      else if (balance < 0) problems.push(`${account}: balance ${balance} is below zero`);
    }
    let held = 0;
    for (const m of this.missions.values()) {
      if (m.escrowed && (m.status === "open" || m.status === "claimed" || m.status === "submitted")) held += m.rewardCredits;
    }
    const escrow = this.balance(ESCROW);
    if (escrow !== held) problems.push(`escrow holds ${escrow}, but missions still to be decided add up to ${held}`);
    return { ok: problems.length === 0, accounts: this.balances.size, credits, escrow, held, problems: problems.slice(0, 20) };
  }

  /** One account's credit lines, oldest first. */
  ledgerFor(account: string): CreditEntry[] {
    return this.ledger.filter((e) => e.account === account);
  }

  capture(input: {
    owner: string;
    note: string;
    placeLabel: string;
    placeClass: PlaceClass;
    mediaKind?: "note" | "glasses";
    /** Opt-in only. Snapped to the area grid here; refused for a restricted place. */
    area?: { lat: unknown; lon: unknown };
  } & Details): Capture {
    const owner = input.owner.trim();
    const note = input.note.trim();
    if (!owner || !note) throw new HrvstError("owner and note are required");
    bounded(owner, LIMITS.id, "owner");
    if (note.length > 2000) throw new HrvstError("note is too long");
    const placeLabel = bounded(input.placeLabel, LIMITS.label, "placeLabel") || "unspecified";
    const capture: Capture = {
      id: nid("cap"),
      owner,
      note,
      placeLabel,
      placeClass: input.placeClass,
      mediaKind: input.mediaKind ?? "glasses",
      capturedAt: iso(),
      // Over the trimmed values actually kept, so the same capture twice digests the same.
      rawDigest: sha256(`${owner}|${note}|${placeLabel}`),
      status: "captured",
      redactions: [],
      ...details(input),
    };
    if (input.area) {
      if (RESTRICTED.has(input.placeClass)) throw new HrvstError("a restricted place cannot carry an area", 400);
      capture.area = coarseArea(input.area.lat, input.area.lon);
    }
    const held = this.heldCaptures();
    const count = held.get(owner) ?? 0;
    if (count >= CAPTURES_PER_PERSON) throw new HrvstError(`at most ${CAPTURES_PER_PERSON} captures per person; delete some first`, 409);
    this.captures.set(capture.id, capture);
    held.set(owner, count + 1);
    return capture;
  }

  /** Owner to the number of captures they hold (not deleted), built once per captures map so a capture is not a scan. */
  private held?: { of: Map<string, Capture>; count: Map<string, number> };

  private heldCaptures(): Map<string, number> {
    if (this.held?.of !== this.captures) {
      const count = new Map<string, number>();
      for (const c of this.captures.values()) if (c.status !== "deleted") count.set(c.owner, (count.get(c.owner) ?? 0) + 1);
      this.held = { of: this.captures, count };
    }
    return this.held.count;
  }

  /**
   * A capture sent from a device that may have been offline. With clientRef (the device's own id for
   * it), sending the same capture again returns the first one instead of making a second: a reply lost
   * on a bad connection is safe to retry. observedAt is when the person saw it, at most 7 days back and
   * not in the future; it is kept to the minute, and only when it is more than 2 minutes before HRVST
   * got the capture (otherwise capturedAt already says it).
   */
  submitCapture(input: CaptureInput & { clientRef?: string; observedAt?: string }, now = Date.now()): { capture: Capture; created: boolean } {
    const ref = input.clientRef;
    if (ref !== undefined) {
      if (typeof ref !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(ref)) throw new HrvstError("clientRef must be 8 to 64 letters, digits, - or _");
      const earlier = this.byClientRef(input.owner.trim(), ref);
      if (earlier) return { capture: earlier, created: false };
    }
    let observedAt: string | undefined;
    if (input.observedAt !== undefined) {
      const at = typeof input.observedAt === "string" ? Date.parse(input.observedAt) : NaN;
      if (!Number.isFinite(at)) throw new HrvstError("observedAt must be a date and time");
      if (at > now + 5 * 60_000) throw new HrvstError("observedAt is in the future");
      if (at < now - OBSERVED_MAX_AGE_MS) throw new HrvstError("observedAt is more than 7 days ago");
      if (at < now - 2 * 60_000) observedAt = new Date(Math.floor(at / 60_000) * 60_000).toISOString();
    }
    const { clientRef: _r, observedAt: _o, ...rest } = input;
    const capture = this.capture(rest);
    if (ref) {
      capture.clientRef = ref;
      this.byClientRef(capture.owner, ref);
      this.clientRefs!.index.set(`${capture.owner}\u0000${ref}`, capture.id);
    }
    if (observedAt) capture.observedAt = observedAt;
    return { capture, created: true };
  }

  /** Owner + clientRef to capture id, built once per captures map so a retry is not a scan of every capture. */
  private clientRefs?: { of: Map<string, Capture>; index: Map<string, string> };

  /** The owner's capture sent with this clientRef, if it is still there (erasing a capture drops its clientRef). */
  private byClientRef(owner: string, ref: string): Capture | undefined {
    if (this.clientRefs?.of !== this.captures) {
      const index = new Map<string, string>();
      for (const c of this.captures.values()) if (c.clientRef) index.set(`${c.owner}\u0000${c.clientRef}`, c.id);
      this.clientRefs = { of: this.captures, index };
    }
    const c = this.captures.get(this.clientRefs.index.get(`${owner}\u0000${ref}`) ?? "");
    return c && c.owner === owner && c.clientRef === ref ? c : undefined;
  }

  /**
   * A later look at something the person reported before, from one of their own packets. The new
   * capture takes the place, its kind, category, tags and area from the earlier one; the person says
   * what changed and writes what they see now. It is refined like any capture. Only the owner of the
   * earlier packet can follow it up, and not once it was deleted.
   */
  followUp(packetId: string, input: { note: string; status: FollowUpStatus } & Details, actor?: string): Capture {
    const earlier = this.requirePacket(packetId);
    mustBe(actor, earlier.owner, "owner");
    if (!FOLLOW_UP_STATUSES.includes(input.status)) throw new HrvstError(`status must be one of ${FOLLOW_UP_STATUSES.join(", ")}`);
    const before = this.captures.get(earlier.captureId);
    if (!before || before.status === "deleted") throw new HrvstError("the earlier observation was deleted", 409);
    const capture = this.capture({
      owner: earlier.owner,
      note: input.note,
      placeLabel: earlier.placeLabel,
      placeClass: before.placeClass,
      mediaKind: "note",
      category: input.category ?? earlier.category,
      tags: input.tags ?? earlier.tags,
      ...(input.severity !== undefined ? { severity: input.severity } : {}),
      // The checklist is what is true now, so it is not copied from the earlier observation.
      ...(input.facts !== undefined ? { facts: input.facts } : {}),
      ...(before.area ? { area: before.area } : {}),
    });
    capture.followsUp = { packetId: earlier.id, status: input.status, thread: earlier.followsUp?.thread ?? earlier.id };
    return capture;
  }

  /** The thread a packet belongs to: the first packet of its line. */
  private threadOf(p: Packet): string {
    return p.followsUp?.thread ?? p.id;
  }

  /**
   * Attach a photo to a capture that is not yet refined. The file must already be stripped of metadata
   * (see photo.ts). The owner confirms that no face, number plate or readable screen is in it: HRVST
   * cannot see that for them. Restricted places take no photo at all. A new photo replaces the old one.
   */
  addPhoto(captureId: string, photo: StrippedPhoto, confirmedClear: boolean, actor?: string): Capture {
    const capture = this.requireCapture(captureId);
    mustBe(actor, capture.owner, "owner");
    if (capture.status !== "captured") throw new HrvstError("a photo can only be added before the capture is refined", 409);
    if (RESTRICTED.has(capture.placeClass)) throw new HrvstError("a restricted place cannot carry a photo", 400);
    if (!confirmedClear) throw new HrvstError("confirm that no face, number plate or readable screen is in the photo");
    const owned = [...this.captures.values()].filter((c) => c.owner === capture.owner && c.photo && c.id !== capture.id).length;
    if (owned >= PHOTO_LIMIT) throw new HrvstError(`at most ${PHOTO_LIMIT} photos per person; delete some captures first`, 409);
    this.photos.set(capture.id, { type: photo.type, bytes: photo.bytes });
    capture.photo = {
      type: photo.type,
      bytes: photo.bytes.length,
      width: photo.width,
      height: photo.height,
      digest: sha256Bytes(photo.bytes),
      removed: photo.removed,
      addedAt: iso(),
    };
    return capture;
  }

  /** Take the photo off a capture that is not yet refined. */
  removePhoto(captureId: string, actor?: string): Capture {
    const capture = this.requireCapture(captureId);
    mustBe(actor, capture.owner, "owner");
    if (capture.status !== "captured") throw new HrvstError("the photo is part of the packet now; delete the packet instead", 409);
    delete capture.photo;
    this.photos.delete(capture.id);
    return capture;
  }

  /** The owner's own photo, as stored. */
  photoOfCapture(captureId: string, actor?: string): { type: PhotoRef["type"]; bytes: Buffer } {
    const capture = this.requireCapture(captureId);
    mustBe(actor, capture.owner, "owner");
    const photo = capture.photo && this.photos.get(capture.id);
    if (!photo) throw new HrvstError("no photo", 404);
    return photo;
  }

  /** The photo that came with a licence, for the licensee only. */
  photoOfGrant(grantId: string, actor?: string): { type: PhotoRef["type"]; bytes: Buffer } {
    const grant = this.grants.find((g) => g.id === grantId);
    if (!grant) throw new HrvstError("grant not found", 404);
    mustBe(actor, grant.licensee, "licensee");
    const packet = this.requirePacket(grant.packetId);
    const photo = packet.photo && this.photos.get(packet.captureId);
    if (!photo) throw new HrvstError("no photo", 404);
    return photo;
  }

  /**
   * Many captures at once, for one owner. Each row stands alone: a bad row is reported by its number and
   * the rest go in. A row whose note and place match a capture the owner already has is skipped, so
   * importing the same file twice adds nothing. With refine, each new capture goes through the privacy
   * filter into a packet straight away; restricted places still stay on the device (no opt-in here).
   */
  importCaptures(owner: string, rows: Array<Omit<CaptureInput, "owner"> | { error: string }>, refine = false): ImportResult {
    if (!rows.length) throw new HrvstError("nothing to import");
    if (rows.length > 100) throw new HrvstError("at most 100 rows in one import");
    const who = owner.trim();
    const seen = new Set<string>();
    for (const c of this.captures.values()) if (c.owner === who && c.status !== "deleted") seen.add(c.rawDigest);
    const result: ImportResult = { imported: 0, refined: 0, excluded: 0, duplicates: [], errors: [], captureIds: [] };
    rows.forEach((row, n) => {
      const line = n + 1;
      if ("error" in row) return void result.errors.push({ row: line, error: row.error });
      // The same rule capture() digests by: trimmed note and place label, with the label
      // it would keep when the column is missing.
      const digest = sha256(`${who}|${String(row.note ?? "").trim()}|${String(row.placeLabel ?? "").trim().slice(0, LIMITS.label) || "unspecified"}`);
      if (seen.has(digest)) return void result.duplicates.push(line);
      try {
        const capture = this.capture({ ...row, owner: who });
        seen.add(capture.rawDigest);
        result.imported++;
        result.captureIds.push(capture.id);
        if (refine) {
          const done = this.refine(capture.id, false, who);
          if (done.packet) result.refined++;
          else result.excluded++;
        }
      } catch (error) {
        if (!(error instanceof HrvstError)) throw error;
        result.errors.push({ row: line, error: error.message });
      }
    });
    return result;
  }

  refine(captureId: string, optedIn = false, actor?: string): { capture: Capture; packet?: Packet } {
    const capture = this.requireCapture(captureId);
    mustBe(actor, capture.owner, "owner");
    if (capture.status === "deleted") throw new HrvstError("capture was deleted", 409);
    // Refined already (a double tap, a retry after a lost reply): hand back the packet it made. A second
    // packet would put the same observation on sale twice, and deleting one would leave the other behind.
    if (capture.status === "refined") {
      for (const packet of this.packets.values()) if (packet.captureId === capture.id) return { capture, packet };
      throw new HrvstError("capture was already refined", 409);
    }
    if (RESTRICTED.has(capture.placeClass) && !optedIn) {
      capture.status = "excluded";
      capture.excludedReason = `${capture.placeClass} stays on the device until the owner opts in`;
      return { capture };
    }
    const filtered = privacyFilter(capture.note);
    // Every buyer sees the place on the market before paying, so it is filtered like the note.
    const place = privacyFilter(capture.placeLabel, { plates: false });
    capture.note = filtered.text;
    capture.placeLabel = place.text.slice(0, LIMITS.label);
    capture.redactions = [...new Set([...filtered.redactions, ...place.redactions])];
    capture.status = "refined";
    const packet = this.packagePacket(capture);
    if (RESTRICTED.has(capture.placeClass)) packet.permittedUses = [`restricted:${capture.placeClass}`];
    return { capture, packet };
  }

  private packagePacket(capture: Capture): Packet {
    const proof = sha256(
      `${this.chainTip ?? "genesis"}|${capture.owner}|${capture.capturedAt}|${capture.rawDigest}|${capture.note}`,
    );
    const packet: Packet = {
      id: nid("pkt"),
      captureId: capture.id,
      owner: capture.owner,
      observation: capture.note,
      quality: Math.min(0.99, Math.round((qualityOf(capture.note, capture.placeClass, capture) + (capture.photo ? 0.02 : 0) + (capture.followsUp ? 0.02 : 0)) * 100) / 100),
      permittedUses: ["inspection", "research"],
      placeLabel: capture.placeLabel,
      status: "draft",
      proof,
      previousProof: this.chainTip,
      createdAt: iso(),
      expiresAt: iso(Date.now() + 1000 * 60 * 60 * 24 * 180),
      priceCredits: 40,
      ...details(capture),
      ...(capture.area ? { area: { ...capture.area } } : {}),
      ...(capture.photo ? { photo: { ...capture.photo } } : {}),
      ...(capture.followsUp ? { followsUp: { ...capture.followsUp } } : {}),
      ...(capture.observedAt ? { observedAt: capture.observedAt } : {}),
    };
    this.chainTip = proof;
    this.packets.set(packet.id, packet);
    return packet;
  }

  decide(packetId: string, action: "keep" | "list" | "delete", priceCredits?: number, actor?: string): Packet {
    const packet = this.requirePacket(packetId);
    mustBe(actor, packet.owner, "owner");
    // A packet retired at expiry still holds the owner's words, so they can still delete it.
    const deletable = action === "delete" && this.captures.get(packet.captureId)?.status !== "deleted";
    if (packet.status === "retired" && !deletable) throw new HrvstError("packet is retired", 409);
    if (action === "delete") {
      this.erasePacket(packet);
      return packet;
    }
    if (action === "keep") {
      packet.status = "private";
      return packet;
    }
    // Refuse before changing anything: a refused listing must not leave a new price behind.
    const restricted = restrictedSalePlace(packet);
    if (restricted) throw new HrvstError(`observations from ${restricted} are not sold`, 403);
    if (priceCredits !== undefined) {
      packet.priceCredits = creditsIn(priceCredits, "price");
    }
    const firstListing = packet.status !== "listed";
    packet.status = "listed";
    // Buyers who asked for a follow-up on the earlier packet hear that one is on the market.
    if (firstListing && packet.followsUp) {
      for (const g of this.grants) {
        if (g.packetId !== packet.followsUp.packetId || !g.followUpAskedAt) continue;
        delete g.followUpAskedAt;
        this.notify(g.licensee, "follow_up_listed", packet.placeLabel, { packetId: packet.id });
      }
    }
    return packet;
  }

  /**
   * The owner asks to be reminded to look again at a packet in `days` (1 to 90); null clears it. The
   * reminder arrives in their activity feed when the sweep finds it due.
   */
  remindMe(packetId: string, days: number | null, actor?: string, now = Date.now()): Packet {
    const packet = this.requirePacket(packetId);
    mustBe(actor, packet.owner, "owner");
    if (days === null) {
      delete packet.remindAt;
      return packet;
    }
    if (packet.status !== "private" && packet.status !== "listed") throw new HrvstError("keep or list the packet first", 409);
    if (!Number.isInteger(days) || days < 1 || days > REMIND_MAX_DAYS) throw new HrvstError(`days must be a whole number from 1 to ${REMIND_MAX_DAYS}`);
    packet.remindAt = iso(now + days * 24 * 60 * 60 * 1000);
    return packet;
  }

  /**
   * A licensee asks the contributor to look again. The contributor hears about it without learning who
   * asked; the buyer hears back once a follow-up is listed. Once a week per licence at most.
   */
  askFollowUp(grantId: string, actor?: string, now = Date.now()): Grant {
    const grant = this.grants.find((g) => g.id === grantId);
    if (!grant) throw new HrvstError("grant not found", 404);
    mustBe(actor, grant.licensee, "licensee");
    const packet = this.requirePacket(grant.packetId);
    const capture = this.captures.get(packet.captureId);
    if (packet.status === "retired" || !capture || capture.status === "deleted") throw new HrvstError("the contributor can no longer follow this up", 409);
    if (grant.followUpAskedAt && now - Date.parse(grant.followUpAskedAt) < FOLLOW_UP_ASK_GAP_MS) throw new HrvstError("you asked within the last 7 days", 429);
    grant.followUpAskedAt = iso(now);
    this.notify(packet.owner, "follow_up_asked", packet.placeLabel, { packetId: packet.id });
    return grant;
  }

  postMission(input: {
    buyer: string;
    title: string;
    brief: string;
    rewardCredits: number;
    placeClass: PlaceClass;
    /** Optional: whole days (1 to 90) until the mission lapses. */
    deadlineDays?: number;
    /** Optional: up to 10 questions the contributor answers when submitting. */
    questions?: unknown;
    /** Optional: the approximate area it should be seen in, snapped to the 1 km grid. */
    area?: { lat: unknown; lon: unknown };
    /** With area: how far from it a submission may be, 1 to 50 km (default 5). */
    withinKm?: number;
  }, now = Date.now()): Mission {
    const questions = questionsFrom(input.questions);
    const area = input.area ? coarseArea(input.area.lat, input.area.lon) : undefined;
    if (input.withinKm !== undefined && !area) throw new HrvstError("withinKm needs an area");
    const withinKm = input.withinKm ?? MISSION_DEFAULT_KM;
    if (!Number.isInteger(withinKm) || withinKm < 1 || withinKm > 50) throw new HrvstError("withinKm must be a whole number from 1 to 50");
    const buyer = input.buyer.trim();
    if (input.deadlineDays !== undefined && (!Number.isInteger(input.deadlineDays) || input.deadlineDays < 1 || input.deadlineDays > 90)) {
      throw new HrvstError("deadline must be a whole number of days from 1 to 90");
    }
    if (!buyer || !input.title.trim()) throw new HrvstError("buyer and title are required");
    bounded(buyer, LIMITS.id, "buyer");
    const title = bounded(input.title, LIMITS.title, "title");
    const brief = bounded(input.brief, LIMITS.brief, "brief");
    creditsIn(input.rewardCredits, "reward");
    if (RESTRICTED.has(input.placeClass)) throw new HrvstError(`a mission cannot ask for ${input.placeClass}`);
    const reward = Math.round(input.rewardCredits);
    if ((this.balances.get(buyer) ?? 0) < reward) {
      throw new HrvstError("buyer cannot cover the reward");
    }
    const mission: Mission = {
      id: nid("msn"),
      buyer,
      title,
      brief,
      rewardCredits: reward,
      placeClass: input.placeClass,
      status: "open",
      createdAt: iso(now),
      escrowed: true,
      ...(input.deadlineDays ? { deadline: iso(now + input.deadlineDays * DAY_MS) } : {}),
      ...(questions.length ? { questions } : {}),
      ...(area ? { area, withinKm } : {}),
    };
    this.credit(buyer, -reward, `escrow ${mission.id}`);
    this.credit(ESCROW, reward, `escrow ${mission.id}`);
    this.missions.set(mission.id, mission);
    return mission;
  }

  /**
   * The same mission for several people at once ("I need 10 observations of supermarket queues"). Each
   * copy is an ordinary mission with its own held reward, so claiming, answering, accepting and lapsing
   * work as for one; they share a batch so one person can take only one copy at a time.
   */
  postMissionBatch(input: Parameters<HrvstBackend["postMission"]>[0], copies: number): Mission[] {
    if (!Number.isInteger(copies) || copies < 2 || copies > MISSION_MAX_COPIES) {
      throw new HrvstError(`copies must be a whole number from 2 to ${MISSION_MAX_COPIES}`);
    }
    const buyer = input.buyer.trim();
    const total = Math.round(input.rewardCredits) * copies;
    if (Number.isFinite(total) && (this.balances.get(buyer) ?? 0) < total) {
      throw new HrvstError(`buyer cannot cover ${copies} rewards (${total} credits)`);
    }
    const batch = nid("bat");
    const missions: Mission[] = [];
    for (let i = 0; i < copies; i++) {
      const mission = this.postMission(input);
      mission.batch = { id: batch, index: i + 1, size: copies };
      missions.push(mission);
    }
    return missions;
  }

  /**
   * A mission that comes back every `everyDays` days, `times` times in all. The first occurrence is
   * posted now; each later one is posted by the sweep when it falls due, with its own held reward, so the
   * buyer never has more than one reward per occurrence held and pays nothing for occurrences that were
   * never posted. Each occurrence lapses before the next one comes (its deadline is at most `everyDays`).
   * If the buyer cannot cover a reward when it falls due, the recurrence stops and they are told.
   */
  postRecurring(input: Parameters<HrvstBackend["postMission"]>[0], everyDays: number, times: number, now = Date.now()): { recurrence: Recurrence; mission: Mission } {
    if (!Number.isInteger(everyDays) || everyDays < 1 || everyDays > RECUR_MAX_EVERY_DAYS) {
      throw new HrvstError(`everyDays must be a whole number from 1 to ${RECUR_MAX_EVERY_DAYS}`);
    }
    if (!Number.isInteger(times) || times < 2 || times > RECUR_MAX_TIMES) {
      throw new HrvstError(`times must be a whole number from 2 to ${RECUR_MAX_TIMES}`);
    }
    if (input.deadlineDays !== undefined && input.deadlineDays > everyDays) {
      throw new HrvstError("a repeating mission's deadline cannot be longer than the gap between occurrences");
    }
    const deadlineDays = input.deadlineDays ?? everyDays;
    const mission = this.postMission({ ...input, deadlineDays }, now);
    const recurrence: Recurrence = {
      id: nid("rec"),
      buyer: mission.buyer,
      everyDays,
      times,
      posted: 1,
      nextAt: iso(now + everyDays * DAY_MS),
      status: "active",
      template: {
        title: mission.title,
        brief: mission.brief,
        rewardCredits: mission.rewardCredits,
        placeClass: mission.placeClass,
        deadlineDays,
        ...(mission.questions ? { questions: mission.questions } : {}),
        ...(mission.area ? { area: mission.area, withinKm: mission.withinKm } : {}),
      },
      missionIds: [mission.id],
      createdAt: iso(now),
    };
    mission.series = { id: recurrence.id, index: 1, size: times };
    this.recurrences.set(recurrence.id, recurrence);
    return { recurrence, mission };
  }

  /** The buyer stops a repeating mission. Occurrences already posted stay as they are. */
  stopRecurring(recurrenceId: string, actor?: string): Recurrence {
    const recurrence = this.recurrences.get(recurrenceId);
    if (!recurrence) throw new HrvstError("no such repeating mission", 404);
    mustBe(actor, recurrence.buyer, "buyer");
    if (recurrence.status !== "active") throw new HrvstError(`this repeating mission is already ${recurrence.status}`, 409);
    this.endRecurrence(recurrence, "buyer");
    return recurrence;
  }

  private endRecurrence(recurrence: Recurrence, reason?: Recurrence["stoppedReason"]) {
    delete recurrence.nextAt;
    recurrence.status = reason ? "stopped" : "done";
    if (reason) recurrence.stoppedReason = reason;
  }

  /** Post the next occurrence of every repeating mission that has fallen due. Returns how many were posted. */
  private postDueRecurrences(now: number): number {
    let posted = 0;
    for (const recurrence of this.recurrences.values()) {
      if (recurrence.status !== "active" || !recurrence.nextAt || Date.parse(recurrence.nextAt) > now) continue;
      const { template } = recurrence;
      let mission: Mission;
      try {
        mission = this.postMission({ buyer: recurrence.buyer, ...template }, now);
      } catch (e) {
        if (!(e instanceof HrvstError)) throw e;
        this.endRecurrence(recurrence, "funds");
        this.notify(recurrence.buyer, "recurring_stopped", template.title, { credits: template.rewardCredits });
        continue;
      }
      recurrence.posted++;
      mission.series = { id: recurrence.id, index: recurrence.posted, size: recurrence.times };
      recurrence.missionIds.push(mission.id);
      this.notify(recurrence.buyer, "recurring_posted", template.title, { missionId: mission.id });
      posted++;
      if (recurrence.posted >= recurrence.times) this.endRecurrence(recurrence);
      else {
        // A sweep that ran late posts one occurrence, not a backlog; the next is a full gap away.
        let next = Date.parse(recurrence.nextAt) + recurrence.everyDays * DAY_MS;
        if (next <= now) next = now + recurrence.everyDays * DAY_MS;
        recurrence.nextAt = iso(next);
      }
    }
    return posted;
  }

  /** The buyer withdraws an open mission and the held reward comes back. */
  cancelMission(missionId: string, actor?: string): Mission {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.buyer, "buyer");
    const stale = mission.status === "claimed" && Date.now() - new Date(mission.claimedAt ?? 0).getTime() > CLAIM_TIMEOUT_MS;
    if (mission.status !== "open" && !stale) {
      throw new HrvstError("only an open mission, or one claimed over 7 days ago with no submission, can be cancelled", 409);
    }
    if (mission.escrowed) {
      this.credit(ESCROW, -mission.rewardCredits, `refund ${mission.id}`);
      this.credit(mission.buyer, mission.rewardCredits, `refund ${mission.id}`);
    }
    if (mission.status === "claimed" && mission.claimer) this.notify(mission.claimer, "claim_cancelled", mission.title, { missionId: mission.id });
    mission.status = "cancelled";
    return mission;
  }

  claimMission(missionId: string, owner: string): Mission {
    const mission = this.requireMission(missionId);
    if (mission.status !== "open") throw new HrvstError("mission is not open", 409);
    lapsed(mission);
    if (!owner.trim()) throw new HrvstError("owner is required");
    bounded(owner, LIMITS.id, "owner");
    if (owner === mission.buyer) throw new HrvstError("buyer cannot claim their own mission");
    if (mission.batch) {
      const taken = [...this.missions.values()].some((m) =>
        m.batch?.id === mission.batch!.id && m.id !== mission.id && m.claimer === owner &&
        (m.status === "claimed" || m.status === "submitted" || m.status === "accepted"));
      if (taken) throw new HrvstError("you already have a copy of this mission; each copy goes to someone else", 409);
    }
    const gaveBack = this.releasedAt.get(`${mission.id} ${owner}`);
    if (gaveBack !== undefined && Date.now() - gaveBack < RECLAIM_WAIT_MS) {
      throw new HrvstError("you gave this mission back a moment ago; try again in a few minutes", 429);
    }
    let holding = 0;
    for (const m of this.missions.values()) if (m.status === "claimed" && m.claimer === owner) holding++;
    if (holding >= OPEN_CLAIMS_PER_PERSON) {
      throw new HrvstError(`you already hold ${OPEN_CLAIMS_PER_PERSON} claimed missions; submit or give one back first`, 409);
    }
    mission.status = "claimed";
    mission.claimer = owner;
    mission.claimedAt = iso();
    this.notify(mission.buyer, "mission_claimed", mission.title, { missionId: mission.id });
    return mission;
  }

  /** "<mission id> <person>" → when they last gave it back. In memory only: the wait is minutes, not worth keeping over a restart. */
  private releasedAt = new Map<string, number>();

  /** The claimer gives the mission back so someone else can take it. */
  releaseMission(missionId: string, actor?: string): Mission {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.claimer, "claimer");
    if (mission.status !== "claimed") throw new HrvstError("only a claimed mission can be released", 409);
    this.notify(mission.buyer, "mission_released", mission.title, { missionId: mission.id });
    const now = Date.now();
    if (this.releasedAt.size >= 10_000) for (const [key, at] of this.releasedAt) if (now - at >= RECLAIM_WAIT_MS) this.releasedAt.delete(key);
    this.releasedAt.set(`${mission.id} ${mission.claimer}`, now);
    return this.reopen(mission);
  }

  /** The buyer turns a submission down. The mission reopens and the reward stays in escrow. */
  rejectMission(missionId: string, actor?: string): Mission {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.buyer, "buyer");
    if (mission.status !== "submitted" || !mission.packetId) throw new HrvstError("mission has no submission", 409);
    mission.rejectedPackets = [...(mission.rejectedPackets ?? []), mission.packetId];
    if (mission.claimer) this.notify(mission.claimer, "submission_rejected", mission.title, { missionId: mission.id, packetId: mission.packetId });
    return this.reopen(mission);
  }

  private reopen(mission: Mission): Mission {
    mission.status = "open";
    delete mission.claimer;
    delete mission.claimedAt;
    delete mission.packetId;
    delete mission.answers;
    return mission;
  }

  submitMission(missionId: string, packetId: string, actor?: string, answers?: unknown): Mission {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.claimer, "claimer");
    if (mission.status !== "claimed" || !mission.claimer) throw new HrvstError("mission is not claimed", 409);
    lapsed(mission);
    const packet = this.requirePacket(packetId);
    if (packet.owner !== mission.claimer) throw new HrvstError("packet is not owned by the claimer");
    if (mission.rejectedPackets?.includes(packet.id)) throw new HrvstError("the buyer already turned this packet down", 409);
    if (packet.status === "draft" || packet.status === "retired") {
      throw new HrvstError("packet must be kept or listed before it can fulfil a mission");
    }
    const restricted = restrictedSalePlace(packet);
    if (restricted) throw new HrvstError(`observations from ${restricted} are not sold`, 403);
    // A packet past its expiry is out of the sale window even before the sweep retires it; it must not
    // fulfil a mission. Refuse here the same way selling it directly does (license()).
    if (new Date(packet.expiresAt).getTime() < Date.now()) {
      throw new HrvstError("this observation has passed its sale window", 409);
    }
    if (mission.area) {
      const km = mission.withinKm ?? MISSION_DEFAULT_KM;
      if (!packet.area) throw new HrvstError(`this mission wants an observation within ${km} km of its area: capture with the approximate area turned on`);
      if (distanceKm(mission.area, packet.area) > km) throw new HrvstError(`this packet was seen more than ${km} km from the mission's area`);
    }
    const checked = answersFor(mission.questions ?? [], answers);
    mission.status = "submitted";
    mission.packetId = packet.id;
    if (Object.keys(checked).length) mission.answers = checked;
    else delete mission.answers;
    this.notify(mission.buyer, "mission_submitted", mission.title, { missionId: mission.id });
    return mission;
  }

  /**
   * The submission as the buyer sees it before deciding: place, quality, uses and when it was made.
   * The observation itself comes only with the licence that accepting creates.
   */
  submissionPreview(missionId: string, actor?: string): SubmissionPreview {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.buyer, "buyer");
    if (mission.status !== "submitted" || !mission.packetId) throw new HrvstError("mission has no submission", 409);
    const packet = this.requirePacket(mission.packetId);
    return {
      missionId: mission.id,
      placeLabel: packet.placeLabel,
      quality: packet.quality,
      permittedUses: [...packet.permittedUses],
      createdAt: packet.createdAt,
      rejectedBefore: mission.rejectedPackets?.length ?? 0,
      answered: Object.keys(mission.answers ?? {}).length,
      questions: mission.questions?.length ?? 0,
    };
  }

  acceptMission(missionId: string, actor?: string): Mission {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.buyer, "buyer");
    if (mission.status !== "submitted" || !mission.packetId || !mission.claimer) {
      throw new HrvstError("mission has no submission", 409);
    }
    // The buyer commits to a real observation. A packet the contributor deleted meanwhile, or one
    // that lapsed past expiry, is retired and the text is gone (or no longer sellable), so accepting
    // would charge full price for nothing. Refuse, leaving the reward in escrow for the buyer to
    // reject the submission and reopen the mission with another packet.
    const packet = this.requirePacket(mission.packetId);
    if (packet.status === "retired") {
      throw new HrvstError("the submission's observation was deleted or expired; reject it to reopen the mission", 409);
    }
    // The packet may have crossed its expiry without the sweep running yet: a plain answer would
    // deliver (and charge for) an observation past its sale window. Refused without retiring it here:
    // a refused call is not saved, and the sweep retires it and tells the owner it expired.
    if (new Date(packet.expiresAt).getTime() < Date.now()) {
      throw new HrvstError("the submission's observation was deleted or expired; reject it to reopen the mission", 409);
    }
    // The same packet sent again (to the next round of a repeating mission, or to another of the buyer's
    // missions) would charge the buyer a second time for an observation they already hold. Checked here, not
    // at submit, so the contributor does not learn that this anonymous buyer bought it before.
    if (this.grants.some((g) => g.packetId === packet.id && g.licensee === mission.buyer)) {
      throw new HrvstError("you already hold this observation; reject it to reopen the mission", 409);
    }
    this.credit(mission.escrowed ? ESCROW : mission.buyer, -mission.rewardCredits, `mission ${mission.id}`);
    const platform = Math.round((mission.rewardCredits * PLATFORM_FEE_BPS) / 10_000);
    const contributor = mission.rewardCredits - platform;
    this.credit(mission.claimer, contributor, `mission ${mission.id}`);
    this.credit("platform", platform, `mission fee ${mission.id}`);
    this.grants.push({
      id: nid("grn"),
      packetId: mission.packetId,
      licensee: mission.buyer,
      terms: `mission:${mission.id}`,
      priceCredits: mission.rewardCredits,
      contributorCredits: contributor,
      platformCredits: platform,
      issuedAt: iso(),
    });
    mission.status = "accepted";
    this.notify(mission.claimer, "submission_accepted", mission.title, { missionId: mission.id, packetId: mission.packetId, credits: contributor });
    return mission;
  }

  license(packetId: string, licensee: string): Grant {
    const packet = this.requirePacket(packetId);
    const restricted = restrictedSalePlace(packet);
    if (restricted) throw new HrvstError(`observations from ${restricted} are not sold`, 403);
    if (packet.status !== "listed") throw new HrvstError("packet is not listed", 409);
    if (!licensee.trim()) throw new HrvstError("licensee is required");
    bounded(licensee, LIMITS.id, "licensee");
    if (licensee === packet.owner) throw new HrvstError("owner already holds the packet");
    if (this.grants.some((g) => g.packetId === packet.id && g.licensee === licensee)) {
      throw new HrvstError("licensee already holds this packet", 409);
    }
    // Past its sale window before the sweep ran: refused, and left for the sweep to retire (and tell the owner).
    if (new Date(packet.expiresAt).getTime() < Date.now()) {
      throw new HrvstError("packet has expired", 409);
    }
    const price = packet.priceCredits;
    this.credit(licensee, -price, `license ${packet.id}`);
    const platform = Math.round((price * PLATFORM_FEE_BPS) / 10_000);
    const contributor = price - platform;
    this.credit(packet.owner, contributor, `license ${packet.id}`);
    this.credit("platform", platform, `license fee ${packet.id}`);
    const grant: Grant = {
      id: nid("grn"),
      packetId: packet.id,
      licensee,
      terms: packet.permittedUses.join(","),
      priceCredits: price,
      contributorCredits: contributor,
      platformCredits: platform,
      issuedAt: iso(),
    };
    this.grants.push(grant);
    this.notify(packet.owner, "sold", packet.placeLabel, { packetId: packet.id, credits: contributor });
    return grant;
  }

  /**
   * Tidy up what time has run out on: a packet past its expiry is retired (its owner keeps the text,
   * but it can no longer be sold or used for a mission), and an open or claimed mission past its deadline
   * is cancelled with the reward refunded. A submitted mission waits for the buyer. Returns what changed.
   */
  sweep(now = Date.now()): { packetsRetired: number; missionsLapsed: number; reminders: number; missionsPosted: number } {
    let packetsRetired = 0;
    let missionsLapsed = 0;
    let reminders = 0;
    for (const packet of this.packets.values()) {
      if (packet.remindAt && Date.parse(packet.remindAt) <= now) {
        delete packet.remindAt;
        if (packet.status === "listed" || packet.status === "private") {
          this.notify(packet.owner, "look_again", packet.placeLabel, { packetId: packet.id });
          reminders++;
        }
      }
      if (packet.status !== "retired" && new Date(packet.expiresAt).getTime() < now) {
        if (packet.status === "listed" || packet.status === "private") this.notify(packet.owner, "packet_expired", packet.placeLabel, { packetId: packet.id });
        packet.status = "retired";
        packetsRetired++;
      }
    }
    for (const mission of this.missions.values()) {
      if (!mission.deadline || new Date(mission.deadline).getTime() >= now) continue;
      if (mission.status !== "open" && mission.status !== "claimed") continue;
      if (mission.escrowed) {
        this.credit(ESCROW, -mission.rewardCredits, `lapsed ${mission.id}`);
        this.credit(mission.buyer, mission.rewardCredits, `lapsed ${mission.id}`);
      }
      this.notify(mission.buyer, "mission_lapsed", mission.title, { missionId: mission.id, ...(mission.escrowed ? { credits: mission.rewardCredits } : {}) });
      if (mission.status === "claimed" && mission.claimer) this.notify(mission.claimer, "mission_lapsed", mission.title, { missionId: mission.id });
      mission.status = "cancelled";
      missionsLapsed++;
    }
    // After lapsing, so an occurrence's reward is back with the buyer before the next one is held.
    const missionsPosted = this.postDueRecurrences(now);
    return { packetsRetired, missionsLapsed, reminders, missionsPosted };
  }

  /** Listed, unexpired packets as a buyer sees them before paying. */
  market(filter: MarketFilter = {}): Listing[] {
    const now = Date.now();
    const q = filter.q?.trim().toLowerCase();
    // A thread can be asked for by any packet in it.
    const asked = filter.thread ? this.packets.get(filter.thread) : undefined;
    const threadWanted = asked ? this.threadOf(asked) : filter.thread;
    // Thread sizes count what the thread view would actually show: listed, unexpired, sellable
    // packets. Private or expired observations stay unknown to buyers.
    const sizes = new Map<string, number>();
    for (const p of this.packets.values()) {
      if (p.status !== "listed" || new Date(p.expiresAt).getTime() < now || restrictedSalePlace(p)) continue;
      const thread = this.threadOf(p);
      sizes.set(thread, (sizes.get(thread) ?? 0) + 1);
    }
    const listings = [...this.packets.values()]
      .filter((p) => p.status === "listed" && new Date(p.expiresAt).getTime() >= now)
      .filter((p) => !restrictedSalePlace(p))
      .filter((p) => !q || p.placeLabel.toLowerCase().includes(q))
      .filter((p) => filter.minQuality === undefined || p.quality >= filter.minQuality)
      .filter((p) => filter.maxPrice === undefined || p.priceCredits <= filter.maxPrice)
      .filter((p) => !filter.use || p.permittedUses.includes(filter.use))
      .filter((p) => !filter.category || (p.category ?? "other") === filter.category)
      .filter((p) => !filter.tag || (p.tags ?? []).includes(filter.tag))
      .filter((p) => filter.minSeverity === undefined || (p.severity ?? 0) >= filter.minSeverity)
      .filter((p) => !filter.near || (p.area !== undefined && distanceKm(filter.near, p.area) <= (filter.withinKm ?? 5)))
      .filter((p) => !filter.withPhoto || p.photo !== undefined)
      .filter((p) => !filter.fact || (p.facts !== undefined && filter.fact in p.facts))
      .filter((p) => !filter.barcode || p.facts?.barcode === filter.barcode)
      .filter((p) => !filter.thread || this.threadOf(p) === threadWanted)
      .map((p) => {
        const { id, placeLabel, category, tags, severity, area, facts, photo, followsUp, observedAt, quality, permittedUses, priceCredits, createdAt, expiresAt } = p;
        const thread = this.threadOf(p);
        return {
          id, placeLabel, category: category ?? "other", tags: tags ?? [], ...(severity ? { severity } : {}), ...(area ? { area } : {}),
          // Which fields are filled, never their values: those are what the buyer pays for.
          ...(facts ? { facts: Object.keys(facts) } : {}),
          ...(photo ? { hasPhoto: true } : {}),
          thread,
          threadSize: sizes.get(thread) ?? 1,
          ...(followsUp ? { followUp: followsUp.status } : {}),
          ...(observedAt ? { observedAt } : {}),
          quality, permittedUses, priceCredits, createdAt, expiresAt,
        };
      });
    const by: Record<MarketSort, (a: Listing, b: Listing) => number> = {
      newest: (a, b) => b.createdAt.localeCompare(a.createdAt),
      cheapest: (a, b) => a.priceCredits - b.priceCredits || b.createdAt.localeCompare(a.createdAt),
      quality: (a, b) => b.quality - a.quality || a.priceCredits - b.priceCredits,
      urgent: (a, b) => (b.severity ?? 0) - (a.severity ?? 0) || b.createdAt.localeCompare(a.createdAt),
    };
    return listings.sort(by[filter.sort ?? "newest"]);
  }

  /** The licensee collects what they paid for. The contributor stays anonymous. */
  delivery(grantId: string, actor?: string, chain = this.walkChain()): Delivery {
    const grant = this.grants.find((g) => g.id === grantId);
    if (!grant) throw new HrvstError("grant not found", 404);
    mustBe(actor, grant.licensee, "licensee");
    return this.deliveryOf(grant, chain);
  }

  private deliveryOf(grant: Grant, chain: ReturnType<HrvstBackend["walkChain"]>): Delivery {
    const { owner: _o, captureId: _c, status: _s, priceCredits: _p, remindAt: _r, ...packet } = this.requirePacket(grant.packetId);
    const { report, sealed } = chain;
    const check: ProofCheck = !report.ok ? "broken" : sealed.has(packet.id) ? "verified" : "linked";
    const mission = grant.terms.startsWith("mission:") ? this.missions.get(grant.terms.slice("mission:".length)) : undefined;
    if (mission?.questions) return { grant, packet, check, questions: mission.questions, answers: mission.answers ?? {} };
    return { grant, packet, check };
  }

  /** Every licence this person holds, as they would collect it, oldest first. */
  purchasesFor(cid: string): Delivery[] {
    // One walk of the proof chain serves every purchase, not one walk per purchase; and each grant is
    // used as found, not looked up again among all grants.
    const chain = this.walkChain();
    return this.grants.filter((g) => g.licensee === cid).map((g) => this.deliveryOf(g, chain));
  }

  /**
   * Observe → Understand → Act. A kept or listed fault becomes an Architect score, still unapproved.
   * While a packet's fault is still waiting to be handed to Architect, asking again returns that same
   * signal, so a double tap does not open two service requests.
   */
  signalArchitect(packetId: string, actor?: string, routingNote?: string): ArchitectSignal {
    const packet = this.requirePacket(packetId);
    mustBe(actor, packet.owner, "owner");
    if (packet.status !== "private" && packet.status !== "listed") {
      throw new HrvstError("only an approved packet can start work");
    }
    if (restrictedSalePlace(packet) === "military" || this.captures.get(packet.captureId)?.placeClass === "military") {
      throw new HrvstError("HRVST does not task military systems", 403);
    }
    const pending = this.signals.find((item) => item.packetId === packet.id && !item.delivered);
    if (pending) return pending;
    let goal = `Field observation ${packet.id} at ${packet.placeLabel}: ${packet.observation}. Prepare a service request and stop for approval before any irreversible step.`;
    if (
      routingNote &&
      routingNote.length <= 240 &&
      /^[A-Za-z0-9._:!+,\- ;]+$/.test(routingNote) &&
      /[A-Za-z0-9]/.test(routingNote)
    ) {
      goal += ` Geo routing: ${routingNote}.`;
    }
    const signal: ArchitectSignal = {
      id: nid("sig"),
      product: "hrvst",
      type: "fault",
      packetId: packet.id,
      goal,
      createdAt: iso(),
      delivered: false,
    };
    this.signals.push(signal);
    return signal;
  }

  markDelivered(signalId: string, architectScoreId?: string): ArchitectSignal {
    const signal = this.signals.find((item) => item.id === signalId);
    if (!signal) throw new HrvstError("signal not found", 404);
    signal.delivered = true;
    if (architectScoreId) signal.architectScoreId = architectScoreId;
    return signal;
  }

  /** Issue Harvest Credits to an account (a purchase or a grant settled outside HRVST). */
  /**
   * Issue credits after payment. With `ref` (the payment's own reference), the same ref for the same account
   * is credited once: a settlement service that retries after a lost reply does not pay the person twice.
   * The ref is kept in the ledger entry's own `ref` field, so this holds across restarts.
   */
  topUp(account: string, credits: number, reason: string, ref?: string): number {
    const who = account.trim();
    if (!who || who === ESCROW || who === "platform") throw new HrvstError("a person or buyer account is required");
    if (!Number.isInteger(credits) || credits < 1) throw new HrvstError("credits must be a whole number of at least 1");
    if (credits > LIMITS.credits) throw new HrvstError(`a top-up cannot exceed ${LIMITS.credits} credits`);
    bounded(who, LIMITS.id, "account");
    bounded(reason, LIMITS.title, "reason");
    if (!reason.trim()) throw new HrvstError("a reason is required");
    if (ref !== undefined && !TOP_UP_REF.test(ref)) throw new HrvstError("ref must be 1 to 120 letters, digits or . _ : -");
    if (ref !== undefined && this.topUpSeen(who, ref)) return this.balance(who);
    this.credit(who, credits, `top up: ${reason.trim()}`, ref);
    if (ref !== undefined) this.topUpRefs!.keys.add(`${who} ${ref}`);
    return this.balance(who);
  }

  /** Whether a top-up with this payment reference was already credited to this account. */
  topUpSeen(account: string, ref: string): boolean {
    if (!this.topUpRefs || this.topUpRefs.ledger !== this.ledger) {
      const keys = new Set<string>();
      // Only the dedicated field counts: the reason is the caller's own text and must not be able to mark a ref as used.
      for (const e of this.ledger) if (typeof e.ref === "string") keys.add(`${e.account} ${e.ref}`);
      this.topUpRefs = { ledger: this.ledger, keys };
    }
    return this.topUpRefs.keys.has(`${account.trim()} ${ref}`);
  }

  /** "<account> <ref>" of every top-up made with a payment reference; rebuilt from the ledger when it is replaced (load). */
  private topUpRefs?: { ledger: CreditEntry[]; keys: Set<string> };

  snapshot(): Board {
    return {
      activity: [...this.activity],
      captures: [...this.captures.values()],
      packets: [...this.packets.values()],
      missions: [...this.missions.values()],
      grants: [...this.grants],
      ledger: [...this.ledger],
      signals: [...this.signals],
      balances: Object.fromEntries(this.balances),
      recurrences: [...this.recurrences.values()],
    };
  }

  /** A mission as one person sees it: anyone else who posted or claimed it is `anonymous`. A service sees it all. */
  missionFor(mission: Mission, cid?: string): Mission {
    if (cid === undefined) return mission;
    const hide = (who: string) => (who === cid ? who : ANONYMOUS);
    const { answers, clientRef, rejectedPackets, ...rest } = mission;
    // Answers are part of what the buyer pays for: the claimer sees their own, the buyer only after accepting.
    const seesAnswers = answers && (mission.claimer === cid || (mission.buyer === cid && mission.status === "accepted"));
    return {
      ...rest,
      buyer: hide(mission.buyer),
      ...(mission.claimer ? { claimer: hide(mission.claimer) } : {}),
      ...(seesAnswers ? { answers } : {}),
      ...(clientRef && mission.buyer === cid ? { clientRef } : {}),
      // Earlier claimers' packet ids are theirs and the buyer's business, not every passer-by's.
      ...(rejectedPackets && mission.buyer === cid ? { rejectedPackets } : {}),
    };
  }

  /**
   * The mission a buyer already posted with this clientRef (the first copy of a batch, the first occurrence
   * of a repeating one), so a request repeated after a lost reply is answered with what was posted instead
   * of escrowing the reward again.
   */
  missionPostedWith(buyer: string, clientRef: string): Mission | undefined {
    if (this.missionRefs?.of !== this.missions) {
      const index = new Map<string, string>();
      for (const m of this.missions.values()) if (m.clientRef) index.set(`${m.buyer}\u0000${m.clientRef}`, m.id);
      this.missionRefs = { of: this.missions, index };
    }
    const m = this.missions.get(this.missionRefs.index.get(`${buyer}\u0000${clientRef}`) ?? "");
    return m && m.buyer === buyer && m.clientRef === clientRef ? m : undefined;
  }

  /** Remember the clientRef a mission was posted with (see missionPostedWith). */
  tagMissionRef(mission: Mission, clientRef: string) {
    if (!MISSION_REF.test(clientRef)) throw new HrvstError("clientRef must be 8 to 64 letters, digits, - or _");
    this.missionPostedWith(mission.buyer, clientRef); // builds the index if needed
    mission.clientRef = clientRef;
    this.missionRefs!.index.set(`${mission.buyer}\u0000${clientRef}`, mission.id);
  }

  /** Buyer + clientRef to mission id, built once per missions map. */
  private missionRefs?: { of: Map<string, Mission>; index: Map<string, string> };

  /**
   * What one person may see: their own silo, credits and grants, plus open missions and their own
   * missions. Other people stay anonymous: a contributor does not learn who bought their packet, and
   * nobody learns who posted or claimed a mission that is not theirs.
   */
  snapshotFor(cid: string): Board {
    const hide = (who: string) => (who === cid ? who : ANONYMOUS);
    const packets = [...this.packets.values()].filter((p) => p.owner === cid);
    const mine = new Set(packets.map((p) => p.id));
    return {
      activity: this.activity.filter((a) => a.account === cid).slice(-50).reverse(),
      captures: [...this.captures.values()].filter((c) => c.owner === cid),
      packets,
      missions: [...this.missions.values()]
        .filter((m) => m.status === "open" || m.buyer === cid || m.claimer === cid)
        .map((m) => this.missionFor(m, cid)),
      grants: this.grants
        .filter((g) => g.licensee === cid || mine.has(g.packetId))
        .map((g) => ({ ...g, licensee: hide(g.licensee) })),
      ledger: this.ledger.filter((e) => e.account === cid),
      signals: this.signals.filter((s) => mine.has(s.packetId)),
      balances: { [cid]: this.balance(cid) },
      recurrences: [...this.recurrences.values()].filter((r) => r.buyer === cid),
    };
  }

  /**
   * Deleting erases the words, not the proof. The capture's note is wiped. The packet's observation is
   * wiped too, unless someone already holds a licence to it: they paid for that copy, so it stays for them.
   * Proof hashes stay so the chain still verifies.
   */
  private erasePacket(packet: Packet, licensed = this.grants.some((g) => g.packetId === packet.id)) {
    packet.status = "retired";
    if (!licensed) {
      packet.observation = "";
      // The place and tags are the owner's own words too.
      packet.placeLabel = "deleted";
      delete packet.tags;
      delete packet.area;
      delete packet.photo;
      delete packet.facts;
      this.erasePlaceTitles(new Set([packet.id]));
    }
    delete packet.remindAt;
    this.eraseSignals(new Set([packet.id]));
    const capture = this.captures.get(packet.captureId);
    if (capture) this.eraseCapture(capture, licensed);
  }

  /**
   * A fault signal's goal repeats the observation and the place, so it goes with them: a fault still
   * waiting is dropped (Architect must not be sent words their owner deleted), and one already handed
   * over keeps its record without the words.
   */
  private eraseSignals(packetIds: Set<string>) {
    if (!packetIds.size) return;
    this.signals = this.signals.filter((s) => s.delivered || !packetIds.has(s.packetId));
    for (const s of this.signals) if (packetIds.has(s.packetId)) s.goal = "";
  }

  /** Activity lines that repeat a deleted packet's place name lose it too, in anyone's feed. */
  private erasePlaceTitles(packetIds: Set<string>) {
    if (!packetIds.size) return;
    for (const a of this.activity) if (a.packetId && packetIds.has(a.packetId) && PLACE_TITLED.has(a.kind)) a.title = "deleted";
  }

  /** keepPhoto: a buyer licensed the packet, so the photo they paid for stays for them. */
  private eraseCapture(capture: Capture, keepPhoto = false) {
    if (capture.status !== "deleted") {
      const held = this.heldCaptures();
      held.set(capture.owner, Math.max(0, (held.get(capture.owner) ?? 1) - 1));
    }
    capture.status = "deleted";
    capture.note = "";
    capture.placeLabel = "deleted";
    delete capture.excludedReason;
    delete capture.area;
    delete capture.photo;
    delete capture.clientRef;
    delete capture.facts;
    if (!keepPhoto) this.photos.delete(capture.id);
  }

  /** Everything HRVST holds about one person, for them to download. */
  exportFor(cid: string): Board & {
    owner: string;
    exportedAt: string;
    usage: { consents: ReturnType<UsageLedger["consents"]>; events: UsageEvent[] };
    /** Group reports and checklist summaries this person bought in the last 30 days. Never who is in them. */
    reportsBought: Array<{ app: string; at: string; report?: CohortReport }>;
    summariesBought: Array<{ category: Category; at: string; packets: string[] }>;
    photos: Array<{ captureId: string; type: PhotoRef["type"]; data: string }>;
  } {
    return {
      owner: cid,
      exportedAt: iso(),
      ...this.snapshotFor(cid),
      // The board shows the latest 50 lines; the download holds every one kept.
      activity: this.activity.filter((a) => a.account === cid).reverse(),
      reportsBought: this.cohortSales.filter((s) => s.buyer === cid).map(({ app, at, report }) => ({ app, at, ...(report ? { report } : {}) })),
      // Without `owners`: whose packets a summary covered is not the buyer's to know.
      summariesBought: this.summarySales.filter((s) => s.buyer === cid).map(({ category, at, packets }) => ({ category, at, packets: [...packets] })),
      usage: { consents: this.usage.consents(cid), events: this.usage.events(cid) },
      photos: [...this.captures.values()]
        .filter((c) => c.owner === cid && c.photo && this.photos.has(c.id))
        .map((c) => ({ captureId: c.id, type: c.photo!.type, data: this.photos.get(c.id)!.bytes.toString("base64") })),
    };
  }

  /** Drop group report sale records older than 30 days; past that, no limit depends on them. */
  pruneCohortSales(now = Date.now()): number {
    const before = this.cohortSales.length;
    const cutoff = now - 30 * 24 * 60 * 60 * 1000;
    this.cohortSales = this.cohortSales.filter((s) => Date.parse(s.at) > cutoff);
    const summaries = this.summarySales.length;
    this.summarySales = this.summarySales.filter((s) => Date.parse(s.at) > cutoff);
    return before - this.cohortSales.length + summaries - this.summarySales.length;
  }

  /**
   * The listed packets a checklist summary would cover: the market search narrowed to one category with a
   * checklist, packets with at least one answer, the newest SUMMARY_MAX_PACKETS, and never the buyer's own.
   */
  private summaryPool(filter: MarketFilter, buyer?: string): { category: Category; packets: Packet[] } {
    const category = filter.category;
    if (!category || !CHECKLISTS[category]) throw new HrvstError("pick a category that has a checklist");
    const packets = this.market({ ...filter, sort: "newest" })
      .map((l) => this.packets.get(l.id)!)
      .filter((p) => p.facts && Object.keys(p.facts).length && p.owner !== buyer)
      .slice(0, SUMMARY_MAX_PACKETS);
    return { category, packets };
  }

  /** Free: how big a summary for this search would be and what it costs, without any figures. */
  summaryOffer(filter: MarketFilter, buyer?: string): SummaryOffer {
    const { category, packets } = this.summaryPool(filter, buyer);
    const summary = summarise(category, packets);
    const short = summary.packets < SUMMARY_MIN_PACKETS
      ? `needs at least ${SUMMARY_MIN_PACKETS} packets with answers (has ${summary.packets})`
      : summary.contributors < SUMMARY_MIN_PEOPLE
        ? `needs packets from at least ${SUMMARY_MIN_PEOPLE} people (has ${summary.contributors})`
        : undefined;
    return {
      category,
      packets: summary.packets,
      contributors: summary.contributors,
      fields: summary.fields.map((f) => ({ key: f.key, answered: f.answered })),
      priceCredits: summary.packets * SUMMARY_PRICE_PER_PACKET,
      available: !short,
      ...(short ? { reason: short } : {}),
    };
  }

  /**
   * Buy the summary. The price is per packet covered; after the platform fee, each packet's owner gets an
   * equal share per packet and sees the sale in their activity without learning who bought.
   */
  buySummary(filter: MarketFilter, buyer: string, now = Date.now()): { summary: FactSummary; priceCredits: number } {
    if (!buyer.trim()) throw new HrvstError("buyer is required");
    bounded(buyer, LIMITS.id, "buyer");
    const { category, packets } = this.summaryPool(filter, buyer);
    const summary = summarise(category, packets);
    if (summary.packets < SUMMARY_MIN_PACKETS || summary.contributors < SUMMARY_MIN_PEOPLE) {
      throw new HrvstError(`a summary needs at least ${SUMMARY_MIN_PACKETS} packets from ${SUMMARY_MIN_PEOPLE} people`, 409);
    }
    // Two summaries that differ by only a packet or a few would let a buyer subtract one from the other
    // and work out those packets' own answers. Against this buyer's summaries of the last 30 days, the
    // packets covered must be the same, or differ by at least SUMMARY_MIN_PACKETS.
    const ids = new Set(packets.map((p) => p.id));
    // Exactly the same packets as a summary bought in that window: the buyer already paid for these figures
    // (a double tap, a retry after a lost reply, or opening it again), so it is handed back without charge.
    const cutoff = now - 30 * 24 * 60 * 60 * 1000;
    let boughtAlready = false;
    for (const sale of this.summarySales) {
      if (sale.buyer !== buyer || sale.category !== category || Date.parse(sale.at) <= cutoff) continue;
      const before = new Set(sale.packets);
      // The packets that differ must also come from SUMMARY_MIN_PEOPLE people: five packets added (or gone) that
      // are all one person's would otherwise give away that person's own answers. An owner no longer known (an
      // older sale record, a packet since erased) counts as one and the same person, so in doubt it is refused.
      const differing = new Set<string>();
      let differ = 0;
      for (const p of packets) if (!before.has(p.id)) (differ++, differing.add(p.owner));
      sale.packets.forEach((id, k) => {
        if (ids.has(id)) return;
        differ++;
        differing.add(this.packets.get(id)?.owner ?? sale.owners?.[k] ?? "\u0000unknown");
      });
      if (differ === 0) boughtAlready = true;
      else if (differ < SUMMARY_MIN_PACKETS) {
        throw new HrvstError(`this summary differs from one you bought recently by only ${differ} packet${differ === 1 ? "" : "s"}; narrow or widen the search, or wait for more observations`, 409);
      } else if (differing.size < SUMMARY_MIN_PEOPLE) {
        throw new HrvstError(`the packets that differ from a summary you bought recently come from fewer than ${SUMMARY_MIN_PEOPLE} people; narrow or widen the search, or wait for more observations`, 409);
      }
    }
    if (boughtAlready) return { summary, priceCredits: 0 };
    const price = summary.packets * SUMMARY_PRICE_PER_PACKET;
    if (this.balance(buyer) < price) throw new HrvstError(`a summary of ${summary.packets} packets costs ${price} credits`, 402);
    const perPacket = Math.floor((price - Math.round((price * PLATFORM_FEE_BPS) / 10_000)) / summary.packets);
    const owed = new Map<string, number>();
    for (const p of packets) owed.set(p.owner, (owed.get(p.owner) ?? 0) + perPacket);
    const label = `${category} summary`;
    this.credit(buyer, -price, label);
    for (const [owner, credits] of owed) {
      this.credit(owner, credits, label);
      this.notify(owner, "summary_sold", category, { credits });
    }
    this.credit("platform", price - perPacket * summary.packets, `${label} fee`);
    this.summarySales.push({ buyer, category, at: iso(now), packets: packets.map((p) => p.id), owners: packets.map((p) => p.owner) });
    return { summary, priceCredits: price };
  }

  /**
   * Sell a group report on `app` to `buyer`. The buyer pays COHORT_PRICE_PER_PERSON for each person it
   * shows (the count rounded down to a multiple of 5, so the price never reveals the exact number); the platform keeps its 15% and each of those people gets an equal
   * share sized for the largest group shown alike (see below), the rest going to the platform. Each of them sees the sale in their activity, without the buyer.
   */
  buyCohort(app: string, buyer: string, days = 14, now = Date.now()): { report: CohortReport; priceCredits: number } {
    if (!buyer.trim()) throw new HrvstError("buyer is required");
    bounded(buyer, LIMITS.id, "buyer");
    const since = now - Math.max(days, 14) * 24 * 60 * 60 * 1000;
    const earlier = this.cohortSales.find((s) => s.buyer === buyer && s.app === app && Date.parse(s.at) > since);
    if (earlier) {
      // The same request again (a double tap, a retry after a lost reply): the report they paid for, unchanged
      // and free. It is the old figures, so it cannot be compared with a newer report.
      if (earlier.report && earlier.report.days === days) return { report: earlier.report, priceCredits: 0 };
      throw new HrvstError("you already bought a group report on this app recently; one per app per window", 409);
    }
    const { report, people } = this.usage.cohortReport(app, days, now);
    const sellers = people.filter((cid) => cid !== buyer);
    if (sellers.length < people.length) throw new HrvstError("you are part of this group; buy a report you are not in", 409);
    const price = cohortPrice(people.length);
    const pool = price - Math.round((price * PLATFORM_FEE_BPS) / 10_000);
    // Everyone gets the share for the largest group that rounds to the shown count (shown + 4): dividing by
    // the exact head count would put that count in each member's payout (85 credits: 8 each for 10 people,
    // 7 for 11 or 12, 6 for 13 or 14). The unpaid part goes to the platform.
    const each = Math.floor(pool / (cohortShownPeople(people.length) + 4));
    this.credit(buyer, -price, `group report ${app}`);
    for (const cid of people) {
      this.credit(cid, each, `group report ${app}`);
      this.notify(cid, "cohort_sold", `${app} app`, { credits: each });
    }
    this.credit("platform", price - each * people.length, `group report fee ${app}`);
    this.cohortSales.push({ buyer, app, at: new Date(now).toISOString(), report });
    return { report, priceCredits: price };
  }

  /**
   * Turn a person's usage summary for one app into a packet in their own silo, as a capture of the
   * "digital" kind, refined at once. From there it is like any other packet: kept, listed, delivered
   * with its proof. Needs at least USAGE_MIN_EVENTS events in the window.
   */
  packageUsage(cid: string, app: string, days = 14, now = Date.now()): { summary: UsageSummary; packet: Packet } {
    if (!this.usage.hasConsent(cid, app)) throw new HrvstError(`no usage has been collected for ${app} yet`, 403);
    const summary = this.usage.summarise(cid, app, days, now);
    if (summary.events < USAGE_MIN_EVENTS) {
      throw new HrvstError(`not enough usage yet: ${summary.events} of ${USAGE_MIN_EVENTS} actions in the last ${days} days`, 409);
    }
    // The same figures packaged again (a double tap, a retry) give back the packet already made: two packets
    // of one summary would sell the same observation twice.
    const note = describeUsage(summary);
    for (const c of this.captures.values()) {
      if (c.owner !== cid || c.status !== "refined" || c.placeClass !== "digital" || c.placeLabel !== `${app} app` || c.note !== note) continue;
      for (const p of this.packets.values()) if (p.captureId === c.id && p.status !== "retired") return { summary, packet: p };
    }
    const capture = this.capture({
      owner: cid,
      note,
      placeLabel: `${app} app`,
      placeClass: "digital",
      mediaKind: "note",
    });
    const packet = this.refine(capture.id, false, cid).packet!;
    return { summary, packet };
  }

  /**
   * Erase a person's data: every capture and packet (as delete does), every mission they posted that is
   * still open (reward refunded) or waiting on their decision (submission turned down, reward refunded),
   * and every mission they claimed but did not finish, submitted or not (given back). Credits, licences
   * already sold and the ledger stay: they are other people's purchases and the money record.
   */
  eraseAccount(cid: string): { captures: number; packets: number; missionsCancelled: number; missionsReleased: number } {
    let captures = 0;
    let packets = 0;
    let missionsCancelled = 0;
    let missionsReleased = 0;
    // Which packets were licensed, worked out once: asking per packet walked every grant for every packet in the store.
    const licensed = new Set(this.grants.map((g) => g.packetId));
    // Captures behind a licensed packet keep their photo: the buyer paid for it (a packet retired at expiry
    // is skipped below, so its capture is only reached by the capture loop).
    const soldCaptures = new Set<string>();
    const theirs = new Set<string>();
    for (const packet of this.packets.values()) {
      if (packet.owner !== cid) continue;
      theirs.add(packet.id);
      if (licensed.has(packet.id)) soldCaptures.add(packet.captureId);
      if (packet.status === "retired" && (!packet.observation || licensed.has(packet.id))) continue;
      this.erasePacket(packet, licensed.has(packet.id));
      packets++;
    }
    for (const capture of this.captures.values()) {
      if (capture.owner !== cid || (capture.status === "deleted" && !capture.note)) continue;
      this.eraseCapture(capture, soldCaptures.has(capture.id));
      captures++;
    }
    // Every packet of theirs, including those skipped above because a buyer holds them.
    this.eraseSignals(theirs);
    for (const recurrence of this.recurrences.values()) {
      if (recurrence.buyer === cid && recurrence.status === "active") this.endRecurrence(recurrence, "erased");
    }
    for (const mission of this.missions.values()) {
      if (mission.buyer === cid && mission.status === "open") {
        this.cancelMission(mission.id);
        missionsCancelled++;
      } else if (mission.buyer === cid && (mission.status === "claimed" || mission.status === "submitted")) {
        // Only the buyer can accept or turn work down, so without them neither a claimed nor a
        // submitted mission can ever settle: refund the held reward and tell the contributor.
        if (mission.escrowed) {
          this.credit(ESCROW, -mission.rewardCredits, `refund ${mission.id}`);
          this.credit(cid, mission.rewardCredits, `refund ${mission.id}`);
        }
        if (mission.claimer) this.notify(mission.claimer, "claim_cancelled", mission.title, { missionId: mission.id });
        mission.status = "cancelled";
        // Answers nobody paid for are not kept on a mission that can no longer be accepted.
        delete mission.answers;
        missionsCancelled++;
      } else if (mission.claimer === cid && (mission.status === "claimed" || mission.status === "submitted")) {
        // Their work (submitted or not) goes back; the buyer must not pay for an emptied packet.
        this.notify(mission.buyer, "mission_released", mission.title, { missionId: mission.id });
        this.reopen(mission);
        missionsReleased++;
      }
    }
    // A follow-up they asked for is no longer awaited: listing one later must not write to their erased feed.
    for (const grant of this.grants) if (grant.licensee === cid) delete grant.followUpAskedAt;
    this.activity = this.activity.filter((a) => a.account !== cid);
    this.usage.erase(cid);
    return { captures, packets, missionsCancelled, missionsReleased };
  }

  /**
   * Walk the proof chain in the order packets were made. Every packet must point at the proof before
   * it (the first at none), the last must be the stored tip, and where the capture still holds its text
   * the proof is recomputed from it and the packet's observation must match it.
   */
  verifyChain(): ChainReport {
    return this.walkChain().report;
  }

  private walkChain(): { report: ChainReport; sealed: Set<string> } {
    const sealed = new Set<string>();
    let previous: string | null = null;
    let packets = 0;
    const result = (extra: Partial<ChainReport> = {}) => ({
      report: { ok: !extra.reason, packets, sealed: sealed.size, tip: this.chainTip, ...extra },
      sealed,
    });
    for (const packet of this.packets.values()) {
      packets++;
      if (packet.previousProof !== previous) return result({ brokenAt: packet.id, reason: "does not link to the packet before it" });
      const capture = this.captures.get(packet.captureId);
      if (capture && capture.status === "refined" && capture.note) {
        const expected = sha256(`${previous ?? "genesis"}|${capture.owner}|${capture.capturedAt}|${capture.rawDigest}|${capture.note}`);
        if (expected !== packet.proof) return result({ brokenAt: packet.id, reason: "proof does not match its capture" });
        if (packet.observation && packet.observation !== capture.note) return result({ brokenAt: packet.id, reason: "observation differs from its capture" });
        sealed.add(packet.id);
      }
      previous = packet.proof;
    }
    if (previous !== this.chainTip) return result({ reason: "the stored tip is not the last proof" });
    return result();
  }

  /**
   * Everything needed to rebuild the store, including the proof-chain tip.
   * Sensitive fields (capture notes, packet observations, mission answers, photo bytes,
   * usage events) are sealed here with inf512-v1 when a master key is configured; see
   * atrest.ts. In memory they stay plaintext — this is the write path of the migration:
   * any value still plaintext is sealed by this call on every save.
   */
  toJSON(): StoredState {
    const key = getMasterKey();
    const seals = this.seals;
    seals.begin(key);
    const photos = [...this.photos].map(([captureId, p]) => ({
      captureId,
      type: p.type,
      data: seals.seal("photo", captureId, p.bytes, () => p.bytes.toString("base64")),
    }));
    // Sealed COPIES: snapshot() hands out the live records, and sealing must never
    // mutate them — the store stays plaintext in memory across any number of saves.
    const board = this.snapshot();
    const state: StoredState = {
      version: 1,
      ...board,
      captures: board.captures.map((c) => ({ ...c, note: seals.seal("capture-note", c.id, c.note) })),
      packets: board.packets.map((p) => ({ ...p, observation: seals.seal("packet-observation", p.id, p.observation) })),
      signals: board.signals.map((s) => ({ ...s, goal: seals.seal("signal-goal", s.id, s.goal) })),
      // Without a key too: answers are always written as one envelope string (plain text when unsealed).
      missions: board.missions.map((m) => (m.answers ? { ...m, answers: sealedAnswers(seals, m.id, m.answers) } : m)),
      chainTip: this.chainTip,
      usage: key ? sealedUsage(seals, this.usage.toJSON()) : this.usage.toJSON(),
      cohortSales: this.cohortSales,
      summarySales: this.summarySales,
      photos,
    };
    seals.end();
    return state;
  }

  static fromJSON(state: StoredState): HrvstBackend {
    if (state.version !== 1) throw new Error(`unknown HRVST data version ${String(state.version)}`);
    const key = getMasterKey();
    const store = new HrvstBackend();
    store.balances = new Map(Object.entries(state.balances));
    // Values without the "inf5:" marker are legacy plaintext from before inf512-v1; they
    // load unchanged and are sealed on the next save (migration on read).
    const open = (purpose: string, id: string, stored: string) => {
      const text = openValue(key, purpose, id, stored);
      store.seals.remember(key, purpose, id, text, stored);
      return text;
    };
    store.captures = new Map(state.captures.map((c) => [c.id, { ...c, note: open("capture-note", c.id, c.note) }]));
    store.packets = new Map(state.packets.map((p) => [p.id, { ...p, observation: open("packet-observation", p.id, p.observation) }]));
    store.missions = new Map(state.missions.map((m) => [m.id, openedMission(open, m)]));
    store.recurrences = new Map((state.recurrences ?? []).map((r) => [r.id, r]));
    store.grants = state.grants;
    store.ledger = state.ledger;
    store.signals = state.signals.map((s) => ({ ...s, goal: open("signal-goal", s.id, s.goal) }));
    store.activity = state.activity ?? [];
    store.usage = UsageLedger.fromJSON(openedUsage(open, state.usage));
    store.cohortSales = state.cohortSales ?? [];
    store.summarySales = state.summarySales ?? [];
    store.photos = new Map(
      (state.photos ?? []).map((p) => {
        const bytes = Buffer.from(openValue(key, "photo", p.captureId, p.data), "base64");
        store.seals.remember(key, "photo", p.captureId, bytes, p.data);
        return [p.captureId, { type: p.type, bytes }];
      }),
    );
    store.chainTip = state.chainTip;
    store.filterPlaceLabels();
    // Files written before deleting reached the signals may still hold the words of deleted observations.
    store.eraseSignals(new Set(store.signals.map((s) => s.packetId).filter((id) => store.captures.get(store.packets.get(id)?.captureId ?? "")?.status === "deleted")));
    // The same for activity lines: older files kept the place name there after the packet was deleted.
    store.erasePlaceTitles(new Set([...store.packets.values()].filter((p) => !p.observation && p.placeLabel === "deleted").map((p) => p.id)));
    return store;
  }

  /**
   * Packets made before place names went through the privacy filter may still show a phone number or a
   * profile link to every buyer, so refined captures and their packets are filtered again on load. The
   * proof does not cover the place name, so the chain still verifies.
   */
  private filterPlaceLabels() {
    for (const record of [...this.captures.values(), ...this.packets.values()]) {
      // A capture not yet refined keeps what its owner typed; refine() filters it.
      if ("note" in record && record.status !== "refined") continue;
      const place = privacyFilter(record.placeLabel, { plates: false });
      if (place.redactions.length) record.placeLabel = place.text.slice(0, LIMITS.label);
    }
  }

  /**
   * Write the store to disk atomically (temp file, flushed to disk, then rename). No-op without a data
   * file. The flush means a power cut right after the rename cannot leave an empty data file; a failed
   * write (disk full) leaves the old file as it was and removes the half-written temp file.
   */
  save(file = this.file) {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    const text = JSON.stringify(this.toJSON());
    try {
      const fd = openSync(tmp, "w", 0o600);
      try {
        writeFileSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  file?: string;

  private requireCapture(id: string): Capture {
    const capture = this.captures.get(id);
    if (!capture) throw new HrvstError("capture not found", 404);
    return capture;
  }

  private requirePacket(id: string): Packet {
    const packet = this.packets.get(id);
    if (!packet) throw new HrvstError("packet not found", 404);
    return packet;
  }

  private requireMission(id: string): Mission {
    const mission = this.missions.get(id);
    if (!mission) throw new HrvstError("mission not found", 404);
    return mission;
  }
}

/**
 * Mission answers, usage events and photo bytes are stored as one sealed string each: the
 * whole blob goes into a single GCM envelope bound to the mission's, person's or capture's id.
 */
function sealedAnswers(seals: SealCache, missionId: string, answers: Record<string, Answer>): Record<string, Answer> {
  return { __inf5: seals.seal("mission-answers", missionId, JSON.stringify(answers)) } as unknown as Record<string, Answer>;
}

/** Reads one stored value back to text. */
type Open = (purpose: string, id: string, stored: string) => string;

function openedMission(open: Open, m: Mission): Mission {
  if (!m.answers) return m;
  const raw = (m.answers as { __inf5?: string }).__inf5;
  // No marker: answers written before inf512-v1, already plain objects.
  if (!raw) return m;
  return { ...m, answers: JSON.parse(open("mission-answers", m.id, raw)) as Record<string, Answer> };
}

/** On disk a person's usage events hold either a sealed envelope or, before inf512-v1, the plain array. */
export type StoredUsage = { consents: UsageState["consents"]; events: Record<string, string | UsageEvent[]> };

function sealedUsage(seals: SealCache, usage: UsageState): StoredUsage {
  // Each person's events are their own envelope; consents are not sensitive (app ids + times).
  return {
    consents: usage.consents,
    events: Object.fromEntries(Object.entries(usage.events).map(([cid, events]) => [cid, seals.seal("usage-events", cid, JSON.stringify(events))])),
  };
}

function openedUsage(open: Open, usage: UsageState | StoredUsage | undefined): UsageState | undefined {
  if (!usage) return usage;
  const events: Record<string, UsageEvent[]> = {};
  for (const [cid, value] of Object.entries(usage.events)) {
    // A plain array is legacy data from before inf512-v1; a string is a sealed envelope.
    events[cid] = typeof value === "string" ? (JSON.parse(open("usage-events", cid, value)) as UsageEvent[]) : value;
  }
  return { consents: usage.consents, events };
}

/** A checklist summary sale: who bought which category, when, and the packet ids it covered. */
export interface SummarySale {
  buyer: string;
  category: Category;
  at: string;
  packets: string[];
  /** The owner of each packet in `packets` (same order), so a later summary can tell whose packets differ. */
  owners?: string[];
}

/**
 * The on-disk shape. `note`, `observation`, signal `goal`, mission `answers`, photo `data` and usage
 * `events` values carry the "inf5:" prefix and a base64 inf512-v1 envelope when a master
 * key is configured; without one (or before inf512-v1) they are plaintext.
 */
export type StoredState = Omit<Board, "activity"> & {
  /** Files written before the activity feed have no `activity`; they load with an empty one. */
  activity?: Activity[];
  usage?: StoredUsage;
  cohortSales?: Array<{ buyer: string; app: string; at: string; report?: CohortReport }>;
  summarySales?: SummarySale[];
  /** Photo files by capture, base64 (sealed when a master key is configured). Files written before photos have none. */
  photos?: Array<{ captureId: string; type: PhotoRef["type"]; data: string }>;
  version: 1;
  chainTip: string | null;
};

let backend: HrvstBackend | null = null;

/**
 * Open the store. With a data file it is loaded from disk and survives restarts; a new file starts empty
 * unless `seedDemo` is set. Without a data file the store lives in memory with the demo seed.
 */
export function openBackend(file?: string, seedDemo = !file): HrvstBackend {
  if (file && existsSync(file)) {
    const store = HrvstBackend.fromJSON(JSON.parse(readFileSync(file, "utf8")) as StoredState);
    store.file = file;
    const chain = store.verifyChain();
    if (!chain.ok) console.warn(`HRVST proof chain does not hold (${chain.reason}${chain.brokenAt ? ` at ${chain.brokenAt}` : ""}); the data file may have been edited`);
    const books = store.checkBooks();
    // No account names in the log; GET /v1/books lists them for a service.
    if (!books.ok) console.warn("HRVST credit books do not balance; the data file may have been edited (a service can see the details at GET /v1/books)");
    return store;
  }
  const store = new HrvstBackend();
  if (seedDemo) seed(store);
  store.file = file;
  store.save();
  return store;
}

export function getBackend(): HrvstBackend {
  if (!backend) {
    const file = process.env.HRVST_DATA_FILE || undefined;
    backend = openBackend(file, file ? process.env.HRVST_SEED === "1" : true);
  }
  return backend;
}

export function seed(store: HrvstBackend) {
  store.credit("cid:field", 0, "open silo");
  store.credit("cid:auditor", 500, "opening balance");
  store.credit("cid:retail", 800, "opening balance");
  const fault = store.capture({
    owner: "cid:field",
    note: "Lifted sidewalk slab outside the municipal library. Trip edge about two centimetres. No people in frame.",
    placeLabel: "Library approach",
    placeClass: "street",
  });
  const refined = store.refine(fault.id);
  if (refined.packet) store.decide(refined.packet.id, "keep");
  store.postMission({
    buyer: "cid:auditor",
    title: "Accessible entrances on 4th",
    brief: "Document step-free public entrances. Blur faces and plates. Do not record residences.",
    rewardCredits: 120,
    placeClass: "public_building",
  });
  store.postMission({
    buyer: "cid:retail",
    title: "Empty shelf, aisle 6",
    brief: "Note missing oat milk facings. No customer faces.",
    rewardCredits: 60,
    placeClass: "retail",
  });
}
