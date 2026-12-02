/* Script d'arrière-plan (persistant, Manifest V2).
 *
 * - dialogue avec l'hôte natif (notmuch new / search) ;
 * - relance « notmuch new » à l'arrivée du courrier ou périodiquement ;
 * - fait correspondre les Message-ID renvoyés par notmuch aux messages
 *   de Thunderbird ;
 * - ouvre la page de résultats, le message, ou son dossier.
 */
"use strict";

const SEARCH_PAGE = browser.runtime.getURL("search/search.html");

/* ------------------------------------------------------------------ */
/* Hôte natif                                                          */
/* ------------------------------------------------------------------ */

async function callHost(request) {
  let response;
  try {
    response = await browser.runtime.sendNativeMessage(NATIVE_HOST, request);
  } catch (e) {
    throw new Error(
      "Impossible de joindre l'hôte natif « " + NATIVE_HOST + " ». " +
      "Lancez host/install.sh puis redémarrez Thunderbird. (" + e.message + ")");
  }
  if (!response || !response.ok) {
    throw new Error((response && response.error) || "Réponse vide de l'hôte natif");
  }
  return response.result;
}

/* ------------------------------------------------------------------ */
/* notmuch new                                                         */
/* ------------------------------------------------------------------ */

const indexState = {
  running: false,
  pending: false,      // une autre exécution a été demandée pendant la course
  lastRun: null,       // { start, end, ok, output, error }
};

function broadcast(message) {
  browser.runtime.sendMessage(message).catch(() => {});
}

function publicState() {
  return { running: indexState.running, lastRun: indexState.lastRun };
}

async function runNew(origin = "manuel") {
  if (indexState.running) {
    indexState.pending = true;
    return publicState();
  }
  indexState.running = true;
  updateBadge();
  broadcast({ type: "index-state", state: publicState() });
  const start = Date.now();
  try {
    const result = await callHost({ cmd: "new" });
    indexState.lastRun = { start, end: Date.now(), ok: true, origin,
                           output: result.output, warnings: result.warnings };
  } catch (e) {
    indexState.lastRun = { start, end: Date.now(), ok: false, origin,
                           error: e.message };
    console.error("notmuch new :", e);
  } finally {
    indexState.running = false;
    updateBadge();
    broadcast({ type: "index-state", state: publicState() });
  }
  if (indexState.pending) {
    indexState.pending = false;
    return runNew(origin);
  }
  return publicState();
}

function updateBadge() {
  const failed = indexState.lastRun && !indexState.lastRun.ok;
  browser.browserAction.setBadgeText({
    text: indexState.running ? "…" : failed ? "!" : "",
  });
  browser.browserAction.setBadgeBackgroundColor({
    color: failed ? "#c0392b" : "#555",
  });
  browser.browserAction.setTitle({
    title: indexState.running ? "notmuch : indexation en cours"
         : failed ? "notmuch : la dernière indexation a échoué"
         : "notmuch",
  });
}

/* Indexation automatique, regroupée pour éviter de lancer notmuch à
 * chaque message reçu. */
let autoTimer = null;
async function scheduleAutoNew() {
  const s = await getSettings();
  if (!s.autoNew) return;
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => runNew("nouveau courrier"),
                         Math.max(0, Number(s.autoNewDelay) || 0) * 1000);
}

let periodicTimer = null;
async function setupPeriodic() {
  clearInterval(periodicTimer);
  periodicTimer = null;
  const s = await getSettings();
  const minutes = Number(s.periodicMinutes) || 0;
  if (minutes > 0) {
    periodicTimer = setInterval(() => runNew("périodique"), minutes * 60000);
  }
}

browser.messages.onNewMailReceived.addListener(() => scheduleAutoNew(), true);

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "periodicMinutes" in changes) setupPeriodic();
});

/* ------------------------------------------------------------------ */
/* Correspondance entre fichiers notmuch et dossiers Thunderbird       */
/* ------------------------------------------------------------------ */
/*
 * IMPORTANT : on n'appelle jamais messages.query({ headerMessageId }) sans
 * préciser de dossier. Thunderbird parcourt alors un par un tous les
 * messages de tous les dossiers de tous les comptes : sur une grosse boîte,
 * cela prend des heures et finit par faire planter Thunderbird.
 *
 * notmuch donne le chemin du fichier, par exemple
 *   ImapMail/imap.exemple.fr/INBOX.sbd/Projets/cur/1234
 * ce qui correspond au dossier Thunderbird de chemin « /INBOX/Projets ».
 * On ne cherche le message que dans ce dossier, et seulement quand
 * l'utilisateur clique dessus.
 */

const accountNames = new Map();
let folderIndex = null;            // Promise<{ byPath, byName }>
const accountRoots = new Map();    // préfixe disque -> accountId (appris)
const resolved = new Map();        // headerMessageId -> [id Thunderbird]

function invalidateFolders() {
  folderIndex = null;
  accountNames.clear();
}
for (const ev of ["onCreated", "onDeleted", "onRenamed", "onMoved", "onCopied"]) {
  browser.folders[ev]?.addListener(invalidateFolders);
}
browser.accounts.onCreated?.addListener(invalidateFolders);
browser.accounts.onUpdated?.addListener(invalidateFolders);
browser.accounts.onDeleted?.addListener(invalidateFolders);

const norm = s => String(s || "").toLowerCase();

function pushTo(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

function getFolderIndex() {
  if (!folderIndex) {
    folderIndex = (async () => {
      const accounts = await browser.accounts.list(false);
      for (const a of accounts) accountNames.set(a.id, a.name);
      const folders = await browser.folders.query({});
      const byPath = new Map(), byName = new Map();
      for (const f of folders) {
        if (f.isRoot || f.isVirtual || f.isUnified || f.isTag) continue;
        const entry = { id: f.id, accountId: f.accountId, path: f.path, name: f.name };
        pushTo(byPath, norm(f.path), entry);
        pushTo(byName, norm(f.name), entry);
      }
      return { byPath, byName };
    })().catch(e => { folderIndex = null; throw e; });
  }
  return folderIndex;
}

/* Dossiers Thunderbird pouvant correspondre à un répertoire Maildir
 * (relatif à la base notmuch). On retient la plus longue fin de chemin
 * connue de Thunderbird ; le début est la racine du compte. */
function candidatesForDir(index, dir) {
  const parts = String(dir).split("/").filter(Boolean);
  for (let k = 0; k < parts.length; k++) {
    const tbPath = "/" + parts.slice(k).map(p => p.replace(/\.sbd$/i, "")).join("/");
    let found = index.byPath.get(norm(tbPath));
    if (!found) continue;
    const root = parts.slice(0, k).join("/");
    const accountId = accountRoots.get(root);
    if (accountId) {
      const same = found.filter(f => f.accountId === accountId);
      if (same.length) found = same;
    }
    return { root, folders: found };
  }
  return { root: null, folders: [] };
}

function folderLabel(f) {
  const acc = accountNames.get(f.accountId) || f.accountId || "";
  const path = String(f.path || f.name || "").replace(/^\//, "");
  return acc ? `${acc} › ${path}` : path;
}

/* Libellés de dossiers pour l'affichage des résultats (sans requête). */
async function labelDirs(dirs) {
  let index = null;
  try { index = await getFolderIndex(); } catch (e) { /* affichage brut */ }
  return dirs.map(dir => {
    const c = index ? candidatesForDir(index, dir) : { folders: [] };
    return c.folders.length === 1 ? folderLabel(c.folders[0]) : dir;
  });
}

async function queryFolders(folderIds, headerMessageId) {
  let page = await browser.messages.query({
    folderId: folderIds, headerMessageId, autoPaginationTimeout: 0,
  });
  const found = [...page.messages];
  while (page.id) {
    page = await browser.messages.continueList(page.id);
    found.push(...page.messages);
  }
  return found;
}

/* Retrouve le message dans Thunderbird.
 * dirs : répertoires Maildir donnés par notmuch.
 * everywhere : dernier recours, parcourt tous les dossiers (lent). */
async function resolveMessage(headerMessageId, dirs = [], everywhere = false) {
  const cached = resolved.get(headerMessageId);
  if (cached) {
    const still = [];
    for (const id of cached) {
      const m = await browser.messages.get(id).catch(() => null);
      if (m && m.headerMessageId === headerMessageId) still.push(m);
    }
    if (still.length) return still;
    resolved.delete(headerMessageId);
  }

  const index = await getFolderIndex();
  const tried = new Set();
  let found = [];

  for (const dir of dirs) {
    const { root, folders } = candidatesForDir(index, dir);
    const ids = folders.map(f => f.id).filter(id => !tried.has(id));
    if (!ids.length) continue;
    ids.forEach(id => tried.add(id));
    const hits = await queryFolders(ids, headerMessageId);
    for (const m of hits) {
      if (root !== null && m.folder) accountRoots.set(root, m.folder.accountId);
    }
    found.push(...hits);
  }

  // Nom de dossier modifié sur disque (caractères spéciaux…) : on essaie
  // les dossiers portant le même nom.
  if (!found.length) {
    const ids = [];
    for (const dir of dirs) {
      const leaf = String(dir).split("/").filter(Boolean).pop() || "";
      for (const f of index.byName.get(norm(leaf.replace(/\.sbd$/i, ""))) || []) {
        if (!tried.has(f.id)) { tried.add(f.id); ids.push(f.id); }
      }
    }
    if (ids.length) found = await queryFolders(ids, headerMessageId);
  }

  if (!found.length && everywhere) {
    let page = await browser.messages.query({ headerMessageId });
    found = [...page.messages];
    while (page.id) {
      page = await browser.messages.continueList(page.id);
      found.push(...page.messages);
    }
  }

  if (found.length) resolved.set(headerMessageId, found.map(m => m.id));
  return found;
}

async function resolveOne(msg) {
  const found = await resolveMessage(String(msg.headerMessageId || ""),
                                     msg.folders || [], !!msg.everywhere);
  if (!found.length) {
    const err = new Error(msg.everywhere
      ? "Ce message n'existe dans aucun dossier de Thunderbird."
      : "Message introuvable dans le dossier attendu de Thunderbird.");
    err.notFound = true;
    throw err;
  }
  return found[0].id;
}

/* ------------------------------------------------------------------ */
/* Recherche                                                           */
/* ------------------------------------------------------------------ */

const THREAD_ID = /^[0-9a-f]{1,64}$/i;

/* opts : view ("messages" ou "threads"), sort, limit, count. */
async function search(query, offset = 0, opts = {}) {
  const s = await getSettings();
  const view = (opts.view || s.view) === "threads" ? "threads" : "messages";
  const res = await callHost({
    cmd: view === "threads" ? "threads" : "search",
    query, offset,
    limit: opts.limit || s.pageSize,
    sort: opts.sort || s.sort,
    count: opts.count ?? offset === 0,
  });
  const out = { view, query, total: res.total, offset: res.offset, limit: res.limit,
                commands: res.commands || [] };
  if (view === "threads") {
    out.threads = res.threads;
  } else {
    out.messages = await Promise.all(res.messages.map(async m => ({
      ...m, folderLabels: await labelDirs(m.folders || []),
    })));
  }
  return out;
}

/* Tous les messages d'un fil, du plus ancien au plus récent. */
async function threadMessages(thread) {
  if (!THREAD_ID.test(String(thread))) throw new Error("Identifiant de fil invalide");
  return search(`thread:${thread}`, 0,
                { view: "messages", sort: "oldest-first", limit: 500, count: false });
}

let allTags = null;
async function getAllTags() {
  if (!allTags) {
    allTags = callHost({ cmd: "tags" }).then(r => r.tags)
      .catch(e => { allTags = null; throw e; });
  }
  return allTags;
}

async function applyTags({ ids = [], threads = [], add = [], remove = [] }) {
  const res = await callHost({ cmd: "tag", ids, threads, add, remove });
  if (add.length) allTags = null;
  return res;
}

async function rememberQuery(query) {
  const s = await getSettings();
  const history = [query, ...s.history.filter(q => q !== query)].slice(0, 30);
  await saveSettings({ history });
}

/* ------------------------------------------------------------------ */
/* Ouverture                                                           */
/* ------------------------------------------------------------------ */

async function openSearchPage(query) {
  const tabs = await browser.tabs.query({});
  const existing = tabs.find(t => t.url && t.url.startsWith(SEARCH_PAGE));
  const url = SEARCH_PAGE + (query ? "#" + encodeURIComponent(query) : "");
  if (existing) {
    await browser.tabs.update(existing.id, { active: true });
    if (existing.windowId != null) {
      await browser.windows.update(existing.windowId, { focused: true }).catch(() => {});
    }
    if (query) broadcast({ type: "run-search", query });
    return existing.id;
  }
  const tab = await browser.tabs.create({ url });
  return tab.id;
}

async function openMessage(messageId) {
  const s = await getSettings();
  const props = { messageId, active: true };
  if (s.openLocation === "tab" || s.openLocation === "window") {
    props.location = s.openLocation;
  }
  await browser.messageDisplay.open(props);
}

/* Affiche le message dans son dossier, dans l'onglet de courrier. */
async function showInFolder(messageId) {
  const msg = await browser.messages.get(messageId);
  if (!msg || !msg.folder) throw new Error("Message introuvable");
  let [mailTab] = await browser.mailTabs.query({ active: true, currentWindow: true });
  if (!mailTab) [mailTab] = await browser.mailTabs.query({ currentWindow: true });
  if (!mailTab) [mailTab] = await browser.mailTabs.query({});
  if (!mailTab) {
    await openMessage(messageId);
    return;
  }
  await browser.tabs.update(mailTab.id, { active: true });
  await browser.mailTabs.update(mailTab.id, { displayedFolder: msg.folder.id });
  await browser.mailTabs.setSelectedMessages(mailTab.id, [messageId]);
}

/* ------------------------------------------------------------------ */
/* Messages des pages de l'extension                                   */
/* ------------------------------------------------------------------ */

browser.runtime.onMessage.addListener((msg, sender) => {
  // Seules les pages de l'extension parlent au script d'arrière-plan.
  if (sender.id !== browser.runtime.id) return undefined;
  switch (msg && msg.type) {
    case "new":          return runNew("manuel");
    case "index-state":  return Promise.resolve(publicState());
    case "search":
      return search(String(msg.query || ""), Number(msg.offset) || 0, { view: msg.view });
    case "thread-messages": return threadMessages(msg.thread);
    case "tag":          return applyTags(msg);
    case "all-tags":     return getAllTags();
    case "remember":     return rememberQuery(String(msg.query || ""));
    case "open-search":  return openSearchPage(msg.query ? String(msg.query) : "");
    case "open-message":
      return resolveOne(msg).then(openMessage).then(() => true, notFoundAware);
    case "show-in-folder":
      return resolveOne(msg).then(showInFolder).then(() => true, notFoundAware);
    case "ping":         return callHost({ cmd: "ping" });
    default:             return undefined;
  }
});

/* Le message « introuvable » doit arriver tel quel dans la page. */
function notFoundAware(err) {
  if (err && err.notFound) return { notFound: true, error: err.message };
  throw err;
}

browser.commands.onCommand.addListener(name => {
  if (name === "open-search") openSearchPage("");
});

/* ------------------------------------------------------------------ */
/* Menu contextuel de la liste des messages                            */
/* ------------------------------------------------------------------ */

browser.menus.create({
  id: "notmuch-thread",
  title: "notmuch : rechercher le fil",
  contexts: ["message_list"],
});
browser.menus.create({
  id: "notmuch-from",
  title: "notmuch : messages de cet expéditeur",
  contexts: ["message_list"],
});

browser.menus.onClicked.addListener(async (info) => {
  const selected = info.selectedMessages && info.selectedMessages.messages;
  if (!selected || !selected.length) return;
  const msg = selected[0];
  let query = "";
  if (info.menuItemId === "notmuch-thread") {
    query = threadQuery(msg.headerMessageId);
  } else if (info.menuItemId === "notmuch-from") {
    const email = extractEmail(msg.author);
    if (email) query = "from:" + quoteTerm(email);
  }
  if (query) openSearchPage(query);
});

/* ------------------------------------------------------------------ */

updateBadge();
setupPeriodic();
