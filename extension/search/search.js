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

/* notmuch marque « unread » à l'indexation ; ce tag ne suit pas l'état
 * de lecture dans Thunderbird, on ne le met donc pas en valeur. */
function subjectCell(m) {
  const td = cell("c-subject", m.subject || "(sans sujet)");
  for (const t of m.tags || []) {
    const span = document.createElement("span");
    span.className = "tag";
    span.textContent = t;
    td.append(span);
  }
  td.title = (m.subject || "") + (m.tags && m.tags.length ? "\nTags : " + m.tags.join(", ") : "");
  return td;
}

/* Ligne d'avertissement placée sous un résultat. */
function notice(tr, text, retry) {
  let next = tr.nextElementSibling;
  if (next && next.classList.contains("notice")) next.remove();
  const row = document.createElement("tr");
  row.className = "notice";
  const td = document.createElement("td");
  td.colSpan = 5;
  td.textContent = text;
  if (retry) {
    td.append(actionButton("Chercher dans tous les dossiers",
      "Parcourt tous les dossiers de Thunderbird : peut être long sur une grosse boîte",
      () => { row.remove(); retry(); }));
  }
  row.append(td);
  tr.after(row);
}

/* Demande au script d'arrière-plan de retrouver le message dans
 * Thunderbird puis de l'ouvrir ou de l'afficher dans son dossier. */
async function act(tr, m, type, everywhere = false) {
  if (tr.classList.contains("busy")) return;
  tr.classList.add("busy");
  try {
    const r = await sendBg({ type, headerMessageId: m.id, folders: m.folders, everywhere });
    if (r && r.notFound) {
      notice(tr, r.error + (m.folders.length ? " (notmuch : " + m.folders.join(", ") + ")" : ""),
             everywhere ? null : () => act(tr, m, type, true));
    } else {
      const next = tr.nextElementSibling;
      if (next && next.classList.contains("notice")) next.remove();
    }
  } catch (err) {
    notice(tr, err.message || String(err));
  } finally {
    tr.classList.remove("busy");
  }
}

function rowForMessage(m) {
  const tr = document.createElement("tr");
  const labels = m.folderLabels && m.folderLabels.length ? m.folderLabels : m.folders || [];
  tr.append(
    subjectCell(m),
    cell("c-author", m.from),
    cell("c-date", formatDate(m.date)),
    cell("c-folder", labels.join(" ; ")),
  );
  const actions = document.createElement("td");
  actions.className = "c-actions";
  actions.append(
    actionButton("Dossier", "Afficher dans son dossier",
                 () => act(tr, m, "show-in-folder")),
    actionButton("Fil", "Rechercher tout le fil avec notmuch",
                 () => startSearch(threadQuery(m.id))),
  );
  tr.append(actions);
  tr.addEventListener("click", () => act(tr, m, "open-message"));
  return tr;
}

function showError(err) {
  $("error").textContent = err && err.message ? err.message : String(err);
  $("error").hidden = false;
}

function showCommands(commands) {
  const pre = $("commands");
  pre.textContent = (commands || []).map(c => "$ " + c).join("\n");
  pre.hidden = !pre.textContent;
}

function updateSummary() {
  const { total, shown, query } = current;
  if (!query) {
    $("summary").textContent = "";
    return;
  }
  $("summary").textContent = total == null
    ? `${shown} message(s) affiché(s)`
    : `${total} message(s) trouvé(s) — ${shown} affiché(s)`;
  $("more-wrap").hidden = !(total != null && current.nextOffset < total);
}

async function loadPage(offset) {
  const token = current.token;
  $("more").disabled = true;
  try {
    const res = await sendBg({ type: "search", query: current.query, offset });
    if (token !== current.token) return;        // une autre recherche a démarré
    if (offset === 0) current.total = res.total;
    showCommands(res.commands);
    for (const m of res.messages) tbody.append(rowForMessage(m));
    current.shown += res.messages.length;
    current.nextOffset = offset + res.messages.length;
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
  $("commands").hidden = true;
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
