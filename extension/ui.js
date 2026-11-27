/* Fonctions d'affichage partagées par le popup et la page de recherche. */
"use strict";

const dateFmt = new Intl.DateTimeFormat("fr-FR", {
  dateStyle: "short", timeStyle: "short",
});

function formatDate(value) {
  if (value == null) return "";
  const d = new Date(value);
  return isNaN(d) ? "" : dateFmt.format(d);
}

function sendBg(message) {
  return browser.runtime.sendMessage(message);
}

/* Affiche l'état de l'indexation : bouton, résumé, détail. */
function renderIndexState(state, { button, label, details }) {
  button.disabled = state.running;
  button.textContent = state.running ? "Indexation…" : "notmuch new";
  const last = state.lastRun;
  if (state.running) {
    label.textContent = "notmuch new en cours";
    label.className = "muted";
  } else if (!last) {
    label.textContent = "Pas encore lancé depuis le démarrage";
    label.className = "muted";
  } else if (last.ok) {
    label.textContent = "Dernière indexation : " + formatDate(last.end);
    label.className = "muted";
  } else {
    label.textContent = "Échec de l'indexation (" + formatDate(last.end) + ")";
    label.className = "error";
  }
  if (details) {
    const text = last && !state.running
      ? (last.ok ? [last.output, last.warnings].filter(Boolean).join("\n") : last.error)
      : "";
    details.textContent = text || "";
    details.hidden = !text;
  }
}

function bindIndexState(elements) {
  elements.button.addEventListener("click", () => {
    renderIndexState({ running: true }, elements);
    sendBg({ type: "new" }).catch(err => {
      renderIndexState({ running: false,
                         lastRun: { ok: false, end: Date.now(), error: err.message } },
                       elements);
    });
  });
  browser.runtime.onMessage.addListener(msg => {
    if (msg && msg.type === "index-state") renderIndexState(msg.state, elements);
  });
  sendBg({ type: "index-state" }).then(s => renderIndexState(s, elements));
}

async function fillHistory(datalist) {
  const { history } = await getSettings();
  datalist.replaceChildren(...history.map(q => {
    const o = document.createElement("option");
    o.value = q;
    return o;
  }));
}
