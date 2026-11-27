#!/bin/sh
# Installe (ou désinstalle avec --uninstall) l'hôte natif de l'extension
# thunderbird-notmuch pour l'utilisateur courant (Linux et macOS).
#
#   ./install.sh                 installe
#   ./install.sh --uninstall     désinstalle
#
# Variables facultatives : PYTHON (interpréteur), NOTMUCH (binaire notmuch).
set -eu

HOST_NAME="thunderbird_notmuch"
EXTENSION_ID="notmuch-search@thierry-deutsch.github.io"

SRC_DIR=$(cd "$(dirname "$0")" && pwd)
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/thunderbird-notmuch"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/thunderbird-notmuch"
HOST_PATH="$DATA_DIR/notmuch_host.py"

case "$(uname -s)" in
  Darwin) MANIFEST_DIRS="$HOME/Library/Application Support/Mozilla/NativeMessagingHosts" ;;
  *)      MANIFEST_DIRS="$HOME/.mozilla/native-messaging-hosts" ;;
esac

if [ "${1:-}" = "--uninstall" ]; then
  rm -f "$HOST_PATH"
  rmdir "$DATA_DIR" 2>/dev/null || true
  rm -f "$MANIFEST_DIRS/$HOST_NAME.json"
  echo "Hôte natif désinstallé (configuration conservée dans $CONF_DIR)."
  exit 0
fi

PYTHON="${PYTHON:-$(command -v python3 || true)}"
if [ -z "$PYTHON" ]; then
  echo "Erreur : python3 introuvable (définissez PYTHON=/chemin/vers/python3)." >&2
  exit 1
fi

mkdir -p "$DATA_DIR" "$MANIFEST_DIRS"

# Copie de l'hôte avec un shebang absolu : Thunderbird lancé depuis le
# bureau n'a pas toujours le même PATH qu'un terminal.
{
  echo "#!$PYTHON"
  tail -n +2 "$SRC_DIR/notmuch_host.py"
} > "$HOST_PATH"
chmod 755 "$HOST_PATH"

# Manifeste natif (le chemin doit être absolu sous Linux et macOS).
"$PYTHON" - "$MANIFEST_DIRS/$HOST_NAME.json" "$HOST_PATH" "$HOST_NAME" "$EXTENSION_ID" <<'EOF'
import json, sys
dest, path, name, ext = sys.argv[1:5]
with open(dest, "w", encoding="utf-8") as fh:
    json.dump({
        "name": name,
        "description": "Pont entre Thunderbird et notmuch",
        "path": path,
        "type": "stdio",
        "allowed_extensions": [ext],
    }, fh, indent=2)
    fh.write("\n")
EOF

# Configuration initiale : on mémorise le chemin de notmuch trouvé ici.
if [ ! -f "$CONF_DIR/config.json" ]; then
  NOTMUCH="${NOTMUCH:-$(command -v notmuch || true)}"
  mkdir -p "$CONF_DIR"
  if [ -n "$NOTMUCH" ]; then
    printf '{\n  "notmuch": "%s",\n  "env": {}\n}\n' "$NOTMUCH" > "$CONF_DIR/config.json"
  else
    printf '{\n  "env": {}\n}\n' > "$CONF_DIR/config.json"
    echo "Attention : notmuch introuvable dans le PATH ; renseignez \"notmuch\" dans $CONF_DIR/config.json" >&2
  fi
fi

echo "Hôte installé :      $HOST_PATH"
echo "Manifeste natif :    $MANIFEST_DIRS/$HOST_NAME.json"
echo "Configuration :      $CONF_DIR/config.json"
