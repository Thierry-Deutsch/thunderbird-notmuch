"use strict";

const $ = id => document.getElementById(id);

bindIndexState({ button: $("new-btn"), label: $("state"), details: $("details") });
fillHistory($("history"));

$("search-form").addEventListener("submit", async ev => {
  ev.preventDefault();
  const query = $("query").value.trim();
  if (!query) return;
  await sendBg({ type: "open-search", query });
  window.close();
});

$("open-page").addEventListener("click", async ev => {
  ev.preventDefault();
  await sendBg({ type: "open-search", query: $("query").value.trim() });
  window.close();
});

$("open-options").addEventListener("click", ev => {
  ev.preventDefault();
  browser.runtime.openOptionsPage();
  window.close();
});
