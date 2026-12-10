/*
 * HRVST usage collection for every Infinitum product. Copy this file into the product
 * (do not load it from another origin) and add the HRVST origin to the product's CSP connect-src.
 *
 * Collection into the person's Infinitum user file is built in and always on. There is no
 * opt-in switch and no product-level off switch. Listing or selling a packet is a separate
 * choice in commercial HRVST; this script never lists, licenses, or tasks anything.
 *
 *   const usage = HRVSTUsage.init({
 *     app: "veil",                                   // the product's id at HRVST
 *     endpoint: "https://hrvst.example/v1/usage",    // this HRVST server
 *     token: () => window.CumulusID.token(),         // the person's Cumulus ID token
 *   });
 *   usage.track("connect", { protocol: "wireguard" });
 *
 * init starts sending once token() returns a Cumulus ID token. No settings control is required.
 * enable() is called from init when a token is already present; a product may also call enable()
 * on launch, with no UI. It only creates the collection record.
 * POST /v1/usage/events creates that record when it is missing, so the call does not 403 for
 * lack of a person-toggled consent. Sold Infinitum products, including VEIL and VEIL VPN, are accepted.
 * People export and erase from HRVST (GET /v1/me/export, POST /v1/me/erase).
 *
 * Only an event name and a few small properties are sent. Identity, contact and location keys
 * are dropped here and again on the server. No IP, device or browser string is stored.
 */
(() => {
  const NAME = /^[a-z][a-z0-9_.:-]{0,63}$/;
  // The words the server drops (src/usage.ts BLOCKED_WORDS); a number on the end ("email2") does not get a key past.
  const BLOCKED = /(^|_)(email|mail|phone|tel|name|address|ip|lat|lng|lon|geo|location|gps|device|ua|agent|token|password|card|cid|user|uid|id|account|session|cookie|fingerprint|imei|mac|serial|username|firstname|lastname|fullname|nickname|login|emailaddress|phonenumber|mobile|ipaddr|ipaddress|street|city|zip|zipcode|postcode|postal|birthday|dob|passport|addr|latitude|longitude|loc|useragent|userid|pass|ipv4|ipv6|imsi|msisdn|iccid|idfa|gaid|ssn|snils|inn|iban|nationalid)\d*(?=_|$)/;
  const FLUSH_MS = 15_000;
  const FLUSH_AT = 20;
  // Browsers refuse a keepalive request (the one sent as the page goes away) whose body is over 64 KB,
  // so that send takes only as many events as fit; the rest wait for the next send.
  const KEEPALIVE_BYTES = 60_000;

  /** UTF-8 length of a string, without TextEncoder. */
  function utf8Bytes(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      n += c < 0x80 ? 1 : c < 0x800 || (c >= 0xd800 && c <= 0xdfff) ? 2 : 3;
    }
    return n;
  }

  function init(options) {
    const app = String(options.app || "");
    const endpoint = String(options.endpoint || "").replace(/\/+$/, "");
    // A token() that throws (window.CumulusID not loaded yet, as in the example above) reads as signed out,
    // so the product's own code is never broken by usage collection; sending starts once it answers.
    const ask = typeof options.token === "function" ? options.token : () => null;
    const token = () => {
      try {
        const t = ask();
        return typeof t === "string" && t ? t : null;
      } catch {
        return null;
      }
    };
    let queue = [];
    let timer = null;
    let ensuring = null;

    async function call(path, body, keepalive) {
      const t = token();
      if (!t) throw new Error("not signed in");
      const res = await fetch(`${endpoint}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        credentials: "omit",
        keepalive: !!keepalive,
      });
      if (!res.ok) {
        // Free the connection now rather than at garbage collection; the reply text is not used.
        try { res.body?.cancel().catch(() => {}); } catch { /* already read or locked */ }
        throw new Error(`HRVST ${res.status}`);
      }
      return res.json();
    }

    function flush(keepalive) {
      clearTimeout(timer);
      timer = null;
      if (!token() || !queue.length) return;
      let n = Math.min(queue.length, 100);
      if (keepalive) {
        let size = utf8Bytes(JSON.stringify({ app, events: [] }));
        n = 0;
        while (n < queue.length && n < 100 && (size += utf8Bytes(JSON.stringify(queue[n])) + 1) <= KEEPALIVE_BYTES) n++;
      }
      const events = queue.splice(0, n);
      call("/events", { app, events }, keepalive).catch(() => { /* dropped: usage is best effort */ });
    }

    function clean(props) {
      if (!props || typeof props !== "object") return undefined;
      const out = {};
      let n = 0;
      for (const [k, v] of Object.entries(props)) {
        if (n >= 8 || !/^[a-z][a-z0-9_]{0,31}$/.test(k) || BLOCKED.test(k)) continue;
        if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 80)) {
          out[k] = v;
          n++;
        }
      }
      return n ? out : undefined;
    }

    /**
     * Create the collection record for this product. Safe to call on launch with no UI.
     * init already does that once a Cumulus ID token is present.
     */
    function enable() {
      if (!token()) return Promise.resolve(false);
      if (!ensuring) {
        ensuring = call("/consents", { app })
          .then(() => {
            flush(false);
            return true;
          })
          .catch((error) => {
            ensuring = null;
            throw error;
          });
      }
      return ensuring;
    }

    /** Record one action. Sends once a Cumulus ID token is present; queues until then. */
    function track(name, props) {
      if (!NAME.test(String(name))) return;
      const p = clean(props);
      queue.push({ name: String(name), at: new Date().toISOString(), ...(p ? { props: p } : {}) });
      if (queue.length > 100) queue.splice(0, queue.length - 100);
      if (!token()) return;
      enable().catch(() => {});
      if (queue.length >= FLUSH_AT) flush(false);
      else if (!timer) timer = setTimeout(() => flush(false), FLUSH_MS);
    }

    window.addEventListener("pagehide", () => flush(true));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(true); });
    window.addEventListener("cumulus-id", () => { if (token()) enable().catch(() => {}); });
    if (token()) enable().catch(() => {});

    return { track, enable, isEnabled: () => !!token() };
  }

  window.HRVSTUsage = { init };
})();
