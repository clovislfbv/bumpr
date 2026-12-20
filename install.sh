#!/bin/bash
# Installation de bumpr en une commande (Linux, macOS) : Node.js vérifié, commande « bumpr » globale, Ollama + qwen3:8b vérifiés.
# « bash install.sh --essai » affiche les commandes sans rien installer.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
RUN=""
[ "${1:-}" = "--essai" ] && RUN="echo [essai]"
MODEL="${BUMPR_MODEL:-qwen3:8b}"

echo
echo "  Installation de bumpr (agent local de réparation des dépendances)"
echo "  -----------------------------------------------------------------"

# 1. Node.js 20+
if command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ]; then
  echo "1/3  Node.js : $(node -v)"
else
  echo "1/3  Node.js 20 ou plus est nécessaire (« nvm install --lts » ou le paquet nodejs de ta distribution)."
  [ -n "$RUN" ] || exit 1
fi

# 2. Commande globale (lien vers ce dossier : un « git pull » suffit pour mettre à jour). Jamais sudo.
echo "2/3  Commande bumpr…"
PREFIX="$(npm config get prefix 2>/dev/null || echo /usr/local)"
if [ -z "$RUN" ] && { [ ! -w "$PREFIX/lib" ] || [ ! -w "$PREFIX/bin" ]; }; then
  echo "     Dossier global npm protégé : utilisation de ~/.local (sans sudo)."
  mkdir -p "$HOME/.local"
  npm config set prefix "$HOME/.local"
  grep -qs 'HOME/.local/bin' "$HOME/.bashrc" || printf '\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$HOME/.bashrc"
  export PATH="$HOME/.local/bin:$PATH"
fi
( cd "$HERE" && $RUN npm link --silent --no-fund --no-audit ) || $RUN npm install -g "$HERE" || { echo "     échec de l'installation"; exit 1; }
BIN="$(npm config get prefix)/bin"
if [ -z "$RUN" ] && ! command -v bumpr >/dev/null 2>&1; then
  echo "     bumpr est installé dans $BIN, qui n'est pas dans ton PATH. Ouvre un nouveau terminal ou lance :"
  echo "     export PATH=\"$BIN:\$PATH\""
fi

# 3. Ollama et le modèle
echo "3/3  Ollama et $MODEL…"
HOST="${OLLAMA_HOST:-http://localhost:11434}"
case "$HOST" in http*) ;; *) HOST="http://$HOST" ;; esac
if curl -s -m 5 "$HOST/api/tags" | grep -q "\"$MODEL\""; then
  echo "     $MODEL disponible sur $HOST"
elif command -v ollama >/dev/null 2>&1; then
  echo "     $MODEL absent : téléchargement…"
  $RUN ollama pull "$MODEL"
else
  echo "     Ollama introuvable : installe-le (https://ollama.com) puis « ollama pull $MODEL »."
fi

echo
echo "  Terminé ! Dans le dossier d'un projet :"
echo "    bumpr     audit + correction"
echo "    bumpr doctor     diagnostic sans rien modifier"
echo "    bumpr check      état d'Ollama et des outils"
echo
