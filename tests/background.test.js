/* Tests du script d'arrière-plan avec une API Thunderbird simulée.
 *
 *     node --test tests/
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const EXT = path.join(__dirname, "..", "extension");

/* Les objets créés dans le contexte vm ont d'autres prototypes. */
const plain = v => JSON.parse(JSON.stringify(v));
const same = (a, b) => assert.deepStrictEqual(plain(a), plain(b));

function event() {
  const listeners = [];
  return {
    listeners,
    addListener: (fn, ...extra) => listeners.push({ fn, extra }),
    fire: (...args) => listeners.map(l => l.fn(...args)),
  };
}

/* Construit un faux « browser » et charge common.js + background.js. */
function load({ messages = [], folders = FOLDERS, host }) {
  const calls = [];
  const lists = new Map();
  const store = {};
  const tabs = [];
  const browser = {
    runtime: {
      id: "ext@test",
      getURL: p => "moz-extension://uuid/" + p,
      sendNativeMessage: async (name, req) => {
        calls.push(["native", name, req]);
        return host(req);
      },
      sendMessage: async msg => { calls.push(["broadcast", msg]); },
      onMessage: event(),
    },
    storage: {
      local: {
        get: async defaults => ({ ...defaults, ...store }),
        set: async obj => Object.assign(store, obj),
      },
      onChanged: event(),
    },
    messages: {
      onNewMailReceived: event(),
      // Pagination simulée : un message par page.
      query: async q => {
        calls.push(["query", plain(q)]);
        let found = messages.filter(m => m.headerMessageId === q.headerMessageId);
        if (q.folderId) {
          const ids = [].concat(q.folderId);
          found = found.filter(m => ids.includes(m.folder.id));
        }
        lists.set("L" + lists.size, found);
        const key = "L" + (lists.size - 1);
        return found.length > 1
          ? { id: key + ":1", messages: [found[0]] }
          : { id: null, messages: found };
      },
      continueList: async listId => {
        const [key, i] = listId.split(":");
        const found = lists.get(key);
        const n = Number(i);
        return { id: n + 1 < found.length ? `${key}:${n + 1}` : null,
                 messages: [found[n]] };
      },
      get: async id => messages.find(m => m.id === id),
    },
    folders: {
      query: async () => folders,
      onCreated: event(), onDeleted: event(), onRenamed: event(),
      onMoved: event(), onCopied: event(),
    },
    accounts: {
      list: async () => [{ id: "acc1", name: "Travail" }, { id: "acc2", name: "Perso" }],
      onCreated: event(), onUpdated: event(), onDeleted: event(),
    },
    browserAction: {
      setBadgeText: o => calls.push(["badge", o.text]),
      setBadgeBackgroundColor: () => {},
      setTitle: () => {},
    },
    tabs: {
      query: async () => tabs,
      create: async o => { calls.push(["tabs.create", o.url]); return { id: 1 }; },
      update: async (id, o) => calls.push(["tabs.update", id, o]),
    },
    windows: { update: async () => {} },
    mailTabs: {
      query: async () => [{ id: 7 }],
      update: async (id, o) => calls.push(["mailTabs.update", id, o]),
      setSelectedMessages: async (id, ids) => calls.push(["select", id, ids]),
    },
    messageDisplay: { open: async o => calls.push(["open", o]) },
    commands: { onCommand: event() },
    menus: { create: o => calls.push(["menu", o.id]), onClicked: event() },
  };
  const ctx = vm.createContext({
    browser, console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Promise, Map,
  });
  for (const f of ["common.js", "background.js"]) {
    vm.runInContext(fs.readFileSync(path.join(EXT, f), "utf8"), ctx, { filename: f });
  }
  const send = msg => {
    const [{ fn }] = browser.runtime.onMessage.listeners;
    return fn(msg, { id: "ext@test" });
  };
  return { browser, calls, store, send, ctx };
}

const F = (accountId, path) => ({
  id: `${accountId}:/${path}`, accountId, path,
  name: path.split("/").pop(), isRoot: false, isVirtual: false, isUnified: false, isTag: false,
});
const FOLDERS = [
  F("acc1", "/INBOX"), F("acc1", "/INBOX/Projets"), F("acc1", "/Archives"),
  F("acc2", "/INBOX"), F("acc2", "/Archives"), F("acc2", "/Été 2024"),
  { ...F("acc1", "/Non lus"), isVirtual: true },
];
const folder = (accountId, path) => FOLDERS.find(f => f.accountId === accountId && f.path === path);

const msg = (id, mid, extra = {}) => ({
  id, headerMessageId: mid, subject: "S" + id, author: "A <a@x.org>",
  date: new Date(2024, 0, id), read: true, flagged: false, tags: [],
  folder: folder("acc1", "/INBOX"),
  ...extra,
});

test("la recherche affiche les données de notmuch sans interroger Thunderbird", async () => {
  const { send, calls } = load({
    host: req => ({ ok: true, result: {
      total: 2, offset: req.offset, limit: req.limit, commands: ["notmuch search -- x"],
      messages: [
        { id: "m2", subject: "S2", from: "B", date: 2, tags: ["inbox"],
          folders: ["ImapMail/imap.travail.fr/INBOX.sbd/Projets", "ImapMail/imap.travail.fr/Archives"] },
        { id: "m1", subject: "S1", from: "A", date: 1, tags: [], folders: ["Mail/inconnu/Truc"] },
      ] } }),
  });
  const res = await send({ type: "search", query: "tag:inbox" });
  same(res.messages.map(m => m.id), ["m2", "m1"]);
  same(res.commands, ["notmuch search -- x"]);
  // « /INBOX/Projets » n'existe que dans le compte Travail ; « /Archives » est ambigu.
  same(res.messages[0].folderLabels,
       ["Travail › INBOX/Projets", "ImapMail/imap.travail.fr/Archives"]);
  same(res.messages[1].folderLabels, ["Mail/inconnu/Truc"]);
  assert.ok(!calls.some(c => c[0] === "query"), "aucun messages.query pendant la recherche");
  const native = calls.find(c => c[0] === "native");
  same(native[2], { cmd: "search", query: "tag:inbox", offset: 0, limit: 100,
                    sort: "newest-first", count: true });
});

test("ouvrir un résultat ne cherche que dans le dossier déduit du chemin", async () => {
  const { send, calls } = load({
    messages: [msg(1, "m1", { folder: folder("acc1", "/INBOX/Projets") })],
    host: () => ({}),
  });
  const r = await send({ type: "open-message", headerMessageId: "m1",
                         folders: ["ImapMail/imap.travail.fr/INBOX.sbd/Projets"] });
  assert.strictEqual(r, true);
  const queries = calls.filter(c => c[0] === "query").map(c => c[1]);
  same(queries, [{ folderId: ["acc1://INBOX/Projets"], headerMessageId: "m1",
                   autoPaginationTimeout: 0 }]);
  same(calls.find(c => c[0] === "open")[1], { messageId: 1, active: true, location: "tab" });
});

test("le compte est appris : ensuite un seul dossier est parcouru", async () => {
  const { send, calls } = load({
    messages: [msg(1, "m1", { folder: folder("acc2", "/INBOX") }),
               msg(2, "m2", { folder: folder("acc2", "/Archives") })],
    host: () => ({}),
  });
  await send({ type: "open-message", headerMessageId: "m1", folders: ["ImapMail/imap.perso.fr/INBOX"] });
  await send({ type: "open-message", headerMessageId: "m2", folders: ["ImapMail/imap.perso.fr/Archives"] });
  const queries = calls.filter(c => c[0] === "query").map(c => c[1].folderId);
  same(queries, [["acc1://INBOX", "acc2://INBOX"], ["acc2://Archives"]]);
});

test("aucun parcours de toute la boîte sans demande explicite", async () => {
  const { send, calls } = load({
    messages: [msg(9, "m9", { folder: folder("acc2", "/Été 2024") })],
    host: () => ({}),
  });
  // Nom de répertoire différent sur disque : ni le chemin ni le nom ne correspondent.
  const r = await send({ type: "open-message", headerMessageId: "m9", folders: ["Mail/x/Ete_2024"] });
  assert.strictEqual(r.notFound, true);
  for (const [kind, q] of calls.filter(c => c[0] === "query")) {
    assert.ok(q.folderId, "messages.query sans dossier : " + JSON.stringify(q));
  }
  // Sur demande explicite seulement : recherche partout.
  const r2 = await send({ type: "open-message", headerMessageId: "m9",
                          folders: ["Mail/x/Ete_2024"], everywhere: true });
  assert.strictEqual(r2, true);
  same(calls.filter(c => c[0] === "query").pop()[1], { headerMessageId: "m9" });
});

test("repli sur les dossiers de même nom, puis mise en cache", async () => {
  const { send, calls } = load({
    messages: [msg(4, "m4", { folder: folder("acc1", "/INBOX/Projets") })],
    host: () => ({}),
  });
  // Répertoire parent nommé autrement sur disque : aucun chemin ne correspond.
  const dirs = ["ImapMail/a/INBOX-old.sbd/Projets"];
  assert.strictEqual(await send({ type: "open-message", headerMessageId: "m4", folders: dirs }), true);
  same(calls.filter(c => c[0] === "query").map(c => c[1].folderId), [["acc1://INBOX/Projets"]]);
  assert.strictEqual(await send({ type: "show-in-folder", headerMessageId: "m4", folders: dirs }), true);
  assert.strictEqual(calls.filter(c => c[0] === "query").length, 1, "résultat mis en cache");
});

test("les erreurs de l'hôte remontent avec leur message", async () => {
  const { send } = load({ host: () => ({ ok: false, error: "Requête vide" }) });
  await assert.rejects(send({ type: "search", query: "x" }), /Requête vide/);
});

test("un « notmuch new » demandé pendant une indexation est relancé une seule fois", async () => {
  let release;
  let runs = 0;
  const { send, calls } = load({
    host: () => { runs++; return new Promise(r => { release = () => r({ ok: true, result: { output: "ok" } }); }); },
  });
  const first = send({ type: "new" });
  await new Promise(r => setImmediate(r));
  send({ type: "new" });
  send({ type: "new" });
  release();
  await new Promise(r => setImmediate(r));
  assert.strictEqual(runs, 2);
  release();
  const state = await first;
  assert.strictEqual(state.running, false);
  assert.strictEqual(state.lastRun.ok, true);
  assert.ok(calls.some(c => c[0] === "badge" && c[1] === "…"));
});

test("un échec d'indexation est mémorisé et signalé sur le bouton", async () => {
  const { send, calls } = load({ host: () => ({ ok: false, error: "base verrouillée" }) });
  const state = await send({ type: "new" });
  assert.strictEqual(state.lastRun.ok, false);
  assert.match(state.lastRun.error, /verrouillée/);
  same(calls.filter(c => c[0] === "badge").pop(), ["badge", "!"]);
});

test("« Afficher dans le dossier » sélectionne le message dans l'onglet courrier", async () => {
  const { send, calls } = load({ messages: [msg(5, "m5")], host: () => ({}) });
  await send({ type: "show-in-folder", headerMessageId: "m5", folders: ["ImapMail/a/INBOX"] });
  same(calls.find(c => c[0] === "mailTabs.update").slice(1),
       [7, { displayedFolder: "acc1://INBOX" }]);
  same(calls.find(c => c[0] === "select").slice(1), [7, [5]]);
});

test("les menus contextuels ouvrent la recherche du fil et de l'expéditeur", async () => {
  const { browser, calls } = load({ host: () => ({}) });
  const [{ fn }] = browser.menus.onClicked.listeners;
  const selectedMessages = { messages: [{ headerMessageId: 'a"b@x', author: "Bob <bob@x.org>" }] };
  await fn({ menuItemId: "notmuch-thread", selectedMessages });
  await fn({ menuItemId: "notmuch-from", selectedMessages });
  await new Promise(r => setImmediate(r));
  const urls = calls.filter(c => c[0] === "tabs.create").map(c => decodeURIComponent(c[1].split("#")[1]));
  same(urls, ['thread:{id:"a""b@x"}', 'from:"bob@x.org"']);
});

test("l'arrivée de courrier déclenche notmuch new après le délai", async () => {
  const { browser, store, calls } = load({ host: () => ({ ok: true, result: { output: "" } }) });
  store.autoNewDelay = 0;
  const [{ fn, extra }] = browser.messages.onNewMailReceived.listeners;
  same(extra, [true]);    // monitorAllFolders
  fn(); fn(); fn();
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(calls.filter(c => c[0] === "native").length, 1);
});

test("les messages venant d'ailleurs sont ignorés", () => {
  const { browser } = load({ host: () => ({}) });
  const [{ fn }] = browser.runtime.onMessage.listeners;
  assert.strictEqual(fn({ type: "new" }, { id: "autre@ext" }), undefined);
});

test("vue par fil : la commande threads est utilisée et le réglage respecté", async () => {
  const { send, calls, store } = load({
    host: req => ({ ok: true, result: req.cmd === "threads"
      ? { total: 1, offset: 0, limit: 100, commands: ["c"],
          threads: [{ thread: "00a1", subject: "S", authors: "A, B", date: 1, matched: 1, total: 3, tags: [] }] }
      : { total: 0, offset: 0, limit: 100, commands: [], messages: [] } }),
  });
  store.view = "threads";
  const res = await send({ type: "search", query: "x" });
  assert.strictEqual(res.view, "threads");
  same(res.threads.map(t => t.thread), ["00a1"]);
  assert.strictEqual(calls.find(c => c[0] === "native")[2].cmd, "threads");
  // Le choix fait dans la page l'emporte sur le réglage enregistré.
  const res2 = await send({ type: "search", query: "x", view: "messages" });
  assert.strictEqual(res2.view, "messages");
});

test("messages d'un fil : requête thread:, ordre chronologique, identifiant vérifié", async () => {
  const { send, calls } = load({
    host: req => ({ ok: true, result: { total: null, offset: 0, limit: 500, commands: [], messages: [] } }),
  });
  await send({ type: "thread-messages", thread: "000000000000002f" });
  same(calls.find(c => c[0] === "native")[2],
       { cmd: "search", query: "thread:000000000000002f", offset: 0, limit: 500,
         sort: "oldest-first", count: false });
  await assert.rejects(send({ type: "thread-messages", thread: "1 or *" }), /invalide/);
});

test("tags : transmis à l'hôte, liste des tags rechargée après un ajout", async () => {
  let tagsCalls = 0;
  const { send, calls } = load({
    host: req => {
      if (req.cmd === "tags") { tagsCalls++; return { ok: true, result: { tags: ["a"] } }; }
      return { ok: true, result: { messages: { m1: ["x"] }, threads: {}, commands: ["notmuch tag +x"] } };
    },
  });
  same(await send({ type: "all-tags" }), ["a"]);
  await send({ type: "all-tags" });
  assert.strictEqual(tagsCalls, 1, "liste mise en cache");
  const res = await send({ type: "tag", ids: ["m1"], threads: [], add: ["x"], remove: [] });
  same(res.messages, { m1: ["x"] });
  same(calls.filter(c => c[0] === "native").pop()[2],
       { cmd: "tag", ids: ["m1"], threads: [], add: ["x"], remove: [] });
  await send({ type: "all-tags" });
  assert.strictEqual(tagsCalls, 2, "liste rechargée après ajout");
});

test("saisie des tags : +a -b c", () => {
  const { ctx } = load({ host: () => ({}) });
  same(ctx.parseTagEdit("+a -b c, d ++e -"), { add: ["a", "c", "d", "e"], remove: ["b"] });
});
