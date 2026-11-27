"use strict";

const $ = id => document.getElementById(id);
const tbody = $("results").querySelector("tbody");

let current = { query: "", total: null, shown: 0, nextOffset: 0, token: 0 };

bindIndexState({ button: $("new-btn"), label: $("state"), details: $("details") });

function cell(cls, text, title) {
  const td = document.createElement("td");
  td.className = cls;
  td.textContent = text || "";
  td.title = title || text || "";
  return td;
}

function actionButton(label, title, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.title = title;
  b.addEventListener("click", ev => {
    ev.stopPropagation();
    onClick();
  });
  return b;
}

function folderLabel(m) {
  const path = m.folderPath || m.folderName || "";
  return m.account ? `${m.account} › ${path.replace(/^\//, "")}` : path;
}

function rowForMessage(m) {
  const tr = document.createElement("tr");
  if (m.read === false) tr.classList.add("unread");
  tr.append(
    cell("c-flag", m.flagged ? "★" : ""),
    cell("c-subject", m.subject || "(sans sujet)"),
    cell("c-author", m.author),
    cell("c-date", formatDate(m.date)),
    cell("c-folder", folderLabel(m)),
  );
  const actions = document.createElement("td");
  actions.className = "c-actions";
  actions.append(
    actionButton("Dossier", "Afficher dans son dossier",
                 () => sendBg({ type: "show-in-folder", messageId: m.id }).catch(showError)),
    actionButton("Fil", "Rechercher tout le fil avec notmuch",
                 () => startSearch(threadQuery(m.headerMessageId))),
  );
  tr.append(actions);
  tr.addEventListener("click", () =>
    sendBg({ type: "open-message", messageId: m.id }).catch(showError));
  return tr;
}

function rowForMissing(r) {
  const tr = document.createElement("tr");
  tr.className = "missing";
  const td = cell("c-subject", "Absent de Thunderbird : <" + r.headerMessageId + ">",
                  r.error || "notmuch connaît ce message, mais Thunderbird ne le trouve dans aucun dossier");
  td.colSpan = 6;
  tr.append(td);
  return tr;
}

function showError(err) {
  $("error").textContent = err && err.message ? err.message : String(err);
  $("error").hidden = false;
}

function updateSummary() {
  const { total, shown, query } = current;
  if (!query) {
    $("summary").textContent = "";
    return;
  }
  $("summary").textContent = total == null
    ? `${shown} message(s) affiché(s)`
    : `${total} message(s) trouvé(s) par notmuch — ${shown} affiché(s)`;
  $("more-wrap").hidden = !(total != null && current.nextOffset < total);
}

async function loadPage(offset) {
  const token = current.token;
  $("more").disabled = true;
  try {
    const res = await sendBg({ type: "search", query: current.query, offset });
    if (token !== current.token) return;        // une autre recherche a démarré
    if (offset === 0) current.total = res.total;
    for (const r of res.results) {
      if (r.messages.length === 0) {
        tbody.append(rowForMissing(r));
      } else {
        for (const m of r.messages) tbody.append(rowForMessage(m));
      }
    }
    current.shown += res.results.length;
    current.nextOffset = offset + res.results.length;
    $("results").hidden = current.shown === 0;
    $("empty").hidden = current.shown !== 0;
    updateSummary();
  } catch (err) {
    if (token === current.token) {
      showError(err);
      $("summary").textContent = "";
    }
  } finally {
    $("more").disabled = false;
  }
}

async function startSearch(query) {
  query = (query || "").trim();
  $("query").value = query;
  if (location.hash.slice(1) !== encodeURIComponent(query)) {
    history.replaceState(null, "", query ? "#" + encodeURIComponent(query) : "#");
  }
  current = { query, total: null, shown: 0, nextOffset: 0, token: current.token + 1 };
  tbody.replaceChildren();
  $("error").hidden = true;
  $("empty").hidden = true;
  $("results").hidden = true;
  $("more-wrap").hidden = true;
  if (!query) {
    updateSummary();
    return;
  }
  document.title = "notmuch : " + query;
  $("summary").textContent = "Recherche…";
  sendBg({ type: "remember", query }).then(() => fillHistory($("history")));
  await loadPage(0);
}

$("search-form").addEventListener("submit", ev => {
  ev.preventDefault();
  startSearch($("query").value);
});

$("more").addEventListener("click", () => loadPage(current.nextOffset));

$("sort").addEventListener("change", async () => {
  await saveSettings({ sort: $("sort").value });
  if (current.query) startSearch(current.query);
});

browser.runtime.onMessage.addListener(msg => {
  if (msg && msg.type === "run-search") startSearch(msg.query);
});

window.addEventListener("hashchange", () => {
  const q = decodeURIComponent(location.hash.slice(1));
  if (q !== current.query) startSearch(q);
});

(async () => {
  const s = await getSettings();
  $("sort").value = s.sort;
  fillHistory($("history"));
  const q = decodeURIComponent(location.hash.slice(1));
  if (q) startSearch(q);
})();
