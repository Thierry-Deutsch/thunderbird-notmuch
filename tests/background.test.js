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
function load({ messages = [], host }) {
  const calls = [];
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
      query: async ({ headerMessageId }) => {
        const found = messages.filter(m => m.headerMessageId === headerMessageId);
        return found.length > 1
          ? { id: "list:" + headerMessageId + ":1", messages: [found[0]] }
          : { id: null, messages: found };
      },
      continueList: async listId => {
        const [, mid, i] = listId.split(":");
        const found = messages.filter(m => m.headerMessageId === mid);
        const n = Number(i);
        return { id: n + 1 < found.length ? `list:${mid}:${n + 1}` : null,
                 messages: [found[n]] };
      },
      get: async id => messages.find(m => m.id === id),
    },
    accounts: {
      get: async id => ({ id, name: "Compte " + id }),
      onCreated: event(), onUpdated: event(),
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

const msg = (id, mid, extra = {}) => ({
  id, headerMessageId: mid, subject: "S" + id, author: "A <a@x.org>",
  date: new Date(2024, 0, id), read: true, flagged: false, tags: [],
  folder: { id: "acc1://INBOX", name: "INBOX", path: "/INBOX", accountId: "acc1" },
  ...extra,
});

test("la recherche conserve l'ordre de notmuch, suit la pagination et signale les absents", async () => {
  const { send, calls } = load({
    messages: [msg(1, "m1"), msg(2, "m2"), msg(3, "m2", {
      folder: { id: "acc1://Archives", name: "Archives", path: "/Archives", accountId: "acc1" } })],
    host: req => ({ ok: true, result: { ids: ["m2", "absent", "m1"], total: 3,
                                        offset: req.offset, limit: req.limit } }),
  });
  const res = await send({ type: "search", query: "tag:inbox" });
  same(res.results.map(r => r.headerMessageId), ["m2", "absent", "m1"]);
  same(res.results[0].messages.map(m => m.folderPath), ["/INBOX", "/Archives"]);
  assert.strictEqual(res.results[1].messages.length, 0);
  assert.strictEqual(res.results[2].messages[0].account, "Compte acc1");
  assert.strictEqual(typeof res.results[2].messages[0].date, "number");
  const native = calls.find(c => c[0] === "native");
  assert.strictEqual(native[1], "thunderbird_notmuch");
  same(
    { ...native[2] },
    { cmd: "search", query: "tag:inbox", offset: 0, limit: 100,
      sort: "newest-first", count: true });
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
  await send({ type: "show-in-folder", messageId: 5 });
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
