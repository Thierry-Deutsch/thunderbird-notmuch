/* Partagé par le script d'arrière-plan et les pages de l'extension. */
"use strict";

const NATIVE_HOST = "thunderbird_notmuch";

const DEFAULT_SETTINGS = {
  autoNew: true,          // « notmuch new » après l'arrivée de courrier
  autoNewDelay: 20,       // secondes d'attente (regroupe les arrivées)
  periodicMinutes: 0,     // « notmuch new » périodique (0 = désactivé)
  pageSize: 100,          // résultats par page
  sort: "newest-first",   // ou "oldest-first"
  view: "messages",       // ou "threads" (un résultat par fil)
  openLocation: "tab",    // "tab", "window" ou "default"
  history: [],            // dernières requêtes
};

async function getSettings() {
  const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function saveSettings(partial) {
  await browser.storage.local.set(partial);
}

/* Extrait l'adresse électronique d'un champ « Nom <adresse> ». */
function extractEmail(author) {
  if (!author) return "";
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(author);
  if (m) return m[1];
  const m2 = /[^\s<>"]+@[^\s<>"]+/.exec(author);
  return m2 ? m2[0] : "";
}

/* Met une valeur entre guillemets pour une requête notmuch. */
function quoteTerm(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

/* Requête notmuch donnant le fil (thread) d'un message. */
function threadQuery(headerMessageId) {
  return `thread:{id:${quoteTerm(headerMessageId)}}`;
}

/* « +a -b c » -> { add: ["a", "c"], remove: ["b"] } */
function parseTagEdit(text) {
  const add = [], remove = [];
  for (const word of String(text || "").split(/[\s,]+/)) {
    if (!word) continue;
    if (word.startsWith("-")) { if (word.length > 1) remove.push(word.slice(1)); }
    else add.push(word.replace(/^\++/, ""));
  }
  return { add: add.filter(Boolean), remove };
}

if (typeof module !== "undefined") {
  module.exports = { DEFAULT_SETTINGS, extractEmail, quoteTerm, threadQuery, parseTagEdit };
}
