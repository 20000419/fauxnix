# RFC: fauxnix roadmap to 1.0

Status: **superseded (milestones)** — v0.7–v0.9 shipped most tracks; the 1.0.0
plan now lives in [rfc-1.0-completeness-usability.md](rfc-1.0-completeness-usability.md).
The track analysis below remains valid history.
Supersedes the informal "next steps" notes scattered across #81/#111 and the
v0.4–v0.6 release notes. Process precedent: #111 (wave 2), #113/#114 (wave 3),
#115 (wave 4) — RFC first, independently reviewable PRs second, integration
rule from CONTRIBUTING throughout.

## Where we are (v0.6.0, 2026-08-19)

- **Surface**: ~106 translated commands + native passthrough; `if`/`for`
<<<<<<< HEAD
  compound commands; `${name:-word}`/`:+`/`:?`, `${name^^}`/`,,`, `${#name}`, `${name[n]}`,
=======
  compound commands; `${name:-word}`/`:=`/`:+`/`:?`, `${name#pat}`/`%`, `${#name}`, `${name[n]}`,
>>>>>>> origin/main
  backticks, `command -v`, pipeline `read`, dotenv `source`; loud rejects for
  the rest (see README "Known deviations" — the honest list).
- **Engine**: one resident powershell.exe per session (JSON-lines frames);
  warm tool calls 0.01–0.04s measured (15× vs per-command respawn); timeout
  kills the host, session cold-restarts.
- **Quality**: 135/135 tests (CI ~1min); differential corpus vs real Git Bash
  52/53 byte-identical (scratch-only today); two external audits' findings
  all closed; Glama A across the board.
- **Distribution**: npm `fauxnix-cli` (latest = code); 8 GitHub releases;
  Glama listed with quality score; 5 harness integrations documented and
  verified on real machines (Claude Code, Codex, OpenCode, Kimi, Qwen).

## Principles (unchanged, restated because they decide the roadmap)

1. **Deterministic translation, not emulation.** Same input → same PowerShell.
2. **Fail loud, never silently-wrong.** Every unsupported construct gets an
   actionable error at translate time. Deviations are documented, not hidden.
3. **Windows-native.** Real processes, real env, real cwd. No WSL, no VM,
   no bundled bash. Execution stays Windows-only; introspection tools
   (`fauxnix_translate`, `fauxnix_session`) work anywhere.
4. **Measured claims only.** Every perf/quality number we publish is
   reproducible from the repo. No telemetry — privacy is a feature.
5. **Agent-corpus-driven surface growth.** We add syntax that agents actually
   emit (evidence: benchmark transcripts, real usage), not bash-completeness
   for its own sake.

## Track A — language surface (waves 5+)

Ordered by observed agent emission frequency in our benchmark transcripts:

| # | Item | Notes | Target |
|---|---|---|---|
| A1 | `while`/`until`, `case x in ...) ;; esac`, `elif` | **On main (v0.7):** `while` / `until`, `case` with `;;`, and `elif`. **Merged:** [PR #282](https://github.com/20000419/fauxnix/pull/282) accepts a pipeline `while` only when the test is a single `read` or `read -r`. Any other `while` test fails at translate time. Pipeline `until` stays a parse error. Custom `IFS` and `read` options other than `-r` fail loud. Assigned names stay in the session (not a bash subshell). [PR #275](https://github.com/20000419/fauxnix/pull/275) adds `;&` and `;;&`; `;;`-only cases stay if/elseif. A lone `&` in an arm stays a syntax error. Adjacent, not this row: C-style `for ((init; cond; step))` is merged in [PR #280](https://github.com/20000419/fauxnix/pull/280) (`break N` / `continue N` still unsupported) | v0.7 |
| A2 | word-level `$((...))` arithmetic | **On main:** word-level `$((...))`. **Merged:** [PR #278](https://github.com/20000419/fauxnix/pull/278) adds the `((expr))` command and `+=`. No `declare -i`, so numeric `+=` is string concatenation. `for ((;;))` is #280, not this row | v0.7 |
| A3 | array assignment `A=(x y z)` + `${name//pat/str}`, `${name:off:len}` | **On main:** `A=(x y z)`, `${name//pat/str}`, scalar `${name:off:len}`. **Merged:** [PR #276](https://github.com/20000419/fauxnix/pull/276) adds `${name[@]:offset:length}`; [#302](https://github.com/20000419/fauxnix/pull/302) adds `${name[*]:offset:length}` (quoted form joins on IFS; unquoted splats). This PR adds `${name[i]:offset:length}` (substring of one element) plus `${name[i]:-word}` / `:+` / `:?` and `${name[i]/pat/str}`. Still rejected: `${name[i]:=word}`, `${name[i]#pat}`, and `${name[@]:-word}` | v0.8 |
| A4 | positional params `$1`/`$@`/`set --` | needed by sourced-script patterns; interacts with A6 | v0.8 |
| A5 | `$(cmd1; cmd2)` multi-segment substitution | translate-time recursion exists; segment plumbing is local | v0.8 |
| A6 | shell functions + real `source` of scripts | **Not wontfix. Functions merged in [PR #287](https://github.com/20000419/fauxnix/pull/287):** `name() { …; }`, `function name { …; }`, `function name() { …; }`, calls, recursion, dynamic `local`, and `return`. Still fail-loud, so this row is not done: real `source` of scripts (dotenv `NAME=VALUE` only), `export -f`, `unset -f`, `type -f`, subshell or `if`/`for`/`while`/`case` bodies, redirections on the definition, definitions in a pipeline, overriding builtins, `local -n` / `declare -g`, and a function call in a pipeline. A host restart drops function bodies. Do not mark `export -f` or general `source` as supported | open |
| A7 | heredocs | **Done. Merged [#270](https://github.com/20000419/fauxnix/pull/270).** `<<TAG`, `<<-TAG` (tab stripping), `<<'TAG'` (literal). Expanding bodies fail loud on backticks, backslash escapes, and a nested `<<` (quote the delimiter). Not a wontfix | done (#270) |

Rule for A-track waves: every accepted item lands with (a) translate-time
tests, (b) real-PowerShell integration tests, (c) a differential case against
Git Bash appended to the corpus (see C1), (d) README deviations updated.

## Track B — performance & lifecycle

| # | Item | Notes | Target |
|---|---|---|---|
| B1 | host prewarm on session create | hides the 1.1s cold-start from the first tool call (boot at MCP initialize, not at first bash call) | v0.7 |
| B2 | one-shot CLI spawn fallback | `fauxnix "cmd"` currently pays host boot (+0.2s vs v0.5); auto-detect single-command → spawn path | v0.7 |
| B3 | per-frame runspace `Stop()` | timeout currently kills the whole host; finer-grained cancel keeps the host warm | v0.8 |
| B4 | job-object tree kill | timeout grandchildren may survive today (documented); Windows job objects make kills hermetic | v0.8 |

## Track C — correctness & platform matrix

| # | Item | Notes | Target |
|---|---|---|---|
| C1 | differential corpus promoted into the repo | 52/53 cases live in scratch today; move to `test/differential/` with a Git-Bash-optional runner (`FAUXNIX_DIFF_ORACLE` env), grow toward 200 cases, run as a scheduled CI job. **On main the differential corpus is 404 cases**, merged in [#277](https://github.com/20000419/fauxnix/pull/277). The README figure is 404 | v0.7 |
| C2 | locale matrix | all real-PowerShell validation so far is one zh-CN box; CI (en-US) covers only part; add explicit zh-CN/en-US case set for error wording + encoding | v0.7 |
| C3 | PowerShell 7 (`pwsh`) compatibility tier | document deltas, allow `FAUXNIX_PS=pwsh`; PS 5.1 stays the contract | v0.8 |
| C4 | ARM64 in the CI matrix | GitHub has windows-11-arm runners; claim currently untested | v0.8 |

## Track D — distribution & adoption

| # | Item | Notes | Target |
|---|---|---|---|
| D1 | `fauxnix install --claude/--codex/--opencode/--kimi/--qwen` | one command per harness writing the right config (paths verified in our 5-harness matrix) | v0.7 |
| D2 | Smithery / PulseMCP / mcp.so submissions | web forms, listed in docs/promotion/targets.md | v0.8 |
| D3 | docs/examples per harness | runnable 5-minute quickstarts with expected output | v0.8 |
| D4 | awesome-claude-code | gate clears 2026-08-30 | v0.8 |

## Track E — process & governance

| # | Item | Notes | Target |
|---|---|---|---|
| E1 | RFC process mini-doc | this file + a CONTRIBUTING section: what warrants an RFC, template, maintainer turnaround | v0.7 |
| E2 | SECURITY.md | document the trust model (local agent shell, same as any harness Bash tool), the host protocol surface, kill semantics, curl SSRF guard, and how to report | v0.7 |
| E3 | release cadence | feature wave → minor, audit/fix → patch; npm publish stays maintainer-manual (2FA) | standing |

## Milestones

- **v0.7 — "script completeness + latency polish"**: A1, A2, B1, B2, C1, C2, D1, E1, E2
- **v0.8 — "execution contract + platform matrix"**: #129 host-protocol v2
  (typed frames, per-stream limits with explicit truncation markers,
  cancellation via runspace Stop + host health check, serialized lifecycle,
  dispose-on-close) and #130 CommandSpec fail-loud validation
  (destructive five first: cp -n / mv -n / touch -c / tee --append /
  find ! … -delete), plus A3, A4, A5, B3 (subsumed by #129), B4, C3, C4,
  D2, D3, D4. Post-v0.7 audit (#131) findings folded in: redirect fd
  ownership, native argv fidelity, syntax fail-loud (trailing `&&`, `;;`,
  `env -i`) as a small pre-v0.8 wave.
- **v1.0 — stability promise** (all of):
  - differential ≥ 95% byte-identical on a ≥ 200-case corpus (C1)
  - locale matrix green (zh-CN + en-US, C2); PS 7 tier documented (C3); ARM64 green (C4)
  - the 5 harnesses re-verified on their then-current versions with `fauxnix install`
  - SECURITY.md reviewed externally once
  - README/CHANGELOG complete; no known silent-wrong behaviors open
  - the CLI/MCP/session interfaces marked stable (semver from here)

## Non-goals (restated + additions)

- Becoming bash; POSIX certification; running on Linux/macOS hosts
- WSL, MSYS bundling, or shipping any bash runtime
- Telemetry of any kind; update nagging
- Sandboxing/policy beyond the current network guard (that belongs to the
  harness, not the shell)
- A7 heredocs as a non-goal (shipped in #270). A6 is not a wontfix: functions shipped in [#287](https://github.com/20000419/fauxnix/pull/287). `export -f` and sourcing general scripts stay out of scope

## Open questions (discuss on the tracking issue)

1. `case` with fallthrough (`;&`) — **supported**, merged in [PR #275](https://github.com/20000419/fauxnix/pull/275) (`;&` runs the next body without testing its pattern; `;;&` keeps testing the original word). A lone `&` in an arm (`echo A & ;;`) stays a syntax error.
2. Should B2's spawn fallback also serve `fauxnix check` (no host needed)?
3. Is a `--dry-run`/`fauxnix translate --explain` (annotated PS output for
   learning) worth D3's quickstarts, or scope creep?
4. Who else wants maintainer rights on npm (currently single-publisher)?
