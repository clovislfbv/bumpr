# bumpr : réparer les dépendances de n'importe quel projet, en une commande

`bumpr` détecte les écosystèmes d'un projet. Il audite les dépendances (failles connues, installations cassées, versions obsolètes), monte les versions puis **adapte le code quand l'API change**. Il vérifie le résultat (installation, build, tests), fait relire le correctif et te demande validation.

Tout tourne en local avec **Ollama + `qwen3:8b`** (repli : `qwen2.5:3b`). Aucun code n'est envoyé à un service distant. Seuls les noms et versions de paquets sont transmis aux registres publics et à OSV.dev.

C'est l'agent de PatchPilot (planificateur, codeur ReAct, relecteur, garde-fous, mémoire), sorti du banc d'essai synthétique et appliqué aux vrais registres.

## Installation

```bash
cd bumpr && bash install.sh      # Node 20+, commande « bumpr » globale, vérifie Ollama et qwen3:8b
bumpr check        # Ollama, modèle, outils installés, écosystèmes du dossier courant
```

Sans installation : `node /chemin/vers/bumpr/bin/bumpr.js`.

## Utilisation

```bash
bumpr       # audit + correction complète du projet courant
bumpr doctor       # diagnostic seul : rien n'est modifié, pas de LLM
bumpr "npm install échoue avec ERESOLVE" # décrire un problème : l'agent s'en charge
bumpr -y ../mon-api       # autre dossier, sans confirmation
bumpr --dry-run    # montre le correctif puis remet tout en l'état
bumpr --outdated   # traite aussi les dépendances en retard d'une majeure
bumpr --only frontend            # un seul sous-projet (ou : npm, pip, cargo…)
```

Codes de sortie : `0` corrigé ou rien à faire · `2` partiel ou escalade · `3` annulé ou rejeté · `1` erreur. Ils sont utilisables en CI : `bumpr -y --no-review`.

## Écosystèmes

| Écosystème | Détection | Audit | Montée de version |
|---|---|---|---|
| Node.js | `package.json` (+ verrou npm, pnpm, yarn, bun) | `npm audit` / `pnpm audit`, sinon OSV | `npm install x@v`, `pnpm/yarn/bun add` ; dépendance indirecte : `overrides` / `resolutions` |
| Python | `requirements*.txt`, `pyproject.toml`, `uv.lock`, `poetry.lock` | `pip-audit` si présent, sinon OSV | pip (manifeste + `.venv`, prérequis épinglés resynchronisés), `uv add`, `poetry add` |
| Rust | `Cargo.toml` | OSV (`Cargo.lock`) | `cargo add` / `cargo update --precise` |
| Go | `go.mod` | OSV | `go get mod@v` + `go mod tidy` |
| PHP | `composer.json` | OSV (`composer.lock`) | `composer require -W` |
| Ruby | `Gemfile` | OSV (`Gemfile.lock`) | `Gemfile` + `bundle update --conservative` |
| Java/Kotlin | `pom.xml`, `build.gradle(.kts)` | OSV | édition de la version (propriétés Maven comprises) |
| .NET | `*.csproj` | OSV | `dotnet add package` |

Les monorepos sont parcourus sur deux niveaux (ex. `frontend/` en npm + `backend/` en pip). Si l'outil d'un écosystème est absent de la machine, bumpr se limite à l'audit de cet écosystème.

### Expo (React Native)

Un `package.json` qui dépend de `expo` est traité comme un projet **Expo** (libellé « Expo SDK 52 · npm ») :

- **Vérifications** : `expo install --check` (versions compatibles avec le SDK), `expo-doctor` (désactivable : `--no-expo-doctor`), `tsc --noEmit` s'il y a un `tsconfig.json`, les tests en une seule passe, et en option `expo export --platform <web|android|ios>` (`--expo-export`).
- **Montées de version** : via `expo install paquet@version`. Une version hors de la plage imposée par le SDK (`bundledNativeModules.json`) est refusée.
- **Changement de SDK** : refusé par défaut ; avec `--expo-sdk-upgrade`, bumpr installe la nouvelle version de `expo` puis lance `expo install --fix`.
- **Dossiers `android/` et `ios/`** : ignorés (pas détectés comme projets Gradle/CocoaPods). S'ils sont versionnés (workflow « bare »), une note signale que leurs dépendances natives ne sont pas gérées.

Variables : `BUMPR_EXPO_DOCTOR=false`, `BUMPR_EXPO_EXPORT=web`, `BUMPR_EXPO_SDK_UPGRADE=true`.

### Installation cassée (conflits `ERESOLVE`)

Si `install` échoue au départ, bumpr la répare **avant tout le reste**, sans modèle :

1. lecture de l'erreur npm (qui exige quoi, de quel paquet) ;
2. les familles de paquets liés (`@angular/*`, `@nestjs/*`, `@storybook/*`, `nx`, `vitest`, `react`/`react-dom`, `vue`) sont alignées ensemble sur la même version ; `@angular/cdk` et `material` restent à part ;
3. une dépendance paire hors plage est corrigée en montant le paquet exigé, ou le paquet qui l'exige ;
4. une seule installation par tour, jusqu'à 6 tours ;
5. en dernier recours, le verrou est régénéré (`--no-lock-regen` ou `BUMPR_LOCK_REGEN=false` pour l'interdire) ;
6. si rien ne marche, `package.json` et le verrou sont remis en l'état, et bumpr s'arrête avec le conflit expliqué au lieu d'enchaîner les montées.

Désactivation complète : `BUMPR_REPAIR_INSTALL=false`.

Autres garde-fous : build et tests ne sont pas lancés si l'installation échoue ; une étape n'est jamais « réussie » tant que l'installation échoue ; le plan est refusé s'il propose une descente de version ou la version du paquet parent pour un paquet vulnérable ; l'agent dispose de `upgrade_packages` (montée groupée en une seule installation) et n'a pas le droit de répéter un appel qui vient d'échouer.

## Déroulé

1. **État initial** : installation, `build`, `typecheck` et `test` (déduits du projet). Un `.venv` est créé si besoin.
2. **Audit** : failles avec la plus petite version corrective publiée. Les vérifications déjà cassées sont aussi relevées si l'erreur ressemble à un problème de dépendances.
3. **Correctifs sans risque** (`npm audit fix`), annulés s'ils cassent une vérification.
4. **Plan** : le LLM produit un JSON typé, puis du code le valide (versions candidates réellement publiées, couverture complète, escalade seulement sans correctif). Le LLM a au plus 2 replanifications, sinon bumpr applique un plan déterministe.
5. **Exécution par étape** : la montée de version est d'abord déterministe. Si une vérification casse, l'**agent codeur** (ReAct borné à 20 tours) prend le relais. Il reçoit l'erreur, les recettes mémorisées et les **notes de version pré-sélectionnées** (CHANGELOG installé, sinon celui du dépôt GitHub du paquet). Un « terminé » n'est accepté que si les vérifications passent vraiment. En cas d'échec, l'étape est annulée et escaladée.
6. **Garde-fous** : non-régression, tests inchangés (empreinte), chemins autorisés, motifs dangereux dans le code et les manifestes, failles ciblées réellement corrigées. Puis le **relecteur** (lecture seule) ; ses remarques renvoient au codeur, en 2 tours au maximum.
7. **Décision humaine** (`O/n`, `--yes`, `--dry-run`). En cas de rejet, retour arrière complet.
8. **Mémoire** : les migrations validées deviennent des recettes réutilisables (`~/.bumpr/memory.json`, `bumpr memory`).

Chaque exécution écrit dans `~/.bumpr/runs/<projet>-<date>/` :

- `report.md`, utilisable comme description de PR : failles, plan, étapes, garde-fous, relecture, diff, tokens ;
- `audit.jsonl`, la trace horodatée de chaque décision et de chaque appel d'outil ;
- `patch.diff`.

## Frontière de confiance (règles appliquées en code, pas en prompt)

- Aucun accès hors du projet. Les fichiers secrets (`.env`, clés, `.npmrc`…) sont illisibles.
- Ni les tests, ni les fichiers de verrouillage, ni la CI, ni `.git`, ni `node_modules` / `.venv` ne peuvent être modifiés par l'agent.
- Les versions passent par `upgrade_package` : il n'accepte que des versions publiées, et seulement des montées (sauf en réparation d'une installation cassée).
- Il n'existe aucun outil shell : les commandes sont construites par l'adaptateur et lancées sans shell. Les tests et builds tournent sans les variables d'environnement sensibles.
- Contrôle de syntaxe avant écriture (Python, JavaScript, JSON).
- La documentation tierce est marquée comme non fiable. Les ajouts de scripts `postinstall`, de dépendances `git+`/URL ou d'index de paquets sont bloqués par les garde-fous.

## Configuration

| Variable | Défaut | Rôle |
|---|---|---|
| `OLLAMA_HOST` | `http://localhost:11434` | serveur Ollama |
| `BUMPR_MODEL` / `BUMPR_FALLBACK_MODEL` | `qwen3:8b` / `qwen2.5:3b` | modèles (le repli est ignoré s'il n'est pas installé) |
| `BUMPR_THINK` | `false` | raisonnement de Qwen3 (`--think`) |
| `BUMPR_NUM_CTX` | `16384` | fenêtre de contexte |
| `BUMPR_MAX_STEPS` | `20` | tours de l'agent par étape (`--steps`) |
| `BUMPR_CMD_TIMEOUT` | `600` | délai max d'une commande (s) |
| `BUMPR_HOME` | `~/.bumpr` | rapports et mémoire |

## Développement

```bash
npm test     # 13 tests sans LLM ni réseau, dont un parcours complet avec un LLM simulé
```

`src/` : `cli.js` (commande), `pipeline.js` (orchestration), `agents.js` (prompts, ReAct, plan, relecteur), `ecosystems.js` (adaptateurs), `workspace.js` (outils confinés), `guard.js` (garde-fous, diff, retour arrière), `registry.js` (registres, OSV, notes de version), `llm.js` (client Ollama), `memory.js`, `report.js`.
