#!/usr/bin/env python3
"""Hôte de messagerie native (native messaging) pour l'extension
Thunderbird « thunderbird-notmuch ».

Thunderbird lance ce script et lui envoie une requête JSON préfixée par sa
longueur (4 octets, ordre natif) sur l'entrée standard ; le script répond de
la même façon sur la sortie standard, puis se termine.

Commandes prises en charge (champ « cmd ») :

  ping    -> version de notmuch et chemin de la base
  new     -> lance « notmuch new »
  search  -> « notmuch search --output=messages » puis « notmuch show » :
             renvoie en-têtes, tags et dossiers des messages, et les
             commandes exécutées (paramètres : query, limit, offset, sort)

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
import shlex
import shutil
import struct
import subprocess
import sys

MAX_LIMIT = 500           # la réponse doit rester sous 1 Mo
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


def shell_line(cfg, args):
    """Commande lisible, telle qu'on la taperait dans un terminal."""
    env = " ".join(f"{k}={shlex.quote(os.path.expanduser(str(v)))}"
                   for k, v in (cfg.get("env") or {}).items())
    line = shlex.join(["notmuch"] + args)
    return f"{env} {line}" if env else line


def mail_dirs(filenames, database):
    """Répertoires Maildir (sans cur/new/tmp), relatifs à la base."""
    dirs = []
    for f in filenames:
        d = os.path.dirname(f)
        if os.path.basename(d) in ("cur", "new", "tmp"):
            d = os.path.dirname(d)
        if database:
            try:
                rel = os.path.relpath(d, database)
                if not rel.startswith(".."):
                    d = "" if rel == "." else rel
            except ValueError:
                pass
        d = d.replace(os.sep, "/")
        if d not in dirs:
            dirs.append(d)
    return dirs


def walk_show(node, found):
    """Parcourt la sortie JSON de « notmuch show » (fils imbriqués)."""
    if isinstance(node, dict):
        if "id" in node and "headers" in node:
            found[node["id"]] = node
        return
    if isinstance(node, list):
        for child in node:
            walk_show(child, found)


def clip(text, n=300):
    text = text or ""
    return text if len(text) <= n else text[:n] + "…"


def cmd_search(cfg, req):
    query = str(req.get("query") or "").strip()
    if not query:
        raise HostError("Requête vide")
    limit = _int(req.get("limit"), 100, 1, MAX_LIMIT)
    offset = _int(req.get("offset"), 0, 0, 10**9)
    sort = req.get("sort") if req.get("sort") in SORTS else "newest-first"
    commands = []

    # 1. Les Message-ID de la page demandée, dans l'ordre de notmuch.
    #    « -- » : la requête n'est jamais interprétée comme une option.
    args = ["search", "--format=json", "--output=messages", f"--sort={sort}",
            f"--limit={limit}", f"--offset={offset}", "--", query]
    commands.append(shell_line(cfg, args))
    rc, out, err = run(cfg, args, SEARCH_TIMEOUT)
    if rc != 0:
        raise HostError(err.strip() or f"notmuch search : code {rc}")
    try:
        ids = json.loads(out or "[]")
    except ValueError:
        raise HostError("Sortie JSON de notmuch illisible")

    # 2. Le nombre total de résultats (première page seulement).
    total = None
    if req.get("count", True):
        args = ["count", "--", query]
        commands.append(shell_line(cfg, args))
        rc, out, err = run(cfg, args, SEARCH_TIMEOUT)
        if rc == 0:
            try:
                total = int(out.strip())
            except ValueError:
                total = None

    # 3. En-têtes, tags et fichiers de ces messages : l'extension peut
    #    afficher les résultats sans interroger Thunderbird.
    rc, db, _ = run(cfg, ["config", "get", "database.path"], 30)
    database = os.path.realpath(os.path.expanduser(db.strip())) if rc == 0 and db.strip() else None
    details = {}
    if ids:
        id_query = " or ".join("id:" + '"' + i.replace('"', '""') + '"' for i in ids)
        args = ["show", "--format=json", "--body=false", "--entire-thread=false",
                "--exclude=false", "--", id_query]
        rc, out, err = run(cfg, args, SEARCH_TIMEOUT)
        if rc != 0:
            raise HostError(err.strip() or f"notmuch show : code {rc}")
        try:
            walk_show(json.loads(out or "[]"), details)
        except ValueError:
            raise HostError("Sortie JSON de notmuch show illisible")

    messages = []
    for i in ids:
        d = details.get(i) or {}
        h = d.get("headers") or {}
        files = d.get("filename") or []
        if isinstance(files, str):
            files = [files]
        messages.append({
            "id": i,
            "subject": clip(h.get("Subject")),
            "from": clip(h.get("From")),
            "to": clip(h.get("To")),
            "date": (d["timestamp"] * 1000) if isinstance(d.get("timestamp"), int) else None,
            "tags": d.get("tags") or [],
            "folders": mail_dirs([os.path.realpath(f) for f in files], database),
        })
    return {"messages": messages, "total": total, "offset": offset,
            "limit": limit, "commands": commands}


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
