"use strict";

const $ = id => document.getElementById(id);
const tbody = $("results").querySelector("tbody");
const COLUMNS = 6;

/* État de la recherche affichée. */
let current = newState("", "messages");
/* Clé de sélection -> élément (message ou fil). « m:<id> » ou « t:<fil> ». */
const selection = new Map();

function newState(query, view, token = 0) {
  return { query, view, total: null, shown: 0, nextOffset: 0, token, commands: [] };
}

bindIndexState({ button: $("new-btn"), label: $("state"), details: $("details") });

/* ------------------------------------------------------------------ */
/* Petits éléments                                                     */
/* ------------------------------------------------------------------ */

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

function tagChip(tag, onRemove) {
  const span = document.createElement("span");
  span.className = "tag";
  span.textContent = tag;
  if (onRemove) {
    const x = document.createElement("button");
    x.type = "button";
    x.className = "tag-remove";
    x.textContent = "×";
    x.title = `Retirer le tag « ${tag} »`;
    x.addEventListener("click", ev => { ev.stopPropagation(); onRemove(tag); });
    span.append(x);
  }
  return span;
}

/* Sujet suivi des tags. item.tags est la référence à jour. */
function renderSubject(td, item, prefix = "") {
  td.replaceChildren(document.createTextNode(prefix + (item.subject || "(sans sujet)")));
  for (const t of item.tags || []) td.append(tagChip(t));
  td.title = (item.subject || "") +
    (item.tags && item.tags.length ? "\nTags : " + item.tags.join(", ") : "");
}

function checkbox(key, item) {
  const td = document.createElement("td");
  td.className = "c-check";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = selection.has(key);
  box.addEventListener("click", ev => ev.stopPropagation());
  box.addEventListener("change", () => {
    if (box.checked) selection.set(key, item); else selection.delete(key);
    updateBulk();
  });
  td.append(box);
  return td;
}

/* Ligne placée sous un résultat (avertissement, éditeur de tags…). */
function subRow(tr, cls) {
  let next = tr.nextElementSibling;
  while (next && next.classList.contains("sub") && next.dataset.owner === tr.dataset.key) {
    if (next.classList.contains(cls)) next.remove();
    next = next.nextElementSibling;
  }
  const row = document.createElement("tr");
  row.className = "sub " + cls;
  row.dataset.owner = tr.dataset.key;
  if (tr.classList.contains("child")) row.classList.add("child");
  if (tr.dataset.parent) row.dataset.parent = tr.dataset.parent;   // suit le fil
  const td = document.createElement("td");
  td.colSpan = COLUMNS;
  row.append(td);
  tr.after(row);
  return td;
}

function removeSubRows(tr, cls) {
  for (const row of [...tbody.querySelectorAll(`tr.sub.${cls}`)]) {
    if (row.dataset.owner === tr.dataset.key) row.remove();
  }
}

function notice(tr, text, retry) {
  const td = subRow(tr, "notice");
  td.textContent = text;
  if (retry) {
    td.append(actionButton("Chercher dans tous les dossiers",
      "Parcourt tous les dossiers de Thunderbird : peut être long sur une grosse boîte",
      () => { td.parentElement.remove(); retry(); }));
  }
}

function showError(err) {
  $("error").textContent = err && err.message ? err.message : String(err);
  $("error").hidden = false;
}

/* ------------------------------------------------------------------ */
/* Commandes notmuch affichées                                         */
/* ------------------------------------------------------------------ */

function addCommands(commands, reset = false) {
  if (reset) current.commands = [];
  current.commands.push(...(commands || []));
  current.commands = current.commands.slice(-12);
  const pre = $("commands");
  pre.textContent = current.commands.map(c => "$ " + c).join("\n");
  pre.hidden = !pre.textContent;
}

/* ------------------------------------------------------------------ */
/* Tags                                                                */
/* ------------------------------------------------------------------ */

async function loadAllTags() {
  try {
    const tags = await sendBg({ type: "all-tags" });
    $("all-tags").replaceChildren(...tags.map(t => {
      const o = document.createElement("option");
      o.value = t;
      return o;
    }));
  } catch (e) { /* l'autocomplétion est facultative */ }
}

/* Applique une modification de tags et met à jour l'affichage.
 * targets : liste d'éléments { kind: "message"|"thread", item }. */
async function changeTags(targets, add, remove) {
  if (!targets.length || (!add.length && !remove.length)) return;
  const ids = targets.filter(t => t.kind === "message").map(t => t.item.id);
  const threads = targets.filter(t => t.kind === "thread").map(t => t.item.thread);
  const res = await sendBg({ type: "tag", ids, threads, add, remove });
  addCommands(res.commands);
  for (const [id, tags] of Object.entries(res.messages || {})) updateTags("m:" + id, tags);
  for (const [tid, tags] of Object.entries(res.threads || {})) updateTags("t:" + tid, tags);
  // Les messages dépliés d'un fil modifié ont aussi changé.
  for (const tid of threads) refreshThreadChildren(tid);
  if (add.length) loadAllTags();
}

/* Met à jour les tags d'un élément partout où il est affiché. */
function updateTags(key, tags) {
  for (const tr of tbody.querySelectorAll("tr.result")) {
    if (tr.dataset.key !== key) continue;
    tr._item.tags = tags;
    tr._render();
    if (tr._editor) tr._editor();
  }
}

function openTagEditor(tr, kind) {
  if (tr._editor) {
    removeSubRows(tr, "tag-editor");
    tr._editor = null;
    return;
  }
  const td = subRow(tr, "tag-editor");
  const chips = document.createElement("span");
  const form = document.createElement("form");
  const input = document.createElement("input");
  input.setAttribute("list", "all-tags");
  input.autocomplete = "off";
  input.placeholder = "nouveau-tag (ou +a -b)";
  const add = document.createElement("button");
  add.type = "submit";
  add.textContent = "Ajouter";
  const close = actionButton("Fermer", "Fermer l'éditeur de tags", () => openTagEditor(tr, kind));
  const status = document.createElement("span");
  status.className = "error";
  form.append(input, add, close, status);
  td.append(document.createTextNode(kind === "thread" ? "Tags du fil : " : "Tags : "), chips, form);

  const run = async (addTags, removeTags) => {
    status.textContent = "";
    form.querySelectorAll("button, input").forEach(e => { e.disabled = true; });
    try {
      await changeTags([{ kind, item: tr._item }], addTags, removeTags);
    } catch (err) {
      status.textContent = err.message || String(err);
    } finally {
      form.querySelectorAll("button, input").forEach(e => { e.disabled = false; });
      input.focus();
    }
  };

  tr._editor = () => {
    chips.replaceChildren(...(tr._item.tags || []).map(t => tagChip(t, tag => run([], [tag]))));
  };
  tr._editor();

  form.addEventListener("submit", ev => {
    ev.preventDefault();
    const { add: a, remove: r } = parseTagEdit(input.value);
    input.value = "";
    run(a, r);
  });
  input.addEventListener("keydown", ev => {
    if (ev.key === "Escape") openTagEditor(tr, kind);
  });
  input.focus();
}

/* ------------------------------------------------------------------ */
/* Sélection et modification groupée                                   */
/* ------------------------------------------------------------------ */

function updateBulk() {
  $("bulk").hidden = selection.size === 0;
  $("bulk-count").textContent = selection.size === 1
    ? "1 élément sélectionné"
    : `${selection.size} éléments sélectionnés`;
  const boxes = [...tbody.querySelectorAll("tr.result:not(.child) .c-check input")];
  $("check-all").checked = boxes.length > 0 && boxes.every(b => b.checked);
}

$("check-all").addEventListener("change", () => {
  const on = $("check-all").checked;
  for (const tr of tbody.querySelectorAll("tr.result:not(.child)")) {
    const box = tr.querySelector(".c-check input");
    if (box.checked !== on) {
      box.checked = on;
      box.dispatchEvent(new Event("change"));
    }
  }
});

$("bulk-clear").addEventListener("click", () => {
  selection.clear();
  tbody.querySelectorAll(".c-check input").forEach(b => { b.checked = false; });
  updateBulk();
});

$("bulk").addEventListener("submit", async ev => {
  ev.preventDefault();
  const { add, remove } = parseTagEdit($("bulk-tags").value);
  if (!add.length && !remove.length) return;
  const targets = [...selection.entries()].map(([key, item]) =>
    ({ kind: key.startsWith("t:") ? "thread" : "message", item }));
  const buttons = $("bulk").querySelectorAll("button, input");
  buttons.forEach(b => { b.disabled = true; });
  try {
    await changeTags(targets, add, remove);
    $("bulk-tags").value = "";
  } catch (err) {
    showError(err);
  } finally {
    buttons.forEach(b => { b.disabled = false; });
  }
});

/* ------------------------------------------------------------------ */
/* Lignes de résultats                                                 */
/* ------------------------------------------------------------------ */

/* Retrouve le message dans Thunderbird puis l'ouvre ou l'affiche dans
 * son dossier (voir background.js : jamais de parcours global implicite). */
async function act(tr, m, type, everywhere = false) {
  if (tr.classList.contains("busy")) return;
  tr.classList.add("busy");
  try {
    const r = await sendBg({ type, headerMessageId: m.id, folders: m.folders, everywhere });
    if (r && r.notFound) {
      notice(tr, r.error + (m.folders.length ? " (notmuch : " + m.folders.join(", ") + ")" : ""),
             everywhere ? null : () => act(tr, m, type, true));
    } else {
      removeSubRows(tr, "notice");
    }
  } catch (err) {
    notice(tr, err.message || String(err));
  } finally {
    tr.classList.remove("busy");
  }
}

function rowForMessage(m, { child = false } = {}) {
  const tr = document.createElement("tr");
  tr.className = "result" + (child ? " child" : "");
  tr.dataset.key = "m:" + m.id;
  tr._item = m;
  const subject = cell("c-subject", "");
  tr._render = () => renderSubject(subject, m);
  tr._render();
  const labels = m.folderLabels && m.folderLabels.length ? m.folderLabels : m.folders || [];
  tr.append(
    child ? cell("c-check", "") : checkbox(tr.dataset.key, m),
    subject,
    cell("c-author", m.from),
    cell("c-date", formatDate(m.date)),
    cell("c-folder", labels.join(" ; ")),
  );
  const actions = document.createElement("td");
  actions.className = "c-actions";
  actions.append(
    actionButton("Dossier", "Afficher dans son dossier", () => act(tr, m, "show-in-folder")),
    actionButton("Tags", "Modifier les tags notmuch", () => openTagEditor(tr, "message")),
  );
  if (!child) {
    actions.append(actionButton("Fil", "Rechercher tout le fil avec notmuch",
                                () => startSearch(threadQuery(m.id))));
  }
  tr.append(actions);
  tr.addEventListener("click", () => act(tr, m, "open-message"));
  return tr;
}

function rowForThread(t) {
  const tr = document.createElement("tr");
  tr.className = "result thread";
  tr.dataset.key = "t:" + t.thread;
  tr._item = t;
  const subject = cell("c-subject", "");
  const toggle = document.createElement("span");
  toggle.className = "toggle";
  tr._render = () => {
    renderSubject(subject, t);
    toggle.textContent = tr.classList.contains("open") ? "▾ " : "▸ ";
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = t.matched === t.total ? ` (${t.total})` : ` (${t.matched}/${t.total})`;
    count.title = `${t.matched} message(s) correspondant(s) sur ${t.total} dans le fil`;
    subject.prepend(toggle);
    subject.insertBefore(count, subject.childNodes[2] || null);
  };
  tr._render();
  tr.append(
    checkbox(tr.dataset.key, t),
    subject,
    cell("c-author", t.authors),
    cell("c-date", formatDate(t.date)),
    cell("c-folder", ""),
  );
  const actions = document.createElement("td");
  actions.className = "c-actions";
  actions.append(
    actionButton("Tags", "Modifier les tags de tous les messages du fil",
                 () => openTagEditor(tr, "thread")),
  );
  tr.append(actions);
  tr.addEventListener("click", () => toggleThread(tr));
  return tr;
}

/* Lignes (filles ou sous-lignes) rattachées à un fil, dans l'ordre. */
function childRows(tr) {
  const rows = [];
  let next = tr.nextElementSibling;
  while (next && (next.dataset.parent === tr.dataset.key ||
                  (next.classList.contains("sub") && next.dataset.owner === tr.dataset.key))) {
    rows.push(next);
    next = next.nextElementSibling;
  }
  return rows;
}

async function toggleThread(tr) {
  if (tr.classList.contains("busy")) return;
  const children = childRows(tr).filter(r => r.dataset.parent === tr.dataset.key);
  if (tr.classList.contains("open")) {
    // Replie : retire les messages et leurs sous-lignes (même data-parent).
    for (const c of children) c.remove();
    tr.classList.remove("open");
    tr._render();
    return;
  }
  tr.classList.add("busy");
  try {
    const res = await sendBg({ type: "thread-messages", thread: tr._item.thread });
    addCommands(res.commands);
    // Après les sous-lignes du fil (éditeur de tags…)
    let anchor = tr;
    while (anchor.nextElementSibling && anchor.nextElementSibling.classList.contains("sub") &&
           anchor.nextElementSibling.dataset.owner === tr.dataset.key) {
      anchor = anchor.nextElementSibling;
    }
    for (const m of res.messages) {
      const row = rowForMessage(m, { child: true });
      row.dataset.parent = tr.dataset.key;
      anchor.after(row);
      anchor = row;
    }
    tr.classList.add("open");
    tr._render();
  } catch (err) {
    notice(tr, err.message || String(err));
  } finally {
    tr.classList.remove("busy");
  }
}

/* Après un changement de tags sur un fil déplié : recharge ses messages. */
async function refreshThreadChildren(tid) {
  const tr = [...tbody.querySelectorAll("tr.result.thread")]
    .find(r => r.dataset.key === "t:" + tid);
  if (!tr || !tr.classList.contains("open")) return;
  try {
    const res = await sendBg({ type: "thread-messages", thread: tid });
    for (const m of res.messages) updateTags("m:" + m.id, m.tags);
  } catch (e) { /* affichage seulement */ }
}

/* ------------------------------------------------------------------ */
/* Recherche                                                           */
/* ------------------------------------------------------------------ */

function updateSummary() {
  const { total, shown, query, view } = current;
  if (!query) {
    $("summary").textContent = "";
    return;
  }
  const unit = view === "threads" ? "fil(s)" : "message(s)";
  $("summary").textContent = total == null
    ? `${shown} ${unit} affiché(s)`
    : `${total} ${unit} trouvé(s) — ${shown} affiché(s)`;
  $("more-wrap").hidden = !(total != null && current.nextOffset < total);
}

async function loadPage(offset) {
  const token = current.token;
  $("more").disabled = true;
  try {
    const res = await sendBg({ type: "search", query: current.query, offset, view: current.view });
    if (token !== current.token) return;        // une autre recherche a démarré
    if (offset === 0) current.total = res.total;
    addCommands(res.commands, offset === 0);
    const items = res.view === "threads" ? res.threads : res.messages;
    for (const item of items) {
      tbody.append(res.view === "threads" ? rowForThread(item) : rowForMessage(item));
    }
    current.shown += items.length;
    current.nextOffset = offset + items.length;
    $("results").hidden = current.shown === 0;
    $("empty").hidden = current.shown !== 0;
    updateSummary();
    updateBulk();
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
  const view = $("view").value === "threads" ? "threads" : "messages";
  current = newState(query, view, current.token + 1);
  selection.clear();
  tbody.replaceChildren();
  $("h-author").textContent = view === "threads" ? "Auteurs" : "Expéditeur";
  $("h-folder").textContent = view === "threads" ? "" : "Dossier";
  $("error").hidden = true;
  $("empty").hidden = true;
  $("results").hidden = true;
  $("more-wrap").hidden = true;
  $("commands").hidden = true;
  updateBulk();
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

$("view").addEventListener("change", async () => {
  await saveSettings({ view: $("view").value });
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
  $("view").value = s.view;
  fillHistory($("history"));
  loadAllTags();
  const q = decodeURIComponent(location.hash.slice(1));
  if (q) startSearch(q);
})();
