#!/usr/bin/env python3
"""Hôte de messagerie native (native messaging) pour l'extension
Thunderbird « thunderbird-notmuch ».

Thunderbird lance ce script et lui envoie une requête JSON préfixée par sa
longueur (4 octets, ordre natif) sur l'entrée standard ; le script répond de
la même façon sur la sortie standard, puis se termine.

Commandes prises en charge (champ « cmd ») :

  ping    -> version de notmuch et chemin de la base
  new     -> lance « notmuch new »
  search  -> « notmuch search --output=messages » : renvoie les Message-ID
             (paramètres : query, limit, offset, sort)

Configuration facultative : ~/.config/thunderbird-notmuch/config.json
(ou le fichier désigné par $THUNDERBIRD_NOTMUCH_HOST_CONFIG) :

  {
    "notmuch": "/usr/bin/notmuch",
    "env": {"NOTMUCH_CONFIG": "/home/moi/.notmuch-config"},
    "new_args": []
  }

Rien ne doit être écrit sur stdout en dehors des réponses : Thunderbird
l'interprète comme le protocole. Les journaux vont sur stderr.
"""

import json
import os
import shutil
import struct
import subprocess
import sys

MAX_LIMIT = 1000
SEARCH_TIMEOUT = 120          # secondes
NEW_TIMEOUT = 6 * 3600        # un premier « notmuch new » peut être long
OUTPUT_TAIL = 8000            # caractères de sortie renvoyés pour « new »
SORTS = ("newest-first", "oldest-first")

EXTRA_PATHS = ("/usr/local/bin", "/opt/homebrew/bin", "/opt/local/bin",
               "/usr/bin", "/bin")


# --------------------------------------------------------------------------
# Protocole
# --------------------------------------------------------------------------

def read_message(stream=None):
    stream = stream or sys.stdin.buffer
    raw_len = stream.read(4)
    if len(raw_len) < 4:
        return None
    (length,) = struct.unpack("=I", raw_len)
    data = stream.read(length)
    return json.loads(data.decode("utf-8"))


def write_message(obj, stream=None):
    stream = stream or sys.stdout.buffer
    data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    stream.write(struct.pack("=I", len(data)))
    stream.write(data)
    stream.flush()


def log(*args):
    print("[notmuch_host]", *args, file=sys.stderr, flush=True)


# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

class HostError(Exception):
    pass


def config_path():
    env = os.environ.get("THUNDERBIRD_NOTMUCH_HOST_CONFIG")
    if env:
        return env
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    return os.path.join(base, "thunderbird-notmuch", "config.json")


def load_config():
    path = config_path()
    if not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as fh:
            cfg = json.load(fh)
    except (OSError, ValueError) as exc:
        raise HostError(f"Configuration illisible ({path}) : {exc}")
    if not isinstance(cfg, dict):
        raise HostError(f"Configuration invalide ({path}) : objet JSON attendu")
    return cfg


def find_notmuch(cfg):
    explicit = cfg.get("notmuch")
    if explicit:
        if os.access(explicit, os.X_OK):
            return explicit
        raise HostError(f"notmuch introuvable ou non exécutable : {explicit}")
    found = shutil.which("notmuch")
    if found:
        return found
    for d in EXTRA_PATHS:
        cand = os.path.join(d, "notmuch")
        if os.access(cand, os.X_OK):
            return cand
    raise HostError("notmuch introuvable : installez-le ou indiquez son chemin "
                    f"dans {config_path()}")


def make_env(cfg):
    env = dict(os.environ)
    for k, v in (cfg.get("env") or {}).items():
        env[str(k)] = os.path.expanduser(str(v))
    return env


def run(cfg, args, timeout):
    exe = find_notmuch(cfg)
    try:
        proc = subprocess.run([exe] + args, capture_output=True,
                              env=make_env(cfg), timeout=timeout,
                              stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        raise HostError(f"notmuch {args[0]} : délai dépassé ({timeout} s)")
    out = proc.stdout.decode("utf-8", "replace")
    err = proc.stderr.decode("utf-8", "replace")
    return proc.returncode, out, err


# --------------------------------------------------------------------------
# Commandes
# --------------------------------------------------------------------------

def cmd_ping(cfg, _req):
    rc, out, err = run(cfg, ["--version"], 30)
    if rc != 0:
        raise HostError(err.strip() or "notmuch --version a échoué")
    rc2, db, err2 = run(cfg, ["config", "get", "database.path"], 30)
    return {
        "version": out.strip(),
        "notmuch": find_notmuch(cfg),
        "database": db.strip() if rc2 == 0 else None,
        "configError": None if rc2 == 0 else (err2.strip() or None),
    }


def tail(text):
    text = text.strip()
    return text if len(text) <= OUTPUT_TAIL else "…" + text[-OUTPUT_TAIL:]


def cmd_new(cfg, _req):
    args = ["new"] + [str(a) for a in (cfg.get("new_args") or [])]
    rc, out, err = run(cfg, args, NEW_TIMEOUT)
    if rc != 0:
        raise HostError(tail(err) or tail(out) or f"notmuch new : code {rc}")
    return {"output": tail(out), "warnings": tail(err)}


def _int(value, default, lo, hi):
    try:
        value = int(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, value))


def cmd_search(cfg, req):
    query = str(req.get("query") or "").strip()
    if not query:
        raise HostError("Requête vide")
    limit = _int(req.get("limit"), 100, 1, MAX_LIMIT)
    offset = _int(req.get("offset"), 0, 0, 10**9)
    sort = req.get("sort") if req.get("sort") in SORTS else "newest-first"

    # « -- » : la requête n'est jamais interprétée comme une option.
    rc, out, err = run(cfg, ["search", "--format=json", "--output=messages",
                             f"--sort={sort}", f"--limit={limit}",
                             f"--offset={offset}", "--", query],
                       SEARCH_TIMEOUT)
    if rc != 0:
        raise HostError(err.strip() or f"notmuch search : code {rc}")
    try:
        ids = json.loads(out or "[]")
    except ValueError:
        raise HostError("Sortie JSON de notmuch illisible")

    total = None
    if req.get("count", True):
        rc, out, err = run(cfg, ["count", "--", query], SEARCH_TIMEOUT)
        if rc == 0:
            try:
                total = int(out.strip())
            except ValueError:
                total = None
    return {"ids": ids, "total": total, "offset": offset, "limit": limit}


COMMANDS = {"ping": cmd_ping, "new": cmd_new, "search": cmd_search}


def handle(req):
    if not isinstance(req, dict):
        return {"ok": False, "error": "Requête invalide"}
    cmd = req.get("cmd")
    fn = COMMANDS.get(cmd)
    if fn is None:
        return {"ok": False, "error": f"Commande inconnue : {cmd!r}"}
    try:
        return {"ok": True, "result": fn(load_config(), req)}
    except HostError as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:  # ne jamais casser le protocole
        log("erreur inattendue :", repr(exc))
        return {"ok": False, "error": f"Erreur interne : {exc!r}"}


def main():
    # runtime.sendNativeMessage : une requête, une réponse.
    # runtime.connectNative : on boucle jusqu'à la fermeture de stdin.
    while True:
        try:
            req = read_message()
        except ValueError as exc:
            write_message({"ok": False, "error": f"JSON invalide : {exc}"})
            continue
        if req is None:
            break
        write_message(handle(req))


if __name__ == "__main__":
    main()
