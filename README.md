# bumpr: fix any project's dependencies with a single command

`bumpr` detects a project's ecosystems. It audits dependencies (known vulnerabilities, broken installations, outdated versions), upgrades packages, and **adapts the code when APIs change**. It verifies the result (installation, build, tests), reviews the patch, and asks for your approval.

Everything runs locally with **Ollama + `qwen3:8b`** (fallback: `qwen2.5:3b`). No source code is sent to a remote service. Only package names and versions are sent to public registries and OSV.dev.

This is the PatchPilot agent (planner, ReAct coder, reviewer, guardrails, and memory), moved from a synthetic benchmark to real package registries.

## Installation

```bash
cd bumpr && bash install.sh      # Node 20+, installs the global `bumpr` command, checks Ollama and qwen3:8b
bumpr check                      # Ollama, model, installed tools, and ecosystems in the current directory
```

Without installing: `node /path/to/bumpr/bin/bumpr.js`.

## Usage

```bash
bumpr                               # audit and fully fix the current project
bumpr doctor                        # diagnostics only: no changes and no LLM
bumpr "npm install fails with ERESOLVE" # describe a problem for the agent to handle
bumpr -y ../my-api                  # another directory, without confirmation
bumpr --dry-run                     # show the patch, then restore everything
bumpr --outdated                    # also handle dependencies that are one major version behind
bumpr --only frontend               # one subproject (or: npm, pip, cargo, etc.)
```

Exit codes: `0` fixed or nothing to do · `2` partial or escalated · `3` reverted or rejected · `1` error. They can be used in CI: `bumpr -y --no-review`.

## Ecosystems

| Ecosystem | Detection | Audit | Upgrade |
|---|---|---|---|
| Node.js | `package.json` (+ npm, pnpm, yarn, or bun lockfile) | `npm audit` / `pnpm audit`, otherwise OSV | `npm install x@v`, `pnpm/yarn/bun add`; indirect dependency: `overrides` / `resolutions` |
| Python | `requirements*.txt`, `pyproject.toml`, `uv.lock`, `poetry.lock` | `pip-audit` if available, otherwise OSV | pip (manifest + `.venv`, pinned prerequisites resynchronized), `uv add`, `poetry add` |
| Rust | `Cargo.toml` | OSV (`Cargo.lock`) | `cargo add` / `cargo update --precise` |
| Go | `go.mod` | OSV | `go get mod@v` + `go mod tidy` |
| PHP | `composer.json` | OSV (`composer.lock`) | `composer require -W` |
| Ruby | `Gemfile` | OSV (`Gemfile.lock`) | `Gemfile` + `bundle update --conservative` |
| Java/Kotlin | `pom.xml`, `build.gradle(.kts)` | OSV | edit the version (including Maven properties) |
| .NET | `*.csproj` | OSV | `dotnet add package` |

Monorepos are scanned two levels deep (e.g. `frontend/` with npm + `backend/` with pip). If an ecosystem's tool is missing, bumpr only audits that ecosystem.

### Expo (React Native)

A `package.json` that depends on `expo` is treated as an **Expo** project (labelled “Expo SDK 52 · npm”):

- **Checks**: `expo install --check` (SDK-compatible versions), `expo-doctor` (can be disabled with `--no-expo-doctor`), `tsc --noEmit` if a `tsconfig.json` exists, tests in a single run, and optionally `expo export --platform <web|android|ios>` (`--expo-export`).
- **Upgrades**: through `expo install package@version`. Versions outside the SDK's required range (`bundledNativeModules.json`) are rejected.
- **SDK upgrades**: disabled by default; with `--expo-sdk-upgrade`, bumpr installs the new `expo` version and then runs `expo install --fix`.
- **`android/` and `ios/` directories**: ignored (not detected as Gradle/CocoaPods projects). If they are version-controlled (the “bare” workflow), a note explains that their native dependencies are not managed.

Environment variables: `BUMPR_EXPO_DOCTOR=false`, `BUMPR_EXPO_EXPORT=web`, `BUMPR_EXPO_SDK_UPGRADE=true`.

### Broken installation (`ERESOLVE` conflicts)

If `install` fails initially, bumpr tries to repair it **before anything else**, without an LLM:

1. Parse the npm error (which package requires what, and from which package).
2. Align related package families (`@angular/*`, `@nestjs/*`, `@storybook/*`, `nx`, `vitest`, `react`/`react-dom`, `vue`) together on the same version; `@angular/cdk` and `material` are handled separately.
3. Resolve an out-of-range peer dependency by upgrading the required package, or the package that requires it.
4. Run one installation per round, for up to 6 rounds.
5. As a last resort, regenerate the lockfile (`--no-lock-regen` or `BUMPR_LOCK_REGEN=false` disables this).
6. If no solution works, restore `package.json` and the lockfile, then stop and explain the conflict instead of attempting more upgrades.

Disable this feature entirely with `BUMPR_REPAIR_INSTALL=false`.

### Grouped upgrades, nested copies, and unresolvable conflicts

- **Related packages move together.** Plan steps that belong to the same family (`@angular/*`, `@nestjs/*`, `nx`, `react`…) are executed as **one installation**, not one by one (which fails with `ERESOLVE` at every step). Other declared members of the family (e.g. `@angular/forms`, `@angular-devkit/build-angular`) are aligned on the same minor version, never downgraded. If the install still hits a peer conflict (`typescript`, `zone.js`…), the same deterministic repair as above runs *inside* the grouped upgrade. If it fails, `package.json` and the lockfile are restored.
- **Major framework jumps use the official migration tool.** If a family's anchor package (`@angular/core`) moves to a new major version, bumpr runs `ng update` instead of bumping packages by hand, **one major at a time** (19 → 20 → 21 → 22, as Angular requires), then adds a grouped upgrade for any package still below its target. A peer-dependency failure is retried once with `--force`; the project's own checks then decide. The commands are built from a whitelist in `src/migrate.js` (never from the model or the project), run without a shell, and `ng update` migrates the code too. The coder agent can call the same thing through the `framework_migrate` tool. Test files rewritten by a migration are put back as they were (tests stay protected), and on failure everything is restored and reinstalled.
- **No LLM turns wasted on a conflict nobody can solve.** When the deterministic upgrade is refused or ends in an unresolved `ERESOLVE`, the step is escalated immediately with the readable conflict (“X@1 requires Y@^2, but Z is installed”) instead of letting the coder loop on the same error.
- **Already fixed targets are skipped.** A step whose target is not above the installed version is reported as “déjà satisfait” instead of running an agent.
- **Nested vulnerable copies.** `npm audit` reports where each vulnerable copy lives. If only a nested copy (`node_modules/x/node_modules/pkg`) is vulnerable, bumpr tracks *that* version and fixes it with a `^` override, so the top-level copy is never downgraded.
- **Overrides must be accepted by the parents.** An override is refused when a package in the lockfile requires a range that excludes the new version (e.g. `vite@7` under `@angular/build@19` requiring `^6`). Upgrade the parent family first.
- **Smallest fix in the installed major.** When the advisories are fixed by a published version of the same major, it is preferred over the major jump suggested by `npm audit`. A fix that would require a downgrade is escalated.

Other guardrails: builds and tests are not run if installation fails; a step is never marked “successful” while installation is failing; plans that propose a downgrade or the vulnerable package's parent version are rejected; the agent has `upgrade_packages` for upgrading related packages in a single installation and cannot repeat a call that just failed. Package downgrades are not allowed.

## Workflow

1. **Baseline**: installation, `build`, `typecheck`, and `test` (inferred from the project). A `.venv` is created if needed.
2. **Audit**: find vulnerabilities and the lowest published fixed versions. Existing failed checks are also investigated if the error looks dependency-related.
3. **Safe fixes** (`npm audit fix`), reverted if they break a check.
4. **Plan**: the LLM produces typed JSON, which is validated in code (published candidate versions, complete coverage, escalation only when no fix is available). The LLM can replan at most twice; otherwise bumpr uses a deterministic plan.
5. **Execute each step**: the version upgrade is attempted deterministically first. If a check fails, the **coder agent** (ReAct, bounded to 20 turns) takes over. It receives the error, saved recipes, and **preselected release notes** (installed CHANGELOG, or the package's GitHub repository). A step is only accepted as complete if the checks actually pass. On failure, the step is reverted and escalated.
6. **Guardrails**: no regressions, unchanged tests (fingerprint), allowed paths, dangerous patterns in code and manifests (only *newly added* ones: code merely moved or re-indented by a migration is ignored, and a new hard-coded URL in code is a non-blocking warning), and targeted vulnerabilities actually fixed (only a targeted package left untouched, or a new serious vulnerability, blocks; indirect leftovers that are shrinking, e.g. `tar 6.2.1 → 7.5.24 (34 → 28 advisories)`, are listed in the report's Notes without cancelling the patch). Then the **read-only reviewer** checks the patch; its comments go back to the coder, for at most two rounds.
7. **Human decision** (`Y/n`, `--yes`, `--dry-run`). Rejecting the patch restores all changes.
8. **Memory**: validated migrations become reusable recipes (`~/.bumpr/memory.json`, `bumpr memory`).

Each run writes to `~/.bumpr/runs/<project>-<date>/`:

- `report.md`, suitable as a PR description: vulnerabilities, plan, steps, guardrails, review, diff, and tokens;
- `audit.jsonl`, a timestamped trace of every decision and tool call;
- `patch.diff`.

## Trust boundary (rules enforced in code, not just in the prompt)

- No access outside the project. Secret files (`.env`, keys, `.npmrc`, etc.) cannot be read.
- The agent cannot modify tests, lockfiles, CI, `.git`, `node_modules`, or `.venv`.
- Versions are changed through `upgrade_package`: only published versions are accepted, and only upgrades are allowed.
- There is no shell tool: commands are built by the ecosystem adapter and run without a shell. Tests and builds run without sensitive environment variables.
- Syntax is checked before writing (Python, JavaScript, JSON).
- Third-party documentation is treated as untrusted. Adding `postinstall` scripts, `git+`/URL dependencies, or package indexes is blocked by the guardrails.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama server |
| `BUMPR_MODEL` / `BUMPR_FALLBACK_MODEL` | `qwen3:8b` / `qwen2.5:3b` | models (the fallback is ignored if it is not installed) |
| `BUMPR_THINK` | `false` | Qwen3 reasoning (`--think`) |
| `BUMPR_NUM_CTX` | `16384` | context window |
| `BUMPR_MAX_STEPS` | `20` | agent turns per step (`--steps`) |
| `BUMPR_CMD_TIMEOUT` | `600` | maximum command duration (seconds) |
| `BUMPR_HOME` | `~/.bumpr` | reports and memory |

## Development

```bash
npm test     # 61 tests without an LLM or network, including a full run with a simulated LLM
```

`src/`: `cli.js` (command), `pipeline.js` (orchestration), `agents.js` (prompts, ReAct, plan, reviewer), `ecosystems.js` (adapters), `workspace.js` (restricted tools), `guard.js` (guardrails, diff, rollback), `registry.js` (registries, OSV, release notes), `llm.js` (Ollama client), `memory.js`, `report.js`.
