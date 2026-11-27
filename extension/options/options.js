"use strict";

const $ = id => document.getElementById(id);
const FIELDS = {
  autoNew: "checkbox",
  autoNewDelay: "number",
  periodicMinutes: "number",
  pageSize: "number",
  sort: "value",
  openLocation: "value",
};

function readField(name, kind) {
  const el = $(name);
  if (kind === "checkbox") return el.checked;
  if (kind === "number") {
    const n = Number(el.value);
    const min = Number(el.min), max = Number(el.max);
    if (!Number.isFinite(n)) return DEFAULT_SETTINGS[name];
    return Math.min(max, Math.max(min, Math.round(n)));
  }
  return el.value;
}

(async () => {
  const s = await getSettings();
  for (const [name, kind] of Object.entries(FIELDS)) {
    const el = $(name);
    if (kind === "checkbox") el.checked = s[name];
    else el.value = s[name];
    el.addEventListener("change", () => {
      const value = readField(name, kind);
      if (kind === "number") el.value = value;
      saveSettings({ [name]: value });
    });
  }
})();

$("clear-history").addEventListener("click", () => saveSettings({ history: [] }));

$("ping").addEventListener("click", async () => {
  const out = $("ping-result");
  out.hidden = false;
  out.className = "";
  out.textContent = "…";
  try {
    const r = await browser.runtime.sendMessage({ type: "ping" });
    out.textContent = [
      r.version + "  (" + r.notmuch + ")",
      "Base : " + (r.database || "?"),
      r.configError ? "Configuration : " + r.configError : "",
    ].filter(Boolean).join("\n");
  } catch (e) {
    out.className = "error";
    out.textContent = e.message;
  }
});
