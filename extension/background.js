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
const RESOLVE_CONCURRENCY = 8;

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
/* Recherche                                                           */
/* ------------------------------------------------------------------ */

const accountNames = new Map();
async function accountName(accountId) {
  if (!accountId) return "";
  if (!accountNames.has(accountId)) {
    try {
      const acc = await browser.accounts.get(accountId, false);
      accountNames.set(accountId, acc ? acc.name : accountId);
    } catch (e) {
      accountNames.set(accountId, accountId);
    }
  }
  return accountNames.get(accountId);
}
browser.accounts.onCreated?.addListener(() => accountNames.clear());
browser.accounts.onUpdated?.addListener(() => accountNames.clear());

/* Tous les messages Thunderbird portant ce Message-ID (un même message
 * peut exister dans plusieurs dossiers). */
async function findByMessageId(headerMessageId) {
  let page = await browser.messages.query({ headerMessageId });
  const found = [...page.messages];
  while (page.id) {
    page = await browser.messages.continueList(page.id);
    found.push(...page.messages);
  }
  return found;
}

async function describe(msg) {
  const folder = msg.folder || {};
  return {
    id: msg.id,
    headerMessageId: msg.headerMessageId,
    subject: msg.subject,
    author: msg.author,
    recipients: msg.recipients,
    date: msg.date instanceof Date ? msg.date.getTime() : msg.date,
    read: msg.read,
    flagged: msg.flagged,
    tags: msg.tags,
    folderId: folder.id,
    folderName: folder.name,
    folderPath: folder.path,
    account: await accountName(folder.accountId),
  };
}

/* Résout une liste de Message-ID en conservant l'ordre de notmuch. */
async function resolveIds(ids) {
  const out = new Array(ids.length);
  let next = 0;
  async function worker() {
    while (next < ids.length) {
      const i = next++;
      const headerMessageId = ids[i];
      try {
        const msgs = await findByMessageId(headerMessageId);
        out[i] = { headerMessageId, messages: await Promise.all(msgs.map(describe)) };
      } catch (e) {
        out[i] = { headerMessageId, messages: [], error: e.message };
      }
    }
  }
  await Promise.all(Array.from({ length: RESOLVE_CONCURRENCY }, worker));
  return out;
}

async function search(query, offset = 0) {
  const s = await getSettings();
  const res = await callHost({
    cmd: "search", query, offset, limit: s.pageSize, sort: s.sort,
    count: offset === 0,
  });
  const results = await resolveIds(res.ids);
  return { query, total: res.total, offset: res.offset, limit: res.limit, results };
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
    case "search":       return search(String(msg.query || ""), Number(msg.offset) || 0);
    case "remember":     return rememberQuery(String(msg.query || ""));
    case "open-search":  return openSearchPage(msg.query ? String(msg.query) : "");
    case "open-message": return openMessage(msg.messageId);
    case "show-in-folder": return showInFolder(msg.messageId);
    case "ping":         return callHost({ cmd: "ping" });
    default:             return undefined;
  }
});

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
