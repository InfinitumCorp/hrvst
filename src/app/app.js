/*
 * [HRVST] web app. Talks only to this server's /v1 API with the person's Cumulus ID token.
 * Builds every node with textContent, never innerHTML, so nothing a person typed can run.
 */
(() => {
  const PLACES = [
    ["street", "Street"],
    ["retail", "Shop"],
    ["field", "Field / outdoors"],
    ["public_building", "Public building"],
    ["private_residence", "Private residence (restricted)"],
    ["school", "School (restricted)"],
    ["hospital", "Hospital (restricted)"],
    ["military", "Military site (restricted)"],
    ["home_interior", "Home interior (restricted)"],
  ];
  const I18N = window.HRVST_I18N || { lang: "en", t: (s, v) => (v ? s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m)) : s) };
  const t = I18N.t;
  // Kinds of place a person cannot pick in the capture form: app usage arrives from Infinitum apps.
  const OTHER_PLACES = [["digital", "App usage"]];
  const placeName = (cls) => t(([...PLACES, ...OTHER_PLACES].find(([v]) => v === cls) || [cls, cls])[1]);
  const CATEGORIES = [
    ["hazard", "Hazard"],
    ["accessibility", "Accessibility"],
    ["maintenance", "Needs repair"],
    ["cleanliness", "Cleanliness"],
    ["price", "Price"],
    ["availability", "In stock / available"],
    ["queue", "Queue / crowding"],
    ["environment", "Environment"],
    ["other", "Other"],
  ];
  const categoryName = (c) => t((CATEGORIES.find(([v]) => v === c) || [c, c])[1]);
  /**
   * The text of a chosen import file. Spreadsheets do not always save UTF-8: "Unicode text" is UTF-16, and
   * Excel's plain "CSV" uses the Windows code page (1251 for Russian, 1252 for western languages). Reading
   * those as UTF-8 would store garbled notes. Cyrillic is told by the page language, or by words made wholly
   * of high bytes, which accented western text does not have.
   */
  const decodeImport = (bytes, lang) => {
    const b = new Uint8Array(bytes);
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b);
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(b);
    } catch {
      let high = 0;
      let inWords = 0;
      let run = 0;
      for (let i = 0; i <= b.length; i++) {
        if (b[i] >= 0xc0) run++;
        else {
          high += run;
          if (run >= 3) inWords += run;
          run = 0;
        }
      }
      return new TextDecoder(lang === "ru" || inWords * 2 > high ? "windows-1251" : "windows-1252").decode(b);
    }
  };
  /** A place label; the server writes "deleted" over an erased one, which is shown in the page's language. */
  const labelOf = (x) => ((x.status === "deleted" || x.status === "retired") && x.placeLabel === "deleted" ? t("deleted") : x.placeLabel);
  /** Category, urgency and tags as chips; nothing for an unstructured packet. */
  const detailChips = (d) => [
    d.category && d.category !== "other" ? chip(categoryName(d.category)) : null,
    d.severity ? chip(t("urgency {n}/5", { n: d.severity })) : null,
    ...(d.tags || []).map((tag) => chip(`#${tag}`)),
    areaChip(d.area),
    d.photo || d.hasPhoto ? chip(t("with photo")) : null,
    d.observedAt ? chip(t("seen {when}", { when: when(d.observedAt) })) : null,
    d.followUp || d.followsUp ? chip(t("follow-up: {status}", { status: t(FOLLOW_UP[d.followUp || d.followsUp.status]) })) : null,
    ...factChips(d.facts),
  ];
  /**
   * Checklist answers. On a listing only the filled field names arrive (the values are what the buyer
   * pays for); on the person's own packet, or a bought one, each answer shows.
   */
  function factChips(facts) {
    if (!facts) return [];
    if (Array.isArray(facts)) return facts.length ? [chip(t("checklist: {fields}", { fields: facts.map(factLabel).join(", ") }))] : [];
    return Object.entries(facts).map(([k, v]) => chip(`${factLabel(k)}: ${factValue(v)}`));
  }
  const factLabel = (key) => t(FACT_LABEL[key] || key);
  const factValue = (v) => (v === true ? t("Yes") : v === false ? t("No") : typeof v === "string" && FACT_OPTION[v] ? t(FACT_OPTION[v]) : String(v));
  /** Names for the checklist fields (the fields themselves come from GET /v1/checklists). */
  const FACT_LABEL = {
    kind: "What kind",
    fencedOff: "Marked or fenced off",
    stepFree: "Step-free entrance",
    steps: "Steps at the entrance",
    ramp: "Ramp",
    doorWidthCm: "Door width (cm)",
    accessibleToilet: "Accessible toilet",
    stillUsable: "Still usable",
    amount: "How much",
    item: "Item",
    barcode: "Barcode",
    price: "Price",
    currency: "Currency",
    unit: "Per (kg, piece…)",
    inStock: "In stock",
    onShelf: "How many on the shelf",
    people: "People waiting",
    openCounters: "Open tills or counters",
    waitMinutes: "Wait in minutes",
    level: "Level",
    loudnessDb: "Loudness (dB, approximate)",
  };
  const FACT_OPTION = {
    trip: "trip or fall",
    slip: "slippery",
    sharp: "sharp edge",
    electrical: "electrical",
    traffic: "traffic",
    falling: "falling objects",
    other: "other",
    lighting: "lighting",
    pavement: "pavement",
    road: "road",
    sign: "sign",
    bench: "bench",
    drain: "drain",
    playground: "playground",
    litter: "litter",
    graffiti: "graffiti",
    dumping: "dumped rubbish",
    spill: "spill",
    overflow: "overflowing bin",
    little: "a little",
    some: "some",
    lots: "a lot",
    RUB: "roubles",
    USD: "dollars",
    EUR: "euros",
    noise: "noise",
    smell: "smell",
    smoke: "smoke",
    water: "water",
    light: "light",
    low: "low",
    medium: "medium",
    high: "high",
  };
  /**
   * "Scan": read a product barcode from a picture with the browser's own BarcodeDetector. The picture
   * is read on this device and never sent; only the digits go into the field. Hidden where the browser
   * has no detector (type the digits instead).
   */
  function scanButton(input) {
    if (!("BarcodeDetector" in window)) return null;
    const file = h("input", { type: "file", accept: "image/*", capture: "environment", hidden: true });
    file.addEventListener("change", async () => {
      const picked = file.files[0];
      file.value = "";
      if (!picked) return;
      try {
        const detector = new window.BarcodeDetector({ formats: ["ean_13", "ean_8", "upc_a", "upc_e", "itf"] });
        const codes = await detector.detect(await createImageBitmap(picked));
        if (!codes.length) throw new Error(t("No barcode found in that picture. Try closer, or type the digits."));
        input.value = codes[0].rawValue;
        status(t("Barcode read on this device: {code}", { code: codes[0].rawValue }));
      } catch (e) {
        status(e.message, true);
      }
    });
    return h("span", { class: "scan" }, file, h("button", { type: "button", onclick: () => file.click() }, t("Scan")));
  }
  /**
   * "Measure": listen through the microphone for 5 seconds and put an approximate loudness in dB into
   * the field. The sound is analysed on this device and never recorded or sent; only the number goes
   * into the field. The microphone is released as soon as the 5 seconds are over. Phone microphones are
   * not calibrated, so the figure is a rough guide (about ±10 dB). Hidden where the browser has no
   * microphone access.
   */
  function meterButton(input) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.AudioContext) return null;
    const button = h("button", { type: "button" }, t("Measure for 5 seconds"));
    button.addEventListener("click", async () => {
      let stream = null;
      let ctx = null;
      button.disabled = true;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
        ctx = new AudioContext();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        ctx.createMediaStreamSource(stream).connect(analyser);
        const buf = new Float32Array(analyser.fftSize);
        const levels = [];
        const until = Date.now() + 5000;
        status(t("Listening for 5 seconds… nothing is recorded."));
        while (Date.now() < until) {
          await new Promise((r) => setTimeout(r, 100));
          analyser.getFloatTimeDomainData(buf);
          let sum = 0;
          for (const x of buf) sum += x * x;
          levels.push(Math.sqrt(sum / buf.length));
        }
        const rms = Math.sqrt(levels.reduce((a, x) => a + x * x, 0) / Math.max(1, levels.length));
        // Full scale taken as about 94 dB SPL, the usual reference for phone microphones.
        const db = Math.round(Math.min(130, Math.max(20, 20 * Math.log10(Math.max(rms, 1e-6)) + 94)));
        input.value = String(db);
        status(t("About {db} dB, measured on this device. Phone microphones are a rough guide.", { db }));
      } catch (e) {
        status(e && e.name === "NotAllowedError" ? t("Microphone not allowed. Type a figure instead, or leave it empty.") : e.message, true);
      } finally {
        if (stream) for (const track of stream.getTracks()) track.stop();
        if (ctx) ctx.close().catch(() => {});
        button.disabled = false;
      }
    });
    return h("span", { class: "scan" }, button);
  }
  /** The checklist fields per category, fetched once from the server. */
  let checklists = null;
  /** HRVST's own usage collector (hrvst-usage.js), set up in setup(). */
  let usage = null;
  /** Inputs for one category's checklist; read() returns only what was filled in. */
  function factForm(category) {
    const fields = (checklists && checklists[category]) || [];
    const inputs = fields.map((f) => {
      let input;
      if (f.kind === "yesno") input = h("select", {}, h("option", { value: "" }, "—"), h("option", { value: "yes" }, t("Yes")), h("option", { value: "no" }, t("No")));
      else if (f.kind === "choice") input = h("select", {}, h("option", { value: "" }, "—"), f.options.map((o) => h("option", { value: o }, t(FACT_OPTION[o] || o))));
      else if (f.kind === "number") input = h("input", { type: "number", min: f.min, max: f.max, step: f.whole ? 1 : "any", inputmode: f.whole ? "numeric" : "decimal" });
      else if (f.kind === "gtin") input = h("input", { type: "text", inputmode: "numeric", maxlength: 20, autocomplete: "off" });
      else input = h("input", { type: "text", maxlength: f.maxLength });
      return { f, input, el: h("label", {}, factLabel(f.key), input, f.kind === "gtin" ? scanButton(input) : f.key === "loudnessDb" ? meterButton(input) : null) };
    });
    return {
      el: inputs.length ? h("div", { class: "row facts" }, inputs.map((x) => x.el)) : null,
      read() {
        const facts = {};
        for (const { f, input } of inputs) {
          const v = input.value.trim();
          if (!v) continue;
          facts[f.key] = f.kind === "yesno" ? v === "yes" : f.kind === "number" ? Number(v) : v;
        }
        return facts;
      },
      /** Put earlier answers back into the inputs. */
      fill(facts) {
        for (const { f, input } of inputs) {
          const v = facts && facts[f.key];
          if (v !== undefined) input.value = v === true ? "yes" : v === false ? "no" : String(v);
        }
      },
    };
  }
  /** What changed since the earlier observation, as the person picks it. */
  const FOLLOW_UP = {
    same: "still the same",
    better: "better",
    worse: "worse",
    fixed: "fixed",
  };
  /**
   * Ask the browser where the person is and round it to about 1 km before it leaves the page.
   * Only called after the person ticked a box that says so.
   */
  function roughPosition() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error(t("This browser cannot share a location.")));
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: Math.round(pos.coords.latitude * 100) / 100, lon: Math.round(pos.coords.longitude * 100) / 100 }),
        () => reject(new Error(t("Location was not shared. Untick the box to capture without an area."))),
        { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 },
      );
    });
  }
  const areaChip = (a) => (a ? chip(t("area ≈ {lat}, {lon}", { lat: a.lat.toFixed(2), lon: a.lon.toFixed(2) })) : null);
  /**
   * One question per line. "(yes/no)" or "(number)" at the end sets the kind, "Question: a / b / c" makes
   * a choice, and "(optional)" lets the contributor skip it. Russian markers work too.
   */
  function parseQuestions(text) {
    const out = [];
    for (let line of String(text || "").split("\n")) {
      line = line.trim();
      if (!line) continue;
      let required = true;
      const optional = /\s*\((optional|необязательно)\)\s*/i;
      if (optional.test(line)) { required = false; line = line.replace(optional, " ").trim(); }
      let m;
      if ((m = line.match(/^(.*?)\s*\((yes\/no|да\/нет)\)$/i))) out.push({ text: m[1], kind: "yesno", required });
      else if ((m = line.match(/^(.*?)\s*\((number|число)\)$/i))) out.push({ text: m[1], kind: "number", required });
      else if ((m = line.match(/^(.*?):\s*(.+\/.+)$/))) out.push({ text: m[1], kind: "choice", options: m[2].split("/").map((o) => o.trim()).filter(Boolean), required });
      else out.push({ text: line, kind: "text", required });
    }
    return out;
  }

  /** An input for each question; read() returns the answers keyed by question id. */
  function answerForm(questions) {
    const fields = questions.map((q) => {
      let input;
      if (q.kind === "yesno") input = h("select", {}, h("option", { value: "" }, "—"), h("option", { value: "yes" }, t("Yes")), h("option", { value: "no" }, t("No")));
      else if (q.kind === "number") input = h("input", { type: "number", step: "any" });
      else if (q.kind === "choice") input = h("select", {}, h("option", { value: "" }, "—"), q.options.map((o) => h("option", { value: o }, o)));
      else input = h("input", { type: "text", maxlength: 300 });
      return { q, input, el: h("label", {}, `${q.text}${q.required ? "" : ` (${t("optional")})`}`, input) };
    });
    return {
      el: h("div", { class: "form answers" }, fields.map((f) => f.el)),
      read() {
        const answers = {};
        for (const { q, input } of fields) {
          const v = input.value.trim();
          if (!v) continue;
          answers[q.id] = q.kind === "yesno" ? v === "yes" : q.kind === "number" ? Number(v) : v;
        }
        return answers;
      },
    };
  }

  const answerText = (q, a) => (a === undefined ? "—" : q.kind === "yesno" ? (a ? t("Yes") : t("No")) : String(a));
  const RESTRICTED = new Set(["private_residence", "school", "hospital", "military", "home_interior"]);
  const $ = (id) => document.getElementById(id);

  /** h("li", { class: "item" }, child, "text") */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
    return el;
  }

  const chip = (text) => h("span", { class: "chip" }, text);
  const when = (iso) => new Date(iso).toLocaleString(I18N.lang === "ru" ? "ru-RU" : undefined);
  const fill = (list, items, empty) => list.replaceChildren(...(items.length ? items : [h("li", { class: "empty" }, empty)]));

  const DELETED_KEY = "hrvst:deleted";
  /** Shown in the signed-out panel: the status line belongs to the signed-in page, which is hidden by then. */
  function showDeletedNote() {
    const el = $("deleted-note");
    el.textContent = t("Your HRVST data is erased and you are signed out. To close the Cumulus ID itself, use your Cumulus ID account settings.");
    el.hidden = false;
  }

  function status(text, isError) {
    const el = $("status");
    el.textContent = text || "";
    el.className = isError ? "status error" : "status";
  }

  /** The session is over: keep what must be kept, sign out, and say so. The error is marked `signedOut`. */
  function signedOut(beforeSignOut) {
    if (beforeSignOut) beforeSignOut();
    if (window.CumulusID) window.CumulusID.signOut();
    const err = new Error(t("Your sign-in ended. Please sign in again."));
    err.signedOut = true;
    err.status = 401;
    throw err;
  }

  /** beforeSignOut, when given, runs before a 401 ends the session (so a capture can be kept first). */
  async function api(path, body, method, beforeSignOut) {
    const token = window.CumulusID && window.CumulusID.token();
    // The token ran out while the page was open: end the session the same way a 401 does.
    // Same status as an ended sign-in, so waiting captures stay waiting instead of being marked failed.
    if (!token) return signedOut(beforeSignOut);
    const verb = method || (body === undefined ? "GET" : "POST");
    const res = await fetch(path, {
      method: verb,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body && body.observedAt ? { ...body, observedAt: serverTime(body.observedAt) } : body),
    });
    const serverNow = Date.parse((res.headers && res.headers.get("date")) || "");
    if (serverNow) clockAhead = Date.now() - serverNow;
    trackCall(verb, path, res.status);
    const data = await res.json().catch(() => null);
    if (res.status === 401) return signedOut(beforeSignOut);
    if (!res.ok) {
      const err = new Error((data && data.error) || t("Request failed ({status})", { status: res.status }));
      err.status = res.status;
      // The server or sign-in is briefly unreachable: like being offline, a capture waits and is sent later.
      if (res.status === 502 || res.status === 503 || res.status === 504) err.unavailable = true;
      throw err;
    }
    // Every reply from this server is JSON. Anything else under a success status is a proxy's or a sign-in
    // portal's page, or a reply cut off on the way: not done, so a capture waits and is sent again.
    if (!data || typeof data !== "object") {
      throw Object.assign(new Error(t("The server's reply could not be read. Try again.")), { unavailable: true });
    }
    return data;
  }

  /**
   * How far this device's clock is ahead of the server's, in ms, from the latest reply. The server refuses an
   * observedAt in the future or too old, so a device with a wrong clock could not capture at all. A gap over
   * a minute is taken out of the time as it is sent; a waiting capture keeps the device's own time.
   */
  let clockAhead = 0;
  const serverTime = (at) => (Math.abs(clockAhead) > 60_000 ? new Date(Date.parse(at) - clockAhead).toISOString() : at);

  /**
   * A stored photo as a data: URL for an <img>. The page's policy allows data: images only, so the
   * file is fetched with the sign-in token and read here; it is never put in a URL anyone could share.
   */
  // Each entry is the load itself, so a redraw while a photo is still loading waits for that load instead
  // of fetching it again. At most PHOTO_CACHE photos (each up to ~2 MB as a data: URL) are kept; the
  // least recently shown goes first. A failed load is forgotten so the next redraw tries again.
  const PHOTO_CACHE = 30;
  const photoCache = new Map();
  function photoData(path, digest) {
    const key = `${path}#${digest}`;
    const hit = photoCache.get(key);
    if (hit) {
      photoCache.delete(key);
      photoCache.set(key, hit);
      return hit;
    }
    const load = loadPhoto(path);
    photoCache.set(key, load);
    while (photoCache.size > PHOTO_CACHE) photoCache.delete(photoCache.keys().next().value);
    load.catch(() => { if (photoCache.get(key) === load) photoCache.delete(key); });
    return load;
  }
  async function loadPhoto(path) {
    const token = window.CumulusID && window.CumulusID.token();
    const res = await fetch(path, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(t("Request failed ({status})", { status: res.status }));
    const blob = await res.blob();
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  /** An <img> that fills in once the photo has loaded. */
  function photoImg(path, ref, alt) {
    const img = h("img", { class: "photo", alt, width: ref.width, height: ref.height });
    photoData(path, ref.digest).then((url) => { img.src = url; }, () => { img.alt = t("The photo could not be loaded."); });
    return img;
  }

  /**
   * Redraw the chosen picture on a canvas, at most 1600 pixels a side, as a JPEG. That alone drops the
   * camera's metadata (EXIF, GPS) before anything leaves the device; the server strips again anyway.
   */
  async function preparePhoto(file) {
    let bitmap;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      throw new Error(t("This picture cannot be read here. Use a JPEG or PNG."));
    }
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    for (const quality of [0.85, 0.7, 0.55]) {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= 1_400_000) {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(bin);
      }
    }
    throw new Error(t("The photo is too large even after shrinking it."));
  }

  /** The photo part of a capture: add one before refining, or see and remove the one there is. */
  function capturePhoto(c, restricted) {
    if (c.photo) {
      return h("div", { class: "photo-box" },
        photoImg(`/v1/captures/${c.id}/photo`, c.photo, c.placeLabel),
        h("p", { class: "muted" }, c.photo.removed.length
          ? t("Removed from the file before it was kept: {list}.", { list: c.photo.removed.map((r) => t(r)).join(", ") })
          : t("The file carried no metadata.")),
        c.status === "captured"
          ? h("button", { type: "button", onclick: () => act(t("Remove photo"), () => api(`/v1/captures/${c.id}/photo`, undefined, "DELETE")) }, t("Remove photo"))
          : null,
      );
    }
    if (c.status !== "captured" || restricted) return null;
    const file = h("input", { type: "file", accept: "image/jpeg,image/png,image/*", "aria-label": t("Photo") });
    const clear = h("input", { type: "checkbox" });
    return h("details", { class: "photo-add" },
      h("summary", {}, t("Add a photo")),
      h("div", { class: "form" },
        file,
        h("label", { class: "check" }, clear, h("span", {}, t("No face, number plate or readable screen is in it."))),
        h("p", { class: "muted" }, t("Location, camera and time details are removed on this device and again on the server.")),
        h("button", {
          type: "button",
          onclick: () => act(t("Add photo"), async () => {
            if (!file.files[0]) throw new Error(t("Choose a picture first."));
            if (!clear.checked) throw new Error(t("Confirm there is no face, number plate or readable screen in it."));
            const image = await preparePhoto(file.files[0]);
            await api(`/v1/captures/${c.id}/photo`, { image: `data:image/jpeg;base64,${image}`, confirmClear: true });
          }),
        }, t("Add photo")),
      ),
    );
  }

  /** Run an action, report its outcome, then reload everything. */
  async function act(label, fn) {
    status(`${label}…`);
    try {
      const note = await fn();
      status(typeof note === "string" ? note : t("{label}: done.", { label }));
    } catch (e) {
      status(`${label}: ${e.message}`, true);
      return;
    }
    await load();
    // In the Android and iOS apps, a finished action is a natural break for an ad (ads.js); in a browser this does nothing.
    if (window.HRVSTAds) window.HRVSTAds.breakpoint();
  }

  let me = null;
  let board = null;
  /** Set while the market shows one history (a thread of follow-ups). */
  let marketThread = null;

  /** On one of the person's own packets: go back and say what changed. */
  function followUpForm(p) {
    const facts = factForm(p.category);
    const note = h("textarea", { rows: 2, maxlength: 2000, "aria-label": t("What do you see now?"), placeholder: t("What do you see now?") });
    const state = h("select", { "aria-label": t("Since last time") }, Object.entries(FOLLOW_UP).map(([value, label]) => h("option", { value }, t(label))));
    // Each follow-up is a new capture, so a second tap while the first is being saved is ignored
    // rather than saving the same follow-up twice.
    let saving = false;
    const save = () => {
      if (saving) return;
      saving = true;
      return act(t("Follow up"), async () => {
        try {
          const body = { note: note.value, status: state.value, ...factsIfAny(facts.read()) };
          const same = JSON.stringify(body);
          let last = unansweredFollowUps.get(p.id);
          if (!last || last.same !== same) unansweredFollowUps.set(p.id, (last = { same, clientRef: newRef() }));
          await api(`/v1/packets/${p.id}/follow-up`, { ...body, clientRef: last.clientRef });
          unansweredFollowUps.delete(p.id);
        } finally {
          saving = false;
        }
      });
    };
    return h("details", { class: "photo-add" },
      h("summary", {}, t("Follow up")),
      h("div", { class: "form" },
        h("label", {}, t("Since last time"), state),
        note,
        facts.el,
        h("p", { class: "muted" }, t("The place, its kind, category, tags and area come from the earlier observation. The follow-up is a new capture: refine it as usual.")),
        h("button", {
          type: "button",
          onclick: save,
        }, t("Save follow-up")),
      ),
    );
  }

  /**
   * Follow-ups sent without an answer, by packet: sent again unchanged, one keeps its clientRef, so the
   * server hands back the capture it already made. Outside the form, which a reload of the list rebuilds.
   */
  const unansweredFollowUps = new Map();

  /** "Look again in …" on the person's own packet: a reminder that arrives in Activity. */
  function remindControl(p) {
    const send = (days) => act(t("Reminder"), () => api(`/v1/packets/${p.id}/remind`, { days }));
    if (p.remindAt) {
      return [chip(t("look again {when}", { when: when(p.remindAt) })), h("button", { type: "button", onclick: () => send(null) }, t("Cancel reminder"))];
    }
    const days = h("select", { "aria-label": t("Look again in") }, [["1", "in 1 day"], ["3", "in 3 days"], ["7", "in a week"], ["30", "in a month"]].map(([v, label]) => h("option", { value: v }, t(label))));
    return [days, h("button", { type: "button", onclick: () => send(Number(days.value)) }, t("Remind me"))];
  }

  function renderSilo() {
    fill($("captures"), board.captures.slice().reverse().map((c) => {
      const restricted = RESTRICTED.has(c.placeClass);
      const optIn = h("input", { type: "checkbox" });
      const canRefine = c.status === "captured" || c.status === "excluded";
      return h("li", { class: "item" },
        h("p", {}, c.note),
        h("div", { class: "meta" }, chip(t(c.status)), chip(labelOf(c)), chip(placeName(c.placeClass)), c.followsUp ? chip(t("follow-up: {status}", { status: t(FOLLOW_UP[c.followsUp.status]) })) : null, c.observedAt ? chip(t("seen {when}", { when: when(c.observedAt) })) : null, c.redactions.length ? chip(t("removed: {list}", { list: c.redactions.join(", ") })) : null, when(c.capturedAt)),
        c.excludedReason ? h("p", { class: "muted" }, c.excludedReason) : null,
        capturePhoto(c, restricted),
        canRefine ? h("div", { class: "actions" },
          restricted ? h("label", {}, h("span", {}, t("Opt in: share this restricted place")), optIn) : null,
          h("button", { type: "button", onclick: () => act(t("Refine"), () => api(`/v1/captures/${c.id}/refine`, { optedIn: restricted && optIn.checked })) }, t("Refine into a packet")),
        ) : null,
      );
    }), t("No captures yet."));

    const sales = salesByPacket();
    fill($("packets"), board.packets.slice().reverse().map((p) => {
      const sold = sales.get(p.id);
      const price = h("input", { type: "number", min: 1, max: 1000000, step: 1, value: p.priceCredits, "aria-label": t("Price in credits") });
      const live = p.status !== "retired";
      // An expired packet can still be deleted; one already deleted cannot.
      const erasable = live || board.captures.some((c) => c.id === p.captureId && c.status !== "deleted");
      const del = h("button", {
        type: "button",
        onclick: () => confirm(t("Delete this packet? It leaves the market and cannot be listed again.")) && act(t("Delete"), () => api(`/v1/packets/${p.id}/decide`, { action: "delete" })),
      }, t("Delete"));
      return h("li", { class: "item" },
        h("p", {}, p.observation),
        h("div", { class: "meta" }, chip(t(p.status)), chip(labelOf(p)), ...detailChips(p), chip(t("quality {q}", { q: p.quality })), chip(t("{n} credits", { n: p.priceCredits })), chip(p.permittedUses.join(", ")), sold ? chip(t("sold {count}×, earned {n}", { count: sold.count, n: sold.earned })) : null),
        live ? h("div", { class: "actions" },
          p.status !== "private" ? h("button", { type: "button", onclick: () => act(t("Keep"), () => api(`/v1/packets/${p.id}/decide`, { action: "keep" })) }, t("Keep private")) : null,
          price,
          h("button", { type: "button", onclick: () => act(t("List"), () => api(`/v1/packets/${p.id}/decide`, { action: "list", priceCredits: Number(price.value) })) }, p.status === "listed" ? t("Update price") : t("List for sale")),
          p.status === "private" || p.status === "listed" ? remindControl(p) : null,
          p.status === "private" || p.status === "listed"
            ? h("button", { type: "button", onclick: () => act(t("Report to Architect"), () => api(`/v1/packets/${p.id}/signal`, {})) }, t("Report as a fault"))
            : null,
          del,
        ) : erasable ? h("div", { class: "actions" }, del) : null,
        p.status === "private" || p.status === "listed" ? followUpForm(p) : null,
      );
    }), t("No packets yet. Refine a capture to make one."));
  }

  async function renderCohorts() {
    const cohorts = await api("/v1/usage/cohorts");
    fill($("cohorts"), cohorts.map((c) => h("li", { class: "item" },
      h("p", {}, c.app),
      h("div", { class: "meta" }, chip(t("{n}+ people", { n: c.people })), chip(t("last {n} days", { n: c.days })), chip(t("{n} credits", { n: c.priceCredits }))),
      h("div", { class: "actions" }, h("button", {
        type: "button",
        onclick: () => confirm(t("Buy the group report for {app} for {n} credits?", { app: c.app, n: c.priceCredits })) && act(t("Buy"), async () => {
          const { report } = await api(`/v1/usage/cohorts/${encodeURIComponent(c.app)}/buy`, { days: c.days });
          const box = $("cohort-report");
          box.replaceChildren(
            h("h3", {}, report.app),
            h("div", { class: "meta" }, chip(t("{n}+ people", { n: report.people })), chip(t("active {n} days", { n: report.medianActiveDays })), chip(t("{n} sessions", { n: report.medianSessions })), chip(t("median {n} min", { n: report.medianSessionMinutes }))),
            h("ul", { class: "list" }, report.actions.map((x) => h("li", {}, `${x.name}: ${Math.round(x.share * 100)}%`))),
          );
          box.hidden = false;
        }),
      }, t("Buy for {n} credits", { n: c.priceCredits }))),
    )), t("No group reports yet. One appears once 10 or more people pool their usage of an app."));
  }

  /** The market search as query parameters, for a checklist summary over the same packets. */
  async function summaryQuery() {
    const f = new FormData($("market-filter"));
    const params = new URLSearchParams();
    for (const key of ["q", "category", "tag", "minSeverity", "barcode"]) {
      const value = String(f.get(key) || "").trim();
      if (value) params.set(key, value);
    }
    if (!params.get("category")) throw new Error(t("Pick a category with a checklist first."));
    if (f.get("nearMe")) {
      const here = await roughPosition();
      params.set("near", `${here.lat},${here.lon}`);
      params.set("within", String(f.get("within") || "5"));
    }
    return params.toString();
  }

  /** Free: how many packets and people a summary would cover, which fields, and the price. */
  async function showSummaryOffer() {
    const query = await summaryQuery();
    const offer = await api(`/v1/summaries?${query}`);
    const box = $("summary");
    box.replaceChildren(...[
      h("h3", {}, categoryName(offer.category)),
      h("div", { class: "meta" },
        chip(t("{n} packets from {m} people", { n: offer.packets, m: offer.contributors })),
        ...offer.fields.filter((x) => x.answered).map((x) => chip(`${factLabel(x.key)}: ${x.answered}`)),
      ),
      offer.available
        ? h("div", { class: "actions" }, h("button", {
          type: "button",
          onclick: () => confirm(t("Buy this summary for {n} credits?", { n: offer.priceCredits })) && act(t("Buy summary"), async () => {
            const { summary } = await api(`/v1/summaries/buy?${query}`, {});
            showSummary(summary);
            return t("Summary bought. The contributors are paid; they do not learn who you are.");
          }),
        }, t("Buy for {n} credits", { n: offer.priceCredits })))
        : h("p", { class: "muted" }, t("Not available yet: {reason}", { reason: offer.reason })),
    ].filter(Boolean));
    box.hidden = false;
  }

  /** A bought summary: one line per checklist field. */
  function showSummary(s) {
    const figure = (f) => {
      if (f.median !== undefined) return t("median {m} (from {min} to {max})", { m: f.median, min: f.min, max: f.max });
      if (f.yesShare !== undefined) return t("{p}% yes", { p: Math.round(f.yesShare * 100) });
      if (f.options) return Object.entries(f.options).filter(([, n]) => n).map(([o, n]) => `${t(FACT_OPTION[o] || o)}: ${n}`).join(", ");
      return t("too few answers ({n})", { n: f.answered });
    };
    const box = $("summary");
    box.replaceChildren(
      h("h3", {}, categoryName(s.category)),
      h("div", { class: "meta" }, chip(t("{n} packets from {m} people", { n: s.packets, m: s.contributors })), s.from ? t("seen {from} to {to}", { from: when(s.from), to: when(s.to) }) : null),
      h("dl", { class: "qa" }, s.fields.flatMap((f) => [h("dt", {}, factLabel(f.key)), h("dd", {}, figure(f))])),
    );
    box.hidden = false;
  }

  // Each market search gets a number; an answer that arrives after a newer search started is dropped,
  // so a slow earlier search (or a refresh) cannot overwrite the list the person asked for last.
  let marketSeq = 0;
  async function renderMarket() {
    const seq = ++marketSeq;
    const f = new FormData($("market-filter"));
    const params = new URLSearchParams();
    for (const key of ["q", "maxPrice", "minQuality", "sort", "category", "tag", "minSeverity", "withPhoto", "fact", "barcode"]) {
      const value = String(f.get(key) || "").trim();
      if (value) params.set(key, value);
    }
    const bar = $("market-thread");
    if (marketThread) {
      params.set("thread", marketThread);
      bar.replaceChildren(
        h("span", { class: "muted" }, t("Showing one history: every observation of the same thing, oldest first.")),
        h("button", { type: "button", onclick: () => { marketThread = null; renderMarket().catch((e) => status(e.message, true)); } }, t("Show everything")),
      );
    }
    bar.hidden = !marketThread;
    if (f.get("nearMe")) {
      const here = await roughPosition();
      params.set("near", `${here.lat},${here.lon}`);
      params.set("within", String(f.get("within") || "5"));
    }
    const query = params.toString();
    // The market answers in pages of up to 500; read them all (to a sane cap) so nothing is left out.
    const listings = [];
    for (let page = 0; page < 20; page++) {
      const more = await api(`/v1/market?${query ? `${query}&` : ""}limit=500&offset=${listings.length}`);
      listings.push(...more);
      if (more.length < 500) break;
    }
    if (seq !== marketSeq) return;
    if (marketThread) listings.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const mine = new Set(board.packets.map((p) => p.id));
    const held = new Set(board.grants.filter((g) => g.licensee === me).map((g) => g.packetId));
    fill($("market"), listings.map((l) => h("li", { class: "item" },
      h("p", {}, `${l.placeLabel}`),
      h("div", { class: "meta" }, ...detailChips(l), chip(t("quality {q}", { q: l.quality })), chip(l.permittedUses.join(", ")), chip(t("{n} credits", { n: l.priceCredits })), t("expires {when}", { when: when(l.expiresAt) })),
      h("div", { class: "actions" },
        l.threadSize > 1 && !marketThread
          ? h("button", { type: "button", onclick: () => { marketThread = l.thread; renderMarket().catch((e) => status(e.message, true)); } }, t("History: {n} observations", { n: l.threadSize }))
          : null,
        mine.has(l.id) ? h("span", { class: "muted" }, t("Yours")) :
        held.has(l.id) ? h("span", { class: "muted" }, t("Bought")) :
        h("button", {
          type: "button",
          onclick: () => confirm(t("Buy a licence for {n} credits?", { n: l.priceCredits })) && act(t("Buy"), () => api(`/v1/packets/${l.id}/license`, {})),
        }, t("Buy for {n} credits", { n: l.priceCredits })),
      ),
    )), t("Nothing listed right now."));
    return listings.length;
  }

  function renderMissions() {
    const usable = board.packets.filter((p) => p.status === "private" || p.status === "listed");
    // Copies of one mission: the buyer sees each; anyone else sees one open copy with how many are left,
    // and none once they hold a copy of their own.
    const openLeft = new Map();
    const holding = new Set();
    for (const m of board.missions) {
      if (!m.batch) continue;
      if (m.status === "open") openLeft.set(m.batch.id, (openLeft.get(m.batch.id) || 0) + 1);
      if (m.claimer === me && ["claimed", "submitted", "accepted"].includes(m.status)) holding.add(m.batch.id);
    }
    const shown = new Set();
    const visible = board.missions.slice().reverse().filter((m) => {
      if (missionHere && m.buyer !== me && m.claimer !== me && !(m.area && kmBetween(missionHere, m.area) <= (m.withinKm || 5))) return false;
      if (!m.batch || m.buyer === me || m.status !== "open") return true;
      if (holding.has(m.batch.id) || shown.has(m.batch.id)) return false;
      shown.add(m.batch.id);
      return true;
    });
    fill($("missions"), visible.map((m) => {
      const mineAsBuyer = m.buyer === me;
      const mineAsClaimer = m.claimer === me;
      const actions = [];
      let preview = null;
      if (m.status === "open" && !mineAsBuyer) {
        actions.push(h("button", { type: "button", onclick: () => act(t("Claim"), () => api(`/v1/missions/${m.id}/claim`, {})) }, t("Claim")));
      }
      const batchChip = !m.batch ? null
        : mineAsBuyer ? chip(t("copy {i} of {n}", { i: m.batch.index, n: m.batch.size }))
        : m.status === "open" ? chip(t("{left} of {n} still open", { left: openLeft.get(m.batch.id) || 0, n: m.batch.size }))
        : chip(t("one of {n} copies", { n: m.batch.size }));
      const seriesChip = m.series ? chip(t("round {i} of {n}", { i: m.series.index, n: m.series.size })) : null;
      if (m.status === "claimed" && mineAsClaimer) {
        const pick = h("select", { "aria-label": t("Packet to submit") }, usable.map((p) => h("option", { value: p.id }, `${p.placeLabel}: ${p.observation.slice(0, 40)}`)));
        const form = m.questions ? answerForm(m.questions) : null;
        if (form) preview = form.el;
        actions.push(
          usable.length ? pick : h("span", { class: "muted" }, t("Keep or list a packet first.")),
          h("button", { type: "button", disabled: !usable.length, onclick: () => act(t("Submit"), () => api(`/v1/missions/${m.id}/submit`, { packetId: pick.value, ...(form ? { answers: form.read() } : {}) })) }, t("Submit")),
          h("button", { type: "button", onclick: () => act(t("Release"), () => api(`/v1/missions/${m.id}/release`, {})) }, t("Give back")),
        );
      }
      if (mineAsBuyer && m.status === "submitted") {
        preview = h("div", { class: "meta" }, h("span", { class: "muted" }, t("Loading the submission…")));
        const box = preview;
        api(`/v1/missions/${m.id}/submission`).then((s) => box.replaceChildren(...[
          h("span", {}, t("Submitted:")), chip(s.placeLabel), chip(t("quality {q}", { q: s.quality })), chip(s.permittedUses.join(", ")), when(s.createdAt),
          s.questions ? chip(t("answered {n} of {total}", { n: s.answered, total: s.questions })) : null,
          s.rejectedBefore ? chip(t("you turned down {n} before", { n: s.rejectedBefore })) : null,
        ].filter(Boolean))).catch((e) => box.replaceChildren(h("span", { class: "muted" }, e.message)));
        actions.push(
          h("button", { type: "button", onclick: () => confirm(t("Accept and pay {n} credits?", { n: m.rewardCredits })) && act(t("Accept"), () => api(`/v1/missions/${m.id}/accept`, {})) }, t("Accept and pay")),
          h("button", { type: "button", onclick: () => act(t("Reject"), () => api(`/v1/missions/${m.id}/reject`, {})) }, t("Reject")),
        );
      }
      if (mineAsBuyer && (m.status === "open" || m.status === "claimed")) {
        actions.push(h("button", {
          type: "button",
          onclick: () => confirm(t("Cancel this mission and get the reward back?")) && act(t("Cancel"), () => api(`/v1/missions/${m.id}/cancel`, {})),
        }, t("Cancel")));
      }
      return h("li", { class: "item" },
        h("p", {}, m.title),
        m.brief ? h("p", { class: "muted" }, m.brief) : null,
        h("div", { class: "meta" }, chip(t(m.status)), chip(placeName(m.placeClass)), chip(t("{n} credits", { n: m.rewardCredits })), batchChip, seriesChip, ...missionAreaChips(m), m.questions ? chip(t("{n} questions", { n: m.questions.length })) : null, m.deadline ? chip(t("due {when}", { when: when(m.deadline) })) : null, mineAsBuyer ? chip(t("you posted")) : null, mineAsClaimer ? chip(t("you claimed")) : null),
        preview,
        actions.length ? h("div", { class: "actions" }, actions) : null,
      );
    }), t("No missions right now."));
  }

  /** The buyer's repeating missions that are still running, each with a way to stop it. */
  function renderRecurrences() {
    const list = $("recurrences");
    const active = (board.recurrences || []).filter((r) => r.status === "active");
    list.hidden = !active.length;
    list.replaceChildren(...active.map((r) => h("li", { class: "item" },
      h("p", {}, r.template.title),
      h("div", { class: "meta" },
        chip(t("repeats every {d} days", { d: r.everyDays })),
        chip(t("{posted} of {times} rounds posted", { posted: r.posted, times: r.times })),
        r.nextAt ? chip(t("next round {when}", { when: when(r.nextAt) })) : null,
        chip(t("{n} credits a round", { n: r.template.rewardCredits })),
      ),
      h("div", { class: "actions" }, h("button", {
        type: "button",
        onclick: () => confirm(t("Stop repeating? Rounds already posted stay.")) && act(t("Stop repeating"), () => api(`/v1/recurrences/${r.id}/stop`, {})),
      }, t("Stop repeating"))),
    )));
  }

  /** Where a mission wants to be seen and, once the person shared where they are, how far that is. */
  function missionAreaChips(m) {
    if (!m.area) return [];
    return [
      chip(t("within {km} km of ≈ {lat}, {lon}", { km: m.withinKm || 5, lat: m.area.lat.toFixed(2), lon: m.area.lon.toFixed(2) })),
      missionHere ? chip(t("about {d} km from you", { d: Math.round(kmBetween(missionHere, m.area)) })) : null,
    ];
  }
  /** Great-circle distance in km, the same way the server measures it. */
  function kmBetween(a, b) {
    const rad = (d) => (d * Math.PI) / 180;
    const x = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(x)));
  }
  /** The person's rough position, only while "Only missions near me" is ticked. */
  let missionHere = null;

  function renderPurchases() {
    const mine = board.grants.filter((g) => g.licensee === me).reverse();
    fill($("purchases"), mine.map((g) => h("li", { class: "item" },
      h("div", { class: "meta" }, chip(t("{n} credits", { n: g.priceCredits })), chip(g.terms), when(g.issuedAt)),
      h("div", { class: "actions" },
        h("button", { type: "button", onclick: () => openDelivery(g.id) }, t("Open")),
        g.followUpAskedAt
          ? chip(t("follow-up asked {when}", { when: when(g.followUpAskedAt) }))
          : h("button", { type: "button", onclick: () => act(t("Ask for a follow-up"), async () => {
            await api(`/v1/grants/${g.id}/ask-follow-up`, {});
            return t("Asked. The contributor does not learn who you are; you hear back in Activity once a follow-up is listed.");
          }) }, t("Ask for a follow-up")),
      ),
    )), t("Nothing bought yet."));
  }

  async function openDelivery(grantId) {
    const box = $("delivery");
    try {
      const { grant, packet, check, questions, answers } = await api(`/v1/grants/${grantId}`);
      const badge = {
        verified: t("Proof checked: it matches the observation and links into the chain."),
        linked: t("Proof links into the chain. The contributor erased the original, so the text itself can no longer be rechecked."),
        broken: t("Proof check failed: the chain does not hold. Contact HRVST before relying on this data."),
      }[check] || "";
      // replaceChildren would print a null as the text "null", so the optional parts are filtered out.
      box.replaceChildren(...[
        h("h3", {}, packet.placeLabel),
        h("p", {}, packet.observation),
        h("div", { class: "meta" }, chip(t("quality {q}", { q: packet.quality })), chip(grant.terms), t("captured {when}", { when: when(packet.createdAt) })),
        h("p", { class: "muted" }, t("Proof of perspective")),
        h("code", {}, packet.proof),
        badge ? h("p", { class: check === "broken" ? "proof-check broken" : "proof-check" }, badge) : null,
        packet.photo ? h("div", { class: "photo-box" },
          photoImg(`/v1/grants/${grant.id}/photo`, packet.photo, packet.placeLabel),
          h("p", { class: "muted" }, t("Photo SHA-256")),
          h("code", {}, packet.photo.digest),
        ) : null,
        packet.facts ? h("h3", {}, t("Checklist")) : null,
        packet.facts ? h("dl", { class: "qa" }, Object.entries(packet.facts).flatMap(([k, v]) => [h("dt", {}, factLabel(k)), h("dd", {}, factValue(v))])) : null,
        questions ? h("h3", {}, t("Answers")) : null,
        questions ? h("dl", { class: "qa" }, questions.flatMap((q) => [h("dt", {}, q.text), h("dd", {}, answerText(q, answers[q.id]))])) : null,
      ].filter(Boolean));
      box.hidden = false;
    } catch (e) {
      status(e.message, true);
    }
  }

  /** Licences sold on this person's packets: how many, and what the contributor share came to. */
  function salesByPacket() {
    const own = new Set(board.packets.map((p) => p.id));
    const out = new Map();
    for (const g of board.grants) {
      if (!own.has(g.packetId)) continue;
      const s = out.get(g.packetId) || { count: 0, earned: 0 };
      s.count += 1;
      s.earned += g.contributorCredits;
      out.set(g.packetId, s);
    }
    return out;
  }

  const ACTIVITY = {
    sold: "Your packet at {title} sold. You earned {n} credits.",
    packet_expired: "Your packet at {title} expired and left the market.",
    mission_claimed: "Someone claimed your mission \"{title}\".",
    mission_released: "Your mission \"{title}\" was given back and is open again.",
    mission_submitted: "A submission arrived for \"{title}\". Preview it in Missions.",
    mission_lapsed: "\"{title}\" passed its deadline and was cancelled.",
    submission_accepted: "Your submission for \"{title}\" was accepted. You earned {n} credits.",
    submission_rejected: "Your submission for \"{title}\" was turned down.",
    claim_cancelled: "\"{title}\" was cancelled after your claim went 7 days without a submission.",
    cohort_sold: "A group report on {title} that includes you sold. Your share: {n} credits.",
    summary_sold: "A summary of {title} observations that includes yours sold. Your share: {n} credits.",
    look_again: "Time to look again at {title}. Add a follow-up from its packet in your silo.",
    follow_up_asked: "A buyer of your packet at {title} would like a follow-up. Look again and add one from its packet.",
    follow_up_listed: "A follow-up to {title} that you asked for is on the market.",
    recurring_posted: "The next round of your repeating mission “{title}” is posted.",
    submission_waiting: "A submission for \"{title}\" has waited 3 days for you. Accept or reject it in Missions.",
    recurring_stopped: "Your repeating mission “{title}” stopped: the next round needs {n} credits. Top up and post it again to carry on.",
  };
  const seenKey = () => `hrvst:seen:${me}`;
  const seenAt = () => { try { return localStorage.getItem(seenKey()) || ""; } catch { return ""; } };
  /** After an erase or account deletion nothing on the device is kept under the person's Cumulus ID. */
  const forgetSeen = () => { try { localStorage.removeItem(seenKey()); } catch { /* storage blocked: nothing was kept */ } };

  function renderActivity() {
    const items = board.activity || [];
    const last = seenAt();
    const fresh = items.filter((a) => a.at > last).length;
    const badge = $("activity-new");
    badge.textContent = String(fresh);
    badge.hidden = !fresh;
    fill($("activity"), items.map((a) => h("li", { class: a.at > last ? "item fresh" : "item" },
      h("p", {}, t(ACTIVITY[a.kind] || a.kind, { title: a.kind === "summary_sold" ? categoryName(a.title) : a.title, n: a.credits ?? 0 })),
      h("div", { class: "meta" }, when(a.at)),
    )), t("Nothing has happened yet."));
  }

  /** Usage already collected into the Infinitum user file. Packaging a packet is a separate sale choice. */
  async function renderUsage() {
    const { apps, consents } = await api("/v1/usage");
    const pooled = new Set(consents.filter((c) => c.pooled).map((c) => c.app));
    fill($("usage"), apps.map((a) => {
      const pool = h("input", { type: "checkbox", checked: pooled.has(a.app) });
      pool.addEventListener("change", () => act(t("Group reports"), async () => {
        try {
          await api(`/v1/usage/consents/${encodeURIComponent(a.app)}/pool`, { pooled: pool.checked });
        } catch (e) {
          // Nothing changed on the server, so the box goes back to what is true there.
          pool.checked = !pool.checked;
          throw e;
        }
        return pool.checked ? t("You are in group reports for {app}.", { app: a.app }) : t("You left group reports for {app}.", { app: a.app });
      }));
      const days = h("select", { "aria-label": t("Days to include") }, [7, 14, 30].map((d) => h("option", { value: d, selected: d === 14 }, t("{n} days", { n: d }))));
      const out = h("div", { class: "meta" });
      return h("li", { class: "item" },
        h("p", {}, a.app),
        h("div", { class: "meta" }, chip(t("{n} actions kept", { n: a.events })), a.lastAt ? t("latest {when}", { when: when(a.lastAt) }) : null),
        out,
        h("label", { class: "inline" }, pool, h("span", {}, t("Also include me in group reports. Buyers only ever see figures for 10 or more people together, and the sale is shared among them."))),
        h("div", { class: "actions" },
          days,
          h("button", {
            type: "button",
            onclick: () => api(`/v1/usage/summary?app=${encodeURIComponent(a.app)}&days=${days.value}`).then((s) => out.replaceChildren(
              chip(t("active {n} days", { n: s.activeDays })), chip(t("{n} sessions", { n: s.sessions })), chip(t("median {n} min", { n: s.medianSessionMinutes })),
              ...s.topActions.slice(0, 4).map((x) => chip(`${x.name} ${x.count}`)),
            )).catch((e) => status(e.message, true)),
          }, t("Show summary")),
          h("button", {
            type: "button",
            onclick: () => act(t("Make a packet"), async () => {
              await api("/v1/usage/package", { app: a.app, days: Number(days.value) });
              return t("A packet was added to your silo. Keep it or list it like any other.");
            }),
          }, t("Make a packet")),
        ),
      );
    }), t("Nothing has been collected yet. Infinitum products send usage into your user file whenever you are signed in."));
  }

  function markActivitySeen() {
    const newest = board && board.activity && board.activity[0];
    if (!newest) return;
    try { localStorage.setItem(seenKey(), newest.at); } catch { /* private mode: the badge comes back next visit */ }
    $("activity-new").hidden = true;
  }

  function renderCredits() {
    $("balance").textContent = String(board.balances[me] ?? 0);
    const sales = [...salesByPacket().values()];
    const earned = sales.reduce((n, s) => n + s.earned, 0);
    const count = sales.reduce((n, s) => n + s.count, 0);
    $("earned").textContent = count ? t("Sales of your packets: {count}. Earned: {n} credits.", { n: earned, count }) : t("None of your packets has sold yet.");
    fill($("ledger"), board.ledger.slice().reverse().slice(0, 50).map((e) => h("li", { class: "item" },
      h("div", { class: "meta" }, h("span", { class: e.delta > 0 ? "delta-plus" : "" }, `${e.delta > 0 ? "+" : ""}${e.delta}`), e.reason, when(e.at)),
    )), t("No credit movements yet."));
  }

  /** Capture templates: place, kind, category, tags and urgency, kept on this device only. */
  const TEMPLATE_MAX = 10;
  const templateKey = () => `hrvst:templates:${me}`;
  function readTemplates() {
    try {
      const list = JSON.parse(localStorage.getItem(templateKey()) || "[]");
      // A damaged or hand-edited entry is skipped rather than breaking the capture form.
      return Array.isArray(list) ? list.filter((x) => x && typeof x === "object" && typeof x.name === "string") : [];
    } catch {
      return [];
    }
  }
  function writeTemplates(list) {
    try {
      if (list.length) localStorage.setItem(templateKey(), JSON.stringify(list));
      else localStorage.removeItem(templateKey());
    } catch {
      // Private mode or storage full: templates are a convenience, the form still works.
    }
  }
  function renderTemplates() {
    const list = readTemplates();
    $("templates").hidden = !list.length;
    $("template-pick").replaceChildren(h("option", { value: "" }, "—"), ...list.map((x) => h("option", { value: x.name }, x.name)));
  }
  function saveTemplate() {
    const form = $("capture-form").elements;
    const tpl = {
      placeLabel: form.placeLabel.value.trim(),
      placeClass: form.placeClass.value,
      category: form.category.value,
      severity: form.severity.value,
      tags: form.tags.value.trim(),
    };
    tpl.name = tpl.placeLabel || categoryName(tpl.category);
    const list = readTemplates().filter((x) => x.name !== tpl.name);
    if (list.length >= TEMPLATE_MAX) throw new Error(t("At most {n} templates. Delete one first.", { n: TEMPLATE_MAX }));
    writeTemplates([...list, tpl]);
    renderTemplates();
    return tpl.name;
  }
  /** By name, not position: another tab may have saved or deleted templates since the list was drawn. */
  function useTemplate(name) {
    const tpl = readTemplates().find((x) => x.name === name);
    if (!tpl) return;
    const form = $("capture-form").elements;
    form.placeLabel.value = tpl.placeLabel || "";
    form.placeClass.value = tpl.placeClass || "street";
    form.category.value = tpl.category || "other";
    form.severity.value = tpl.severity || "";
    form.tags.value = tpl.tags || "";
    showCaptureFacts();
    form.note.focus();
  }

  /*
   * Captures made without a connection wait here, on this device only, for the person who made them.
   * Each carries its own clientRef, so sending one twice (a reply lost on the way back) cannot make two.
   */
  const QUEUE_MAX = 50;
  const queueKey = () => `hrvst:queue:${me}`;
  const newRef = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9]/g, "").slice(0, 32);
  /** Queues the browser would not store (storage full or blocked), by key: kept while the tab is open. */
  const unstored = new Map();
  function readQueue() {
    if (unstored.has(queueKey())) return unstored.get(queueKey());
    try {
      const q = JSON.parse(localStorage.getItem(queueKey()) || "[]");
      // A damaged or hand-edited entry is skipped rather than breaking the list and every later send.
      return Array.isArray(q) ? q.filter((x) => x && typeof x === "object" && x.body && typeof x.body === "object" && typeof x.body.clientRef === "string") : [];
    } catch {
      return [];
    }
  }
  function writeQueue(q) {
    try {
      if (q.length) localStorage.setItem(queueKey(), JSON.stringify(q));
      else localStorage.removeItem(queueKey());
      unstored.delete(queueKey());
    } catch {
      // Storage may be full or blocked: held in memory, so it is still listed and still sent.
      unstored.set(queueKey(), q);
    }
    renderQueue(q);
  }
  /** fetch rejects with a TypeError when the network is down, not when the server says no. */
  const offline = (e) => !navigator.onLine || e instanceof TypeError || Boolean(e && e.unavailable);
  /** Replies that say "not now" rather than "no": an ended sign-in, too many requests, a busy or failing server. */
  const later = (e) => offline(e) || (e && (e.status === 401 || e.status === 408 || e.status === 429 || e.status >= 500));

  /** Send a capture, or keep it for later when there is no connection. Returns true when it was kept. */
  async function sendCapture(body) {
    try {
      if (!navigator.onLine) throw new TypeError("offline");
      // If the session ended, keep the capture on the device before signing out, so the note is not lost.
      await api("/v1/captures", body, undefined, () => {
        const q = readQueue();
        // Kept even when the queue is full: signing out leaves the page, and the note would be lost with it.
        if (!q.some((x) => x.body.clientRef === body.clientRef)) writeQueue([...q, { body, keptAt: new Date().toISOString() }]);
      });
      return false;
    } catch (e) {
      if (!offline(e)) throw e;
      const q = readQueue();
      if (q.length >= QUEUE_MAX) throw new Error(t("{n} captures are already waiting to be sent. Connect to send them first.", { n: q.length }));
      if (!q.some((x) => x.body.clientRef === body.clientRef)) writeQueue([...q, { body, keptAt: new Date().toISOString() }]);
      return true;
    }
  }

  /**
   * Send what is waiting, oldest first. Stops at the first network failure or "not now" reply (kept for the
   * next try); a refusal stays listed with its reason.
   */
  let flushing = false;
  async function flushQueue() {
    if (flushing) return;
    flushing = true;
    let sent = 0;
    try {
      for (const snapshot of readQueue()) {
        // Re-read: the person may have discarded it, or it may have failed, since the flush began.
        const item = readQueue().find((x) => x.body.clientRef === snapshot.body.clientRef);
        if (!item || item.error) continue;
        try {
          await api("/v1/captures", item.body);
          sent++;
          writeQueue(readQueue().filter((x) => x.body.clientRef !== item.body.clientRef));
        } catch (e) {
          if (later(e) || e.signedOut) break;
          writeQueue(readQueue().map((x) => (x.body.clientRef === item.body.clientRef ? { ...x, error: e.message } : x)));
        }
      }
    } finally {
      flushing = false;
    }
    if (sent) {
      status(t("Sent {n} waiting captures.", { n: sent }));
      await load();
    }
  }

  function renderQueue(q = readQueue()) {
    const box = $("queue");
    box.hidden = !q.length;
    if (!q.length) return;
    fill($("queue-list"), q.map((item) => h("li", { class: "item" },
      h("p", {}, item.body.note),
      h("div", { class: "meta" }, chip(item.body.placeLabel || t("no place")), t("seen {when}", { when: when(item.body.observedAt || item.keptAt) })),
      item.error ? h("p", { class: "status error" }, item.error) : null,
      h("div", { class: "actions" }, item.error ? h("button", { type: "button", onclick: () => reuseCapture(item.body) }, t("Copy to the form")) : null, h("button", {
        type: "button",
        onclick: () => confirm(t("Discard this capture? It was never sent.")) && writeQueue(readQueue().filter((x) => x.body.clientRef !== item.body.clientRef)),
      }, t("Discard"))),
    )), "");
  }

  /**
   * A refused capture (one that waited over 7 days is refused every time) goes back into the form, to be
   * checked and captured as a new one. It stays in the list until the person discards it, so nothing is lost.
   */
  function reuseCapture(body) {
    const form = $("capture-form").elements;
    const typed = form.note.value.trim();
    if (typed && typed !== String(body.note).trim() && !confirm(t("Replace the note already typed in the form?"))) return;
    form.note.value = body.note || "";
    form.placeLabel.value = body.placeLabel || "";
    form.placeClass.value = body.placeClass || "street";
    form.category.value = body.category || "other";
    form.severity.value = body.severity || "";
    form.tags.value = Array.isArray(body.tags) ? body.tags.join(", ") : "";
    // The old position is not reused, and the box is not ticked for them: it would read where they are now.
    form.shareArea.checked = false;
    showCaptureFacts();
    captureFacts.fill(body.facts);
    form.note.focus();
    status(t("Copied to the form, without the time and area. Press Capture to save it as seen now, then discard the old copy."));
  }

  async function load() {
    try {
      if (!checklists) {
        checklists = await api("/v1/checklists");
        showCaptureFacts();
        showMarketFacts();
      }
      board = await api("/v1/board");
      renderQueue();
      renderTemplates();
      if (navigator.onLine && readQueue().some((x) => !x.error)) flushQueue();
      renderSilo();
      renderMissions();
      renderRecurrences();
      renderPurchases();
      renderCredits();
      renderActivity();
      await renderUsage();
      await renderCohorts();
      await renderMarket();
    } catch (e) {
      status(e.message, true);
    }
  }

  /** The capture form's checklist follows the category picked. */
  let captureFacts = factForm("other");
  function showCaptureFacts() {
    captureFacts = factForm($("capture-form").elements.category.value);
    $("capture-facts").replaceChildren(...(captureFacts.el ? [captureFacts.el] : []));
  }
  /** In the market, a category with a checklist offers "has an answer for" one of its fields. */
  function showMarketFacts() {
    const fields = (checklists && checklists[$("market-filter").elements.category.value]) || [];
    const sel = $("market-filter").elements.fact;
    sel.replaceChildren(h("option", { value: "" }, t("any")), ...fields.map((f) => h("option", { value: f.key }, factLabel(f.key))));
    $("market-fact").hidden = !fields.length;
  }
  const factsIfAny = (facts) => (Object.keys(facts).length ? { facts } : {});

  /** "android" or "ios" inside the mobile app, "web" in a browser. */
  function appPlatform() {
    const cap = window.Capacitor;
    const native = !!(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
    return native && typeof cap.getPlatform === "function" ? String(cap.getPlatform()) : "web";
  }

  /**
   * HRVST's own usage: which kind of action a person took, never what was in it. The event name is the
   * API route with every id removed ("POST /v1/packets/pk_1a2b/decide" is "do.packets.decide"); the only
   * properties are whether it worked and the HTTP status.
   */
  function trackCall(method, path, status) {
    if (!usage || method === "GET") return;
    const route = String(path).split("?")[0].split("/").filter((seg) => /^[a-z]+(-[a-z]+)*$/.test(seg) && seg !== "v1");
    // An erase empties the user file; recording it there would put something straight back.
    if (!route.length || route.join(".") === "me.erase") return;
    usage.track(`do.${route.join(".")}`.slice(0, 64), { ok: status >= 200 && status < 300, status });
    // Feature adoption: a change that worked counts as using that feature (same id-free route).
    if (status >= 200 && status < 300 && usage.feature) usage.feature(route.join(".").slice(0, 40));
  }

  let currentTab = "";
  function showTab(name) {
    if (usage) {
      usage.track(`tab.${name}`);
      if (usage.screen) usage.screen(`/${name}`, currentTab ? `/${currentTab}` : undefined);
    }
    currentTab = name;
    for (const b of document.querySelectorAll("[data-tab]")) {
      if (b.dataset.tab === name) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    for (const p of document.querySelectorAll("[data-panel]")) p.hidden = p.dataset.panel !== name;
  }

  /**
   * In the Android app, crashes and ANRs of earlier runs (HrvstExitPlugin: kind and time only) become
   * error.app events. A browser, or an app build without the plugin, does nothing.
   */
  function reportNativeExits() {
    const cap = window.Capacitor;
    if (!usage || !usage.error || !cap || appPlatform() === "web") return;
    const call = cap.Plugins && cap.Plugins.HrvstExit && typeof cap.Plugins.HrvstExit.pending === "function"
      ? () => cap.Plugins.HrvstExit.pending()
      : typeof cap.nativePromise === "function" ? () => cap.nativePromise("HrvstExit", "pending", {}) : null;
    if (!call) return;
    Promise.resolve().then(call).then((r) => {
      for (const exit of (r && Array.isArray(r.exits) ? r.exits : []).slice(0, 5)) {
        if (exit && (exit.kind === "crash" || exit.kind === "anr")) usage.error(exit.kind, { fatal: true, code: exit.native ? "native" : "java" });
      }
    }).catch(() => {});
  }

  /** The native app's own version info, or null in a browser, without the plugin, or after 1.5 s. */
  function appInfo() {
    const cap = window.Capacitor;
    if (!cap || appPlatform() === "web") return Promise.resolve(null);
    const call = cap.Plugins && cap.Plugins.HrvstExit && typeof cap.Plugins.HrvstExit.info === "function"
      ? () => cap.Plugins.HrvstExit.info()
      : typeof cap.nativePromise === "function" ? () => cap.nativePromise("HrvstExit", "info", {}) : null;
    if (!call) return Promise.resolve(null);
    return Promise.race([
      Promise.resolve().then(call).catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
  }

  function setup() {
    // Collection into the Infinitum user file is built in. It starts once the Cumulus ID token is present.
    // The endpoint is this server's /v1/usage unless the server sets HRVST_USAGE_ENDPOINT (the script's data-endpoint).
    if (window.HRVSTUsage) {
      const script = document.querySelector("script[src$='/hrvst-usage.js']");
      const configured = script && script.dataset.endpoint;
      const version = script && script.dataset.version;
      usage = window.HRVSTUsage.init({
        app: "hrvst",
        endpoint: configured || new URL("/v1/usage", location.origin).href,
        token: () => (window.CumulusID && window.CumulusID.token()) || null,
        // Events kept on the device for the next launch belong to this Cumulus ID and go out only under it.
        owner: () => { const p = window.CumulusID && window.CumulusID.profile(); return (p && p.cid) || null; },
      });
      const platform = appPlatform();
      const open = { platform, ...(platform === "android" || platform === "ios" ? { os: platform } : {}), ...(version ? { app_version: version } : {}) };
      // Primary language only (en, ru): the interface language, never a region.
      const lang = String(navigator.language || "").split("-")[0].toLowerCase();
      if (/^[a-z]{2,3}$/.test(lang)) open.language = lang;
      // In the Android app, the installed app's own version, build and install source (HrvstExitPlugin.info),
      // waited for at most 1.5 s; a browser or a build without the plugin sends the page's version.
      appInfo().then((info) => {
        if (info && typeof info.version === "string" && /^\d{1,4}(\.\d{1,4}){0,3}$/.test(info.version)) open.app_version = info.version;
        if (info && typeof info.build === "string" && /^[A-Za-z0-9._-]{1,24}$/.test(info.build)) open.build = info.build;
        if (info && ["store", "sideload", "unknown"].includes(info.installSource)) open.install_source = info.installSource;
        usage.track("app.open", open);
      });
      // UTM tags and the referring site, when the page was opened from a link elsewhere.
      if (usage.campaign) usage.campaign();
      reportNativeExits();
    }
    $("capture-place").replaceChildren(...PLACES.map(([v, label]) => h("option", { value: v }, t(label))));
    for (const sel of document.querySelectorAll(".category-select")) {
      const options = CATEGORIES.map(([v, label]) => h("option", { value: v }, t(label)));
      if (sel.dataset.any) options.unshift(h("option", { value: "" }, t("any")));
      sel.replaceChildren(...options);
      if (!sel.dataset.any) sel.value = "other";
    }
    $("mission-place").replaceChildren(...PLACES.filter(([v]) => !RESTRICTED.has(v)).map(([v, label]) => h("option", { value: v }, t(label))));
    for (const b of document.querySelectorAll("[data-tab]")) b.addEventListener("click", () => showTab(b.dataset.tab));
    document.querySelector('[data-tab="activity"]').addEventListener("click", () => setTimeout(markActivitySeen, 1500));

    // A second tap while a capture is still being sent would send the same observation again under a
    // new clientRef, so it is ignored until the first one is done.
    let capturing = false;
    // The last capture that got an error: sent again unchanged, it keeps its clientRef, so the server answers
    // with the one it may already hold instead of making a copy. An edited one gets a new clientRef, or the
    // server would answer with the earlier text and the edit would be lost.
    let unsentCapture = null;
    $("capture-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (capturing) return;
      capturing = true;
      const f = new FormData(ev.target);
      act(t("Capture"), async () => {
        try {
          return await captureFrom(ev.target, f);
        } finally {
          capturing = false;
        }
      });
    });
    /** Send the capture form's observation, or keep it on the device when there is no connection. */
    async function captureFrom(form, f) {
      const tags = String(f.get("tags") || "").split(",").map((s) => s.trim()).filter(Boolean);
      const wantsArea = f.get("shareArea") && !RESTRICTED.has(String(f.get("placeClass")));
      const area = wantsArea ? await roughPosition() : null;
      const body = {
        note: f.get("note"),
        placeLabel: f.get("placeLabel"),
        placeClass: f.get("placeClass"),
        mediaKind: "note",
        category: f.get("category"),
        ...(f.get("severity") ? { severity: Number(f.get("severity")) } : {}),
        ...(tags.length ? { tags } : {}),
        ...factsIfAny(captureFacts.read()),
      };
      // The position is left out of the comparison: it may read differently on a retry.
      const same = JSON.stringify([body, Boolean(wantsArea)]);
      if (!unsentCapture || unsentCapture.same !== same) unsentCapture = { same, clientRef: newRef() };
      const queued = await sendCapture({
        ...body,
        ...(area ? { area } : {}),
        clientRef: unsentCapture.clientRef,
        observedAt: new Date().toISOString(),
      });
      unsentCapture = null;
      form.reset();
      showCaptureFacts();
      if (queued) return t("No connection. The capture is kept on this device and goes out when you are back online.");
    }

    $("capture-form").elements.category.addEventListener("change", showCaptureFacts);
    $("template-save").addEventListener("click", () => {
      try {
        status(t("Saved template “{name}” on this device.",{ name: saveTemplate() }));
      } catch (e) {
        status(e.message, true);
      }
    });
    $("template-pick").addEventListener("change", (ev) => useTemplate(ev.target.value));
    $("template-delete").addEventListener("click", () => {
      const pick = $("template-pick").value;
      if (pick === "") return status(t("Pick a template to delete."), true);
      writeTemplates(readTemplates().filter((x) => x.name !== pick));
      renderTemplates();
    });
    $("market-filter").elements.category.addEventListener("change", showMarketFacts);

    window.addEventListener("online", () => { if (me) flushQueue(); });
    $("queue-send").addEventListener("click", () => {
      // A manual try also retries the ones the server turned down before (the reason may be fixed now).
      writeQueue(readQueue().map(({ error: _e, ...x }) => x));
      flushQueue();
    });

    $("import-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const form = ev.target;
      const f = new FormData(form);
      const errors = $("import-errors");
      act(t("Import"), async () => {
        const file = f.get("file");
        const text = file && file.size ? decodeImport(await file.arrayBuffer(), I18N.lang) : String(f.get("csv") || "");
        if (!text.trim()) throw new Error(t("Choose a file or paste CSV first."));
        if (text.length > 190_000) throw new Error(t("The file is too large; import at most 100 rows at a time."));
        let rows = null;
        if (/^\s*\[/.test(text)) {
          try {
            rows = JSON.parse(text);
          } catch {
            throw new Error(t("The file is not valid JSON."));
          }
        }
        const body = { refine: f.get("refine") === "on", ...(rows ? { rows } : { csv: text }) };
        const out = await api("/v1/captures/import", body);
        errors.replaceChildren(...out.errors.map((e) => h("li", { class: "item" }, t("Row {row}: {error}", { row: e.row, error: e.error }))));
        errors.hidden = !out.errors.length;
        if (!out.errors.length) form.reset();
        return t("Imported {n}, skipped {d} already there, {e} with problems.", { n: out.imported, d: out.duplicates.length, e: out.errors.length });
      });
    });

    // Posting holds the reward in escrow, so a second tap while the first post is under way is ignored
    // rather than posting (and paying for) the mission twice.
    let posting = false;
    // The last post that got no answer: sent again unchanged, it keeps its clientRef, so the server hands
    // back the mission it already made instead of holding a second reward.
    let unanswered = null;
    $("mission-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (posting) return;
      posting = true;
      const f = new FormData(ev.target);
      act(t("Post mission"), async () => {
        try {
          return await postMissionFrom(ev.target, f);
        } finally {
          posting = false;
        }
      });
    });
    /** Post the mission in the form: one copy, several copies or a repeating one. */
    async function postMissionFrom(form, f) {
      const days = f.get("deadlineDays");
      const questions = parseQuestions(f.get("questions"));
      const copies = Number(f.get("copies") || 1);
      const every = f.get("everyDays");
      const area = f.get("missionArea") ? await roughPosition() : null;
      const mission = {
        title: f.get("title"),
        brief: f.get("brief"),
        rewardCredits: Number(f.get("rewardCredits")),
        placeClass: f.get("placeClass"),
        ...(days ? { deadlineDays: Number(days) } : {}),
        ...(questions.length ? { questions } : {}),
        ...(copies > 1 ? { copies } : {}),
        ...(every ? { everyDays: Number(every), times: Number(f.get("times")) } : {}),
        ...(area ? { withinKm: Number(f.get("withinKm")) } : {}),
      };
      // The position is left out of the comparison: it can drift between two tries.
      const same = JSON.stringify(mission);
      if (!unanswered || unanswered.same !== same) unanswered = { same, clientRef: newRef() };
      await api("/v1/missions", { ...mission, ...(area ? { area } : {}), clientRef: unanswered.clientRef });
      unanswered = null;
      form.reset();
    }

    $("missions-near").addEventListener("change", (ev) => {
      if (!ev.target.checked) {
        missionHere = null;
        renderMissions();
        return;
      }
      roughPosition().then((here) => {
        // Unticked while the position was being found.
        if (!ev.target.checked) return;
        missionHere = here;
        renderMissions();
      }).catch((e) => {
        ev.target.checked = false;
        status(e.message, true);
      });
    });

    $("summary-check").addEventListener("click", () => showSummaryOffer().catch((e) => status(e.message, true)));

    $("market-filter").addEventListener("submit", (ev) => {
      ev.preventDefault();
      // A submitted search (never keystrokes): the query text and how many listings came back.
      const q = String(new FormData($("market-filter")).get("q") || "");
      const started = performance.now();
      renderMarket().then((n) => {
        if (!usage) return;
        if (usage.search) usage.search(q, n, "market");
        // How long the listings took to come back (the API round trip, pages included).
        if (usage.timing) usage.timing("api", performance.now() - started, "/v1/market");
      }).catch((e) => status(e.message, true));
    });
    // A tap on a listing row in the search results: only its position in the list is recorded, never its id.
    $("market").addEventListener("click", (ev) => {
      const row = ev.target && ev.target.closest ? ev.target.closest("li.item") : null;
      if (!row || !usage || !usage.searchClick) return;
      usage.searchClick(Array.prototype.indexOf.call($("market").children, row), "market");
    });

    $("purchases-csv").addEventListener("click", () => act(t("Download"), async () => {
      const token = window.CumulusID && window.CumulusID.token();
      if (!token) return signedOut();
      const res = await fetch("/v1/grants/export.csv", { headers: { authorization: `Bearer ${token}` } });
      if (res.status === 401) return signedOut();
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || t("Request failed ({status})", { status: res.status }));
      const url = URL.createObjectURL(await res.blob());
      const link = h("a", { href: url, download: "hrvst-purchases.csv" });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }));

    $("export").addEventListener("click", () => act(t("Download"), async () => {
      const data = await api("/v1/me/export");
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const link = h("a", { href: url, download: "hrvst-export.json" });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }));

    $("erase").addEventListener("click", () => {
      const typed = prompt(t('This cannot be undone. Type "erase" to erase your HRVST data.'));
      if (typed !== "erase") return;
      act(t("Erase"), async () => {
        const done = await api("/v1/me/erase", { confirm: "erase" });
        if (usage) usage.clear();
        writeQueue([]);
        writeTemplates([]);
        forgetSeen();
        return t("Erased {captures} captures and {packets} packets; {cancelled} missions cancelled, {released} given back.", { captures: done.captures, packets: done.packets, cancelled: done.missionsCancelled, released: done.missionsReleased });
      });
    });

    // STORE-LAUNCH-RULES §2: an in-app account deletion. It erases the HRVST data (same as above), then
    // signs the person out. Closing the Cumulus ID itself is done in the issuer's account settings; this
    // app has no issuer endpoint for that, so the message says so instead of pretending it happened.
    $("delete-account").addEventListener("click", () => {
      const typed = prompt(t('This erases your HRVST data and signs you out. Type "delete" to delete your account.'));
      if (typed !== "delete") return;
      deleteAccount();
    });
    /** Not run through act(): signing out leaves nothing to reload, and the confirmation has to outlive the page. */
    async function deleteAccount() {
      status(`${t("Delete account")}…`);
      try {
        await api("/v1/me/erase", { confirm: "erase" });
      } catch (e) {
        status(`${t("Delete account")}: ${e.message}`, true);
        return;
      }
      if (usage) usage.clear();
      writeQueue([]);
      writeTemplates([]);
      forgetSeen();
      // Signing out goes to the Cumulus ID service and back, so the next load of this tab says what happened.
      try { sessionStorage.setItem(DELETED_KEY, "1"); } catch { /* storage blocked: said on this page only */ }
      try {
        signedOut();
      } catch {
        // signedOut() always throws to stop its caller; here the sign-out is what was asked for.
      }
      showDeletedNote();
    }

    const signedIn = (profile) => {
      const next = profile && profile.cid ? profile.cid : null;
      if (next === me && board) return;
      me = next;
      board = null;
      if (me) $("deleted-note").hidden = true;
      $("signed-out").hidden = !!me;
      $("signed-in").hidden = !me;
      if (me) load();
    };
    // Back from signing out after an account deletion: say so once.
    try {
      if (sessionStorage.getItem(DELETED_KEY)) {
        sessionStorage.removeItem(DELETED_KEY);
        showDeletedNote();
      }
    } catch { /* storage blocked */ }
    window.addEventListener("cumulus-id", (ev) => signedIn(ev.detail));
    // The button script runs first and may already have announced who is signed in.
    if (window.CumulusID) signedIn(window.CumulusID.profile());
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setup);
  else setup();
})();
