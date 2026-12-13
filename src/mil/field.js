(function () {
  var tokenEl = document.getElementById("token");
  var statusEl = document.getElementById("status");
  var listEl = document.getElementById("list");
  var form = document.getElementById("report");
  var KEY = "hrvst-mil-token";

  function say(text) {
    statusEl.textContent = text;
  }

  function token() {
    return tokenEl.value.trim();
  }

  function authHeaders() {
    return { authorization: "Bearer " + token(), "content-type": "application/json" };
  }

  function ref() {
    var bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    var hex = "";
    for (var i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
    return "web" + hex;
  }

  function line(parent, text, className) {
    var p = document.createElement(className === "meta" ? "p" : "div");
    if (className) p.className = className;
    p.textContent = text;
    parent.appendChild(p);
  }

  async function api(path, options) {
    var res = await fetch(path, options);
    var type = res.headers.get("content-type") || "";
    var body = type.indexOf("json") >= 0 ? await res.json() : null;
    if (!res.ok) throw new Error((body && body.error) || ("Request failed (" + res.status + ")"));
    return body;
  }

  async function load() {
    listEl.replaceChildren();
    if (!token()) return;
    var data = await api("/v1/mil/observations", { headers: authHeaders() });
    var rows = data.observations || [];
    if (!rows.length) {
      line(listEl, "None yet.", "meta");
      return;
    }
    rows.slice().reverse().forEach(function (obs) {
      var li = document.createElement("li");
      line(li, obs.rawClass + " · " + obs.status);
      line(li, obs.lat + ", " + obs.lon + (obs.note ? " · " + obs.note : ""), "meta");
      var actions = document.createElement("div");
      actions.className = "actions";
      if (obs.status === "held") {
        actions.appendChild(button("Release", function () { return act(obs.id, "release"); }));
      } else {
        actions.appendChild(button("Hold", function () { return act(obs.id, "hold"); }));
      }
      actions.appendChild(button("Delete", function () { return remove(obs.id); }));
      li.appendChild(actions);
      listEl.appendChild(li);
    });
  }

  function button(label, onClick) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "act";
    b.textContent = label;
    b.addEventListener("click", function () {
      onClick().catch(function (err) { say(err.message); });
    });
    return b;
  }

  function act(id, name) {
    return api("/v1/mil/observations/" + id + "/" + name, { method: "POST", headers: authHeaders(), body: "{}" })
      .then(function () { say(name === "release" ? "Released to ARGUS." : "Held back."); return load(); });
  }

  function remove(id) {
    return api("/v1/mil/observations/" + id, { method: "DELETE", headers: authHeaders() })
      .then(function () { say("Deleted."); return load(); });
  }

  tokenEl.value = sessionStorage.getItem(KEY) || "";
  tokenEl.addEventListener("change", function () {
    sessionStorage.setItem(KEY, token());
    load().catch(function (err) { say(err.message); });
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (!token()) { say("Enter an access token first."); return; }
    var body = {
      class: document.getElementById("cls").value,
      lat: Number(document.getElementById("lat").value),
      lon: Number(document.getElementById("lon").value),
      note: document.getElementById("note").value,
      callsign: document.getElementById("callsign").value,
      clientRef: ref(),
    };
    var release = document.getElementById("release").checked;
    api("/v1/mil/observations", { method: "POST", headers: authHeaders(), body: JSON.stringify(body) })
      .then(function (saved) {
        if (!release) return saved;
        return api("/v1/mil/observations/" + saved.observation.id + "/release", { method: "POST", headers: authHeaders(), body: "{}" });
      })
      .then(function () {
        say(release ? "Saved and released to ARGUS." : "Saved. It is not on the feed yet.");
        form.reset();
        document.getElementById("cls").value = body.class;
        return load();
      })
      .catch(function (err) { say(err.message); });
  });

  if (token()) load().catch(function (err) { say(err.message); });
})();
