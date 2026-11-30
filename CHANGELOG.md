# Changelog

## v2.3.0 — 2026-11-30

Language-surface release: seventeen features over v2.2.0 — heredocs, background jobs, bash
functions, and the largest single-day command-parity push in the project's history (a
15-parallel-PR campaign, #275–#289, each verified against the Git Bash GNU oracle before
merging). Tests 1469 → 1936; differential corpus 270 → 404 cases.

**New language constructs**

- **Heredocs** (#270): `<<TAG`, `<<-TAG` (leading-tab stripping), `<<'TAG'` (literal).
  Unquoted bodies expand `$var`/`${...}`/`$(cmd)` per line; backslash escapes and backticks
  fail loud pointing at the quoted form. Multiple heredocs: bodies consumed in order, last
  wins as stdin (bash). Bodies never parse as commands.
- **Background jobs** (#272): `cmd &` runs the pipeline in its own PowerShell process;
  `$!` reports the PID; `wait` / `wait <pid>` collect with bash exit semantics (0 / child
  code / 127). Honest boundaries: no job control, `&` scoped to one standalone command,
  output redirects and stdin feeds with `&` fail loud, unredirected output is discarded.
- **Shell functions** (#287): `name() { …; }` and `function name`, recursion, dynamic
  `local`, and `return`. Plain assignments inside a function stay global (bash semantics).
  Still fail-loud: `export -f`, `unset -f`, subshell bodies, overriding builtins.
- **C-style `for ((init; cond; step))`** (#280) via the fx-arith engine; `break N` /
  `continue N` stay unsupported.
- **Case fallthrough** (#275): `;&` runs the next arm's body with no pattern test, `;;&`
  resumes matching later patterns — flags, not a loop, so `break`/`continue` still hit
  the enclosing loop.
- **Scalar and array `+=`** (#278): `A+=x` appends, `A+=(y z)` appends elements,
  `((expr))` as a bare arithmetic command. No `declare -i`: `A+=2` is string concat.
- **`${name[@]:offset:length}`** (#276): subarray slices with negative offsets;
  `${name[*]:…}` and `${name[i]:offset:length}` stay rejected.
- **`while read` as a pipeline stage** (#282): `cat f | while read x; do …; done`,
  including `read -r` and field splitting. Partial tail lines skip the body like bash
  (single-object streams still enter once — documented deviation).

**Command parity**

- **awk control flow and builtins** (#284, #288): `if/else`, `while`, C-style `for`,
  ternary; `sub`/`gsub`/`split`/`sprintf`/`index`/`int`/`length` with mutation semantics.
- **`grep -P`** (#285): conservative PCRE→.NET translation (named groups, `\d` classes,
  lookbehind); unrecognized PCRE constructs fail loud.
- **Glob operands for `du`/`find`/`touch`/`chmod`/`chown`** (#283): unquoted `*` expands,
  quoted stays literal; `ln` creates literal paths.

**Correctness and infrastructure**

- **Pipe transport fixes** (#286, closes #271): trailing newlines survive line-oriented
  stages (`echo hi | cat | wc -c` = 3 like GNU; chained-cat md5sum byte-identical), and
  native passthrough stdin no longer gets a UTF-8 BOM (`echo x | od -c` is clean).
- **GA launcher stub pipeline** (#273, #274, #281): `native/facade-stub.c` (63 KB
  replaces the ~85 MB SEA copy), MSVC x64 + ARM64 CI builds with SHA256SUMS and a routing
  round-trip smoke, release fetch script with checksum verification, and the facade-parity
  benchmark (T6/T7 gate). Code signing remains a documented no-op pending a certificate.
- **`doctor --strict`** (#279): harness/facade anomalies fold into the exit code;
  LanguageMode and effective ExecutionPolicy reported; spawn-safe launcher recognized
  under custom server keys.
- **Differential corpus 270 → 404** (#277), all oracle-generated; divergences recorded,
  not silently accepted.

1990 tests listed (1936 passed on this Windows host). npm: `npm i -g fauxnix-cli`

## v2.2.0 — 2026-11-06

Safety and parity release, driven by the six-issue external audit (#255–#260) with five
contributor PRs (#261–#265, by vulragrag-star) and three maintainer PRs (#266–#268). Every
fix was verified on a real Windows host against the Git Bash GNU oracle before merging.

- **`rm` cannot nuke a drive or traverse links anymore** (#255, #261): GNU `--preserve-root`
  is enforced by default (`rm -rf /` refuses with the exact GNU message pair), `.`/`..`
  operands are refused, canonicalization failures fail closed, and directory
  symlinks/junctions are removed as links — never recursing into their targets (Windows
  PowerShell 5.1's `Remove-Item -Recurse` follows them).
- **Quoted globs are literal, like bash** (#255, #266): `rm 'a*b'` deletes nothing and
  reports the literal name (it previously deleted every match — live-verified
  over-deletion); only unquoted glob characters expand, quoted variable expansions are
  escaped at runtime (`"$d"/*`), and unmatched literals keep their shell spelling in
  error messages. Applies to ls/cp/mv/rm/stat/file and the cat/grep/sed/awk/uniq family.
- **`$HOME` is session-scoped** (#255, #266): assignments, `env -u` and `unset` are
  honored; tilde follows the session value. `HOME=/x; rm -rf "$HOME"` now targets the
  override, not the real profile.
- **File creation is literal** (#255, #266): mkdir/touch use .NET literal paths —
  `touch 'Env:\X'` errors exactly like GNU instead of silently creating a PowerShell
  provider object (an environment variable).
- **GNU-accurate IO errors** (#255, #262): rm/touch failures map through the exception
  chain to coreutils' strerror text (sharing violation → "Device or resource busy",
  path-too-long, not-a-directory, …); the localized .NET message never leaks.
- **unzip is zip-slip-proof** (#257, #264): every entry is validated before anything is
  written (rooted, `..`, drive-qualified, NTFS streams, reserved device names, and
  symlink/junction redirection below the destination are all refused with named errors;
  exit 1, zero bytes written).
- **Session state left anywhere is history** (#256, #263): one private per-session temp
  directory (96-bit CSPRNG name + owner PID) replaces scattered `%TEMP%` files holding
  full environment snapshots; CLI/facade clean up on exit and signals, the PowerShell
  host removes its own directory at stdin EOF, and later processes sweep stale
  directories of dead owners.
- **sed/awk printf at full GNU parity** (#258, #265): `sed 's/a/[\0]/'` produces the whole
  match, `\1` followed by a digit is a group reference plus literal digit; awk `%05d`,
  `%.3d`, `%x`, `%X`, `%o`, `%i` (flags, precision, sign-in-width) are byte-identical to
  gawk via a dedicated runtime formatter.
- **Front door fixed** (#259, #267): `fauxnix --help/-h/help` works on any OS without
  spawning PowerShell; multi-token argv quoting survives reassembly
  (`fauxnix translate echo "a  b"`); the facade answers `--version` after leading flags;
  `doctor` reports Kimi and flags bare-shim launchers.
- **Release hygiene under a gate** (#260, #268): `release:check` fails on README drift
  (version sentence vs package.json, advertised test count vs `vitest list`); the SEA
  build is warning-free; the gzip lease decoder also stops on stdin `close` (#240
  hardening).

1469 tests. npm: `npm i -g fauxnix-cli`

## v2.1.1 — 2026-10-22

Correctness patch.

- **`1>`, `1>>`, and `>&2` now work** (#250, first contribution by notlakshitha, #251): `1>f`/`1>>f`
  are exactly `>f`/`>>f`, bare `>&2` is `1>&2` — all byte-verified against the Git Bash oracle.
  Genuinely unsupported descriptors fail with a named, actionable error
  (`fauxnix: unsupported redirect: 3>`) instead of misleading parse noise. Adjacent-word
  (`file1>out`), quoted digits, and the non-last-stage redirect restriction are unchanged.
- **Host pipe failures are contained** (#246): a resident host closing stdin after handshake now
  surfaces as a controlled `infrastructureError` result and the next invocation transparently
  starts a fresh host; protocol stdout and native stderr must both complete before a request ends.

1363 tests. npm: `npm i -g fauxnix-cli`

## v2.1.0 — 2026-10-12

The native-shell facade ships (RFC #224), and two correctness fixes land.

- **`fauxnix install --claude-shell` (experimental):** build a fauxnix-backed `bash.exe` and
  point `CLAUDE_CODE_GIT_BASH_PATH` at it — Claude Code's **built-in Bash tool** then runs on
  fauxnix with zero MCP round trips. Verified end-to-end against a live Claude Code session
  (protocol captured and adapted: one-shot `bash -c` shapes, harness command scaffolding,
  cwd markers, snapshot stubs; `--version` discloses the fauxnix identity). `--claude-shell-off`
  restores the previous setting; `fauxnix doctor` reports launcher status. The launcher is
  stub-first (#242 tracks the GA prebuilt stub); the fallback is a Node SEA copy (~85 MB).
- **`break` / `continue`** translate to loop control with bash status-0 semantics — bare,
  guarded (`cmd && break`), and inside case arms; multi-level N, pipelines, and top-level use
  fail loud. while/until tests now start each iteration's chain fresh (a `true`-only test no
  longer inherits the previous body's failure — loops terminated an iteration early).
- **Fresh chain state inside control-flow bodies (#238, first external bug report, by
  vishalhabib99):** every completed command updates `$?` and each element's own `&&`/`||`
  chain starts fresh — resets live inside the guards, and body-entry `$?` reads the test's
  status. Differential corpus: **269/270 identical (99.6%)**.
- **Differential corpus through the facade entry:** a strided + control-flow sample (58 cases)
  runs through real `facade -c` processes vs the Git Bash oracle on one CI lane —
  100% identical at introduction.
- **gzip lease race (#240):** ending a Windows pipe with no prior write intermittently never
  delivered EOF; the lease release now force-destroys the handle (production leases close via
  process death and were unaffected).
- **Command-substitution and iteration-boundary status isolation (#241):** `$(…)` no longer
  leaks its execution status into the outer command (assignment-only commands commit the last
  substitution's status; others keep their own); while/until conditions start each iteration's
  execution state fresh while the next condition sees the completed body through `$?`; for-loop
  bodies carry their final status into the next iteration's `$?`.
- **Loop snapshots survive `continue` (#244):** body status snapshots live in `finally` blocks,
  and the facade launcher fingerprints mode/stub/bundle inputs with content hashes — stale
  launchers rebuild, missing selected stubs fail loudly.
- **gzip lease shutdown under backpressure (#245):** the Windows decoder writes stdout through
  an off-thread fs writer so the lifetime-pipe EOF is never starved by blocked pipe writes, and
  the abandoned-helper fallback terminates the owned helper directly (the production-grade
  resolution of the #240 race; the test-side lease release remains as belt-and-suspenders).
- **Shell lexical boundaries in `for` lists (#247):** reserved words are ordinary list elements
  before the header separator (`for x in do; do …` iterates the literal `do`), and quoting
  anywhere in `NAME=value` makes it a command word rather than an assignment.
- **Output semantics restored (#248):** `ls` human-readable sizes, `uniq -d`/`-u` selection and
  formatting independence, and `tac` byte order — all oracle-verified.
- U-8 first-frame guard widened to 1500ms (its job is catching 10x spawn fallbacks; ARM lanes
  measured 877ms under full parallel load). Warm p50 <50ms stays strict.

1346 tests. npm: `npm i -g fauxnix-cli`

## v2.0.0 — 2026-10-05

This major version raises the Node baseline and makes file replacement and archive
validation contracts explicit. Migration guide: [docs/releases/v2.0.0.md](docs/releases/v2.0.0.md).

### Breaking changes and migration

- **Node.js >=22.20.0 required.** Node 18/20 fail early with a clear diagnostic. Upgrade
  Node before installing v2; use a current Node 22/24 LTS patch for development. The exact
  22.20.0 floor and engine-strict source/packed installation are CI gates.
- **Safe `mv` replacement:** existing regular files are replaced on the same volume using
  the Windows rename API without predeleting the destination. Same-file hardlink aliases,
  leaf reparse-point replacement, cross-volume replacement and replacing an existing empty
  directory are explicitly refused with originals retained. `-f` does not bypass these
  limits; `-n` still skips existing targets. Absent-target cross-volume moves retain
  PowerShell behavior and are not transactional. See [the move RFC](docs/rfc-safe-file-move.md).
- **Strict gzip decoding:** truncation, checksum errors and trailing non-gzip garbage now
  fail before decoded stdout or destination commit. Concatenated members are supported.
  This intentionally rejects some archives previously accepted by the .NET decoder and
  treats trailing garbage more strictly than GNU gzip. Text stdout needs decoded-size
  temporary disk space; standalone translated scripts need supported `node.exe` on PATH.
  See [the gzip RFC](docs/rfc-strict-gzip.md).

### Correctness and robustness

- Preserve existing destinations on failed file/archive operations; retain file identity
  checks and source metadata for supported replacements. Validate gzip output before
  deleting its archive and terminate its read-only decoder when its PowerShell owner exits.
- Correct supported option-value parsing, shell quoting/newline continuation and command
  substitution, Unicode character counting, text option ordering, `stat --printf` text
  escapes/newlines, stable sort ties and adjacent awk `printf` output fragments.
- Respect cold-start cancellation and invocation deadlines, clean up failed sessions and
  MCP startup, preserve CLI output drainage and improve byte-aware output clipping.
- Add the experimental native shell facade from #226, retain batch host-timeout configuration,
  and clean build output before packaging so removed modules cannot leak into tarballs.
- Add test TypeScript checks, package installation checks and the six-lane Windows matrix
  (x64 PS5.1, x64 PS7, ARM64 PS5.1; Node 22.20.0/current 24), with portable current-LTS
  tests and real unsupported-Node rejection checks.

### Verification and limits

The pre-version implementation at `5c3f746` passed all 11 [main CI jobs](https://github.com/20000419/fauxnix/actions/runs/36709275811):
1,044 tests passed with no skips on Windows x64 PS5.1 / Node 22.20.0. Other x64 lanes
passed 1,041 with three oracle skips; ARM64 passed 1,040 with those skips plus unavailable
second-volume coverage. Portable Linux passed 577 with 467 platform/oracle skips.
Versioned release-candidate CI is a separate gate; these figures do not claim publication.

The unchanged 270-case primary corpus matches 269 cases; 41 supplementary cases pass
separately. Historical 253-case percentages are not directly comparable. No new soak,
network-filesystem, race-proof transaction or arbitrary binary text-pipeline guarantee is
claimed. Native helper compilation and Node decoder startup add cost; no blanket speedup
claim. Full migration guidance: [v2.0.0 notes](docs/releases/v2.0.0.md).

## v1.0.0 — 2026-09-21

**The stability release.** 1.0 means: interfaces (CLI, MCP tools, session semantics) are
stable under semver from here, and the claim "an agent trained on bash can work on Windows
through fauxnix without noticing it isn't bash" is verifiable from this repository alone.

Since v0.13.0:

- **GNU rendering at process boundaries** (#225, fixes #222/#223): stderr is
  newline-terminated like GNU tools, so `2>&1` merges keep the separating newline; and the
  cwd renders POSIX-form (`/d/foo`) across `pwd`, `$PWD`, `$OLDPWD`, `dirs`, and the `cd -`
  echo. Differential oracle: **250/253 byte-identical (98.8%)** vs real Git Bash.
- **Widenable host ready timeout** (#221, for #220): `FAUXNIX_HOST_READY_TIMEOUT_MS` widens
  the 30s first-ready budget on contended CI runners; shipped default unchanged.

1.0 gate evidence (all in-repo):

- 14-day rc.1 soak (2026-09-07 → 09-21) with **zero P1/P2 findings**
- differential corpus: 253 cases, ≥95% gate — currently **98.8%**; two consecutive green
  **scheduled** oracle runs (2026-09-07, 2026-09-14)
- locale matrix (zh-CN + en-US error wording pinned), ARM64 lane, PS 5.1 + PS 7 lanes green
- release-check gate: clean tagged commit, CHANGELOG↔package.json lockstep
- second external audit round: invited 2026-09-07; no response by ship date — recorded here
  honestly. The automated gates above carried the release; the audit invitation stays open
  for a post-1.0 pass.

449 tests (+1 environment-skipped). 109 translated commands. 21 releases in 35 days.
npm: `npm i -g fauxnix-cli`

## v0.13.0 — 2026-09-10

Post-rc.1 batch: the multi-step MCP round-trip tax, addressed (#215-#219, by vulragrag-star):

- **`bash_batch` MCP tool** (#215, RFC #214): preplanned multi-step workflows execute
  in one MCP round trip — every step compiles before anything runs, the plan executes
  atomically in the resident session, each step returns a structured result, and the
  default stops on the first nonzero exit. Use it when the command sequence is already
  known; keep separate `bash` calls when the model must inspect one result before
  deciding the next command.
- **awk literal field assignment** (#217): `$1=$1`-style assignments rebuild the record
  (the classic whitespace-normalize idiom now works).
- **Resident session checkpoints** (#218): compiled session state is checkpointed and
  reused instead of re-derived, cutting warm-call latency further; mixed-case Windows
  MCP launch environments are preserved.
- **`ls` multi-operand directory context** (#216): listings across several directories
  keep per-operand directory context instead of collapsing to the last one.
- **README v2** (#219): zero-install `npx` quickstart above the fold, agent-connect-first
  install section, comparison table (vs Git Bash / WSL / raw PowerShell), honest
  "if Git Bash works for you, keep it" framing.

445 tests (+1 environment-skipped). 253-case Git Bash differential corpus. npm: `npm i -g fauxnix-cli`

## v0.12.0 — 2026-09-03

Roadmap v2 complete — all 19 items shipped (#172-#192, by r3wretrhy and vulragrag-star):

- C-1: while/until/case (fallthrough loud-rejects)
- C-2: arrays + ${name//pat/str} + ${name:off:len}
- C-3: positional parameters (set -- / $1 / "$@" / shift / $0)
- C-4: multi-segment $(cmd1; cmd2)
- C-5: agent-daily-60 CommandSpec
- C-6: per-stage fd ownership (non-last-stage redirects now execute)
- C-7: differential corpus at 253+ cases (target was 200)
- U-1: fauxnix install --harness
- U-2: fauxnix doctor
- U-3: error alternatives (CI-enforced)
- U-4: quickstarts x5
- U-5: PS7 tier (FAUXNIX_PS=pwsh)
- U-6: ARM64 CI
- U-7: locale matrix (zh-CN + en-US error wording pinned)
- U-8: perf guard (warm p50 <50ms in CI)
- T-1: SECURITY.md
- T-2: RFC rule in CONTRIBUTING
- T-3: release checklist gate (this changelog entry satisfies it)

389+ tests. 253-case Git Bash differential corpus. npm: `npm i -g fauxnix-cli`
## v0.11.0 — 2026-09-02

Roadmap v2 waves 2+3 in one night (all by r3wretrhy, #181-#191):

- **C-1 complete**: `while`/`until` loops (#182) and `case ... esac` with
  pattern alternatives `a|b)`, `*` default, `;;` only — `;&`/`;;&` fallthrough
  fails loud with an alternative (#190)
- **C-2**: array assignment `A=(x y z)` persisting via the FAUXNIX_ARRS
  sidecar; `${name//pat/str}` global/first replace and `${name:off:len}`
  slices including negative offsets (#191)
- **C-3**: session-scoped positional parameters — `set -- a b`, `$1`..`$n`,
  `$#`, `"$@"`, `shift`, `$0` = tool name, reset clears (per the accepted
  mini-RFC) (#185)
- **U-1**: `fauxnix install --claude/--codex/--opencode/--kimi/--qwen` —
  idempotent, preserves unrelated config keys, refuses invalid JSON instead
  of clobbering (#183)
- **U-3**: every loud-reject carries a one-line alternative (grep-enforced
  in CI) (#184)
- **U-4**: harness quickstarts docs/examples/ x5 (#187)
- **U-8**: perf guard in CI — warm p50 <50ms, first-frame <400ms (#181)
- **C-5**: archive family (gzip/gunzip/zcat/zip/unzip) spec'd (#188)
- **C-7**: corpus grown to 126 cases; weekly oracle workflow (#189)
- Integration fixes by maintainer: isAmpWord accepted only WORD-typed '&'
  (fallthrough detection never fired); specs doc regenerated byte-exact;
  U-3 tests updated for implemented constructs

319 tests green incl. 126-case Git Bash differential corpus (≥95% gate).
## v0.10.0 — 2026-09-02

First wave claimed against the 1.0 roadmap v2 (all by r3wretrhy):

- **C-4**: multi-segment command substitution `$(cmd1; cmd2)` (#179)
- **C-5 (partial)**: CommandSpec for the text-filters family — sort/uniq/
  cut/tr and friends fail loud on unknown options (#177)
- **C-6 (interim)**: stdout redirects on non-last pipeline stages reject
  loudly with the #157 workaround in the message (#175)
- **C-7 scaffold**: `test/differential/` corpus + oracle-gated runner
  (`FAUXNIX_DIFF_ORACLE=1`, skip-safe without Git Bash); 25-seed corpus,
  ≥95% identity gate; the 200-case 1.0 target grows from here (#176)
- **T-1**: SECURITY.md — trust model, host protocol, kill semantics,
  network guard, reporting policy (#174)
- **T-2**: CONTRIBUTING gains the RFC rule (#173)
- **U-2**: `fauxnix doctor` — PowerShell/encoding checks plus harness
  config detection with fix hints (verified detecting real Claude/Codex/
  OpenCode configs) (#178)
- C-3 mini-RFC: session-scoped positional parameters proposed
  (docs/rfc-positional-params.md) — implementation awaits #118 discussion

271 tests (251 + differential corpus suite).
## v0.9.3 — 2026-08-31

Windows computer-use parity wave #1 (RFC #156, #158-#167 by r3wretrhy):

- **Strategic RFC**: "computer-use agents are trained on Mac fleets" —
  docs/rfc-windows-computer-use-parity.md anchors translate-don't-emulate as
  the v1.0 narrative (#156/#158)
- **fx-native everywhere**: curl/wget/tar/ping and xargs now launch through
  the argv-faithful path (CRT quoting, no PS 5.1 splat) (#159/#160)
- `2>&1 >/dev/null` keeps the already-dup'd stderr — per-fd last-wins
  matching bash dup semantics (#164)
- `.cmd`/`.bat` argv: cmd.exe metacharacters are quoted (#163)
- `grep -F -o` emits matches in input order across multiple -e (#162)
- CommandSpec: text-io family (echo/printf/cat/tail/wc…) fails loud on
  unknown flags (#161); `ls --color` accepted as a no-op (#166)
- command-not-found for `python3`/`.sh` rewrites carry Windows hints (#167)
- Docs: native passthrough described as fx-native/CRT, stale argv text
  killed (#165); blog drafts finalized in-tree

251 tests.
## v0.9.2 — 2026-08-31

The #131 audit backlog, cleared (#147-#154, by r3wretrhy):

- **Per-stage redirect ownership** (#147, RFC in docs/rfc-redirect-fd-ownership.md):
  last stage owns output apply, first stage owns stdin feed, middle-stage `<`
  replaces the pipe; `>/dev/null` discards; last-win for successive redirects.
  `echo hi >/dev/null` prints nothing; `printf x | cat < f | head -1` reads f
- **Native argv fidelity** (#148): literal native invocations go through
  fx-native (System.Diagnostics.Process + Win32 command-line builder, CRT
  quoting; async reads before stdin write; .cmd/.bat via cmd.exe). Empty
  args, spaces, and embedded quotes now survive byte-exact
- `docs/command-specs.md` regenerated in lockstep with the registry (#149)
- `fauxnix check` prints FAILED on spawn errors instead of an unhandled
  stack (#150)
- `head -n -N` / `--lines=-N` / `--bytes=-N` print all but the last N (#151)
- `grep -e` repeats OR-accumulate patterns (#152)
- printf-style exact-writer output re-splits into lines for pipeline
  consumers (grep/sed/awk/sort/uniq/tr) (#153)
- hard links report as regular files, not symlinks (#154)

223 tests.
## v0.9.1 — 2026-08-23

Hotfix for the two P1 findings from the Codex review of #145 (both verified
on published 0.9.0):

- **Redirected files are never truncated by response budgets** — limits
  apply only to data returned to the caller; `printf … > file` under a small
  (or default 8 MiB) budget was writing a clipped file
- **Truncation cuts at valid UTF-8 boundaries** — a mid-codepoint cut made
  Node's decoder reject the whole buffer and fall back to GBK mojibake;
  the cut now backs off to a sequence boundary (lead-byte scan)
## v0.9.0 — 2026-08-23

Protocol v2 + bounded outputs (#141 #142 #144):

- **Host protocol v2** (#129 PR-B): versioned handshake (v1 still accepted),
  chunked stdout/stderr frames with per-stream seq, per-run
  `stdoutLimit`/`stderrLimit` with explicit `truncated` markers, and a
  native-stderr end marker so bytes from `git`/`npm`/`node` return exactly
  once — the audit's "native stderr dropped" gap is closed
- **Bootstrap slimmed**: first frame after prewarm back to **~0.27s** (from
  0.7s; was 0.137s pre-#138) and prewarm itself to ~0.6s (from ~2s) —
  closes the #140 regression; warm frames unchanged (~40ms)
- **Bounded-output family spec'd** (#141): `grep -m`, `head --lines`,
  `du --max-depth` match GNU (differential 5/5 vs real bash);
  `docs/command-specs.md` generated from CommandSpec
- **File-command specs expanded** (#144): ls/mkdir/rmdir/mktemp/ln/readlink/
  realpath/basename/dirname/stat… — unknown options fail loud (e.g.
  `ls -Z` is now a usage error)

197 tests.
## v0.8.0 — 2026-08-23

Execution-contract wave (#129 PR-A + #130 first families + syntax fail-loud):

- **Bounded, cancellable, structured MCP results** (#129 PR-A): bash tool
  returns versioned structured content (stdout/stderr/exitCode/timedOut/
  cancelled) alongside the text; whitespace-only stdout is preserved instead
  of collapsing to "(no output)"; per-request AbortSignal cancels by host-kill
  with the same recovery as timeout (measured: sleep 8 cancelled at 0.4s,
  session survives via cold restart); run/reset/dispose share one lock
  (concurrent reset can no longer leak hosts); dispose on stdin EOF/SIGINT/
  SIGTERM; native stderr drained per request; ConvertTo-Json overflow is a
  loud frame error. v2 chunked frames stay a follow-up (PR-B).
- **CommandSpec fail-loud** (#130): cp/mv/rm/touch/tee carry typed option
  specs — unknown options are GNU-style usage errors, cp -n / mv -n /
  touch -c / tee --append match GNU semantics; fauxnix list --json exposes
  the capability metadata (108 commands)
- **find predicates compiled, not ignored** (#137): !, -o, -a, grouping
  parens, -delete precedence follow GNU; unknown predicates and broken
  expressions fail loud with GNU wording
- **Syntax fail-loud** (#135): trailing &&, ; ;, and env -i now reject with
  actionable errors instead of executing something surprising

Note: #138's richer host bootstrap raises the first frame after prewarm to
~0.7s (from 0.137s; warm frames unchanged at ~50ms) — tracked for a
bootstrap-slimming follow-up.

186 tests.
## v0.7.1 — 2026-08-23

Post-v0.7 audit fixes (issue #131 by @vulragrag-star; integration of #123–#128):

- `grep -r` restored: recursive search honors `--include`/`--exclude`/
  `--exclude-dir` filters without misparsing short bundles (#123)
- Pipeline exit status now comes from the final stage (per-stage status slots
  replace the shared flag that let earlier failures leak) (#124)
- `find -maxdepth`/`-mindepth` semantics fixed + GNU-style argument
  validation (#125)
- Release integrity: CI uses `npm ci`, a `test:package` job validates the
  packed tarball and clean-source install (catches missing executables and
  stale versions), README source-install instructions fixed (#126)
- One timeout deadline per request: later segments no longer run after the
  budget expires; exit 124 propagates immediately (#127)
- `PATHEXT` restored when the official MCP SDK's sanitized Windows
  environment omits it (extensionless native commands like `node` resolve
  again in real clients) (#128)

156/156 tests green.
## v0.7.0 — 2026-08-20

First roadmap wave (docs/rfc-roadmap-to-1.0.md): A2, part of A1, B1.

- Word-level `$((...))` arithmetic expansion — implemented on the existing
  fx-arith engine (replaces the #113 loud-reject); differential-checked
  byte-identical with real bash on precedence, truncating division, modulo,
  power, negatives, quoted embedding, and assignment-through-arith (#119)
- `elif` chains — desugared to nested if (else + if), innermost clause
  closes `fi` (#120)
- MCP host prewarm — powershell.exe boots during initialize (and after
  session reset), hiding the cold start: first tool call measured
  1.12s -> 0.137s (#121)

139/139 tests green.
## v0.6.0 — 2026-08-19

- **Persistent PowerShell host per session** (#115, RFC in
  docs/rfc-persistent-powershell-host.md): one resident powershell.exe per
  FauxnixSession speaking JSON-lines frames — session-mode latency drops from
  ~1.1s to **~0.03s per warm command (measured 15×)**; the full test suite
  runs ~3× faster as a side effect
  - Timeout kills the host (exit 124) and the next command cold-starts a
    fresh one; host death mid-frame fails that frame without retrying
  - `fauxnix translate` still prints the spawn-style script and never starts
    a host; MCP warm tool calls measure 0.01-0.04s end to end
  - One-shot CLI keeps working but pays host boot (~+0.2s); agents batch via
    MCP/CLI session paths and see the full win
## v0.5.1 — 2026-08-19

- `$((...))` word-level arithmetic expansion now rejects loudly with an
  actionable message (was: parsed as `$( (expr) )` and became a confusing
  empty-command error). Spaced `$( (cmd) )` keeps command-substitution
  semantics (#113)
- `wrapScript` emits only the fx- helpers a body actually calls (explicit
  dependency graph, transitive closure) instead of the full ~170-line catalog
  on every command (#114). Measured effect on simple-command wall time is
  ~zero (spawn cost dominates); the win is smaller scripts through
  -EncodedCommand and cleaner generated output
## v0.5.0 — 2026-08-18

Wave 2 "agent script surface" (RFC #111, by r3wretrhy; integration merge):

- `if/then/else/fi` and `for x in words; do ...; done` as compound commands,
  one PowerShell process per segment; `elif`/C-style `for`/`while` fail loudly
- Parameter expansions: `${name:-word}` `:+` `:?` (and non-colon forms),
  `${#name}` / `${#name[@]}` counts
- Backtick command substitution `` `cmd` `` (same pipeline as `$(...)`)
- `command -v` (+ bare `command NAME` no-alias run), `read`/`read -r` from
  pipelines into session vars, dotenv-style `source` (NAME=VALUE files)
- `set -e/-u/-x` now refuses loudly (exit 2) instead of silently ignoring
- `${arr[@]}` in command position with an empty array promotes the next word
  (bash parity)
- Docs: README known-deviations updated for the new supported surface
  (+ `command -v` builtin-path deviation noted)

## v0.4.2 — 2026-08-18

- Glama/Linux-host readiness (audit follow-up):
  - `powershell.exe` ENOENT now returns an actionable platform error
    (exit 127) instead of a raw spawn message — sandboxes without
    PowerShell get a clear "run on Windows" explanation
  - MCP `serverInfo.version` reads from package.json (single source —
    was a hardcoded string that drifted)
  - Tool metadata hardening: per-parameter descriptions on
    `fauxnix_translate.command` / `fauxnix_session.action`, and MCP
    annotations (readOnly/destructive/idempotent/openWorld hints) on all
    three tools; `bash` description states the Windows/PowerShell
    requirement
- Housekeeping: dev deps audited to 0 vulnerabilities (vitest 2.1.9 →
  3.2.6, 111/111 tests green), package-lock version drift (0.2.1)
  resolved, stale `fauxnix-cli-0.2.0.tgz` removed from the repo

## v0.4.0 — 2026-08-17

- `[[ ]]` ecosystem completed (RFC #81 "Next" roadmap):
  - `${name[n]}` / `${name[@]}` / `${name[*]}` subscript expansion with
    case-exact array sidecar (`FAUXNIX_ARRS`) — `BASH_REMATCH` is now a real
    array populated by `=~`, cleared on miss (#90, #84)
  - Command-substitution newline contract: quoted `"$(...)"` and assignments
    keep interior newlines; unquoted `$(...)` approximates IFS word
    splitting (#91, #83)
- Hotfix: `exprOfWord` callback misuse from the #90×#91 combination (#92)

## v0.3.0 — 2026-08-17

- `[[ ]]` as a real builtin (v1 per RFC #81): file/string unaries, glob +
  extglob `==`, lexicographic `<`/`>`, signed-64-bit integer compares with
  bases (`0x`, `0oct`, `n#`), POSIX ERE `=~` with groups, inner
  `&&`/`||`/`!`/`( )`, env shadow with case-exact names and empty values,
  syntax aborts that fail loudly (#80)
- Standalone assignment segments: `X=1; cmd` now works and persists,
  translating through the export path — `X=; [[ -v X ]]` is true (#85, #82)
- Differential testing vs real Git Bash adopted as a maintainer verification
  method (52/53 byte-identical; the one divergence documented)

## v0.2.1 — 2026-08-16

- Redirect-written files use LF line endings (GNU parity) (#1)
- `VAR=value cmd` / `env NAME=v cmd` are command-scoped — no session leaks (#66)
- Intentional CRLF from exact writers preserved (#12)
- Redirects resolve against the cwd after `cd` (#11)
- Maintainer process codified in CONTRIBUTING.md (#67)

## v0.2.0 — 2026-08-16

- `FAUXNIX_NATIVE_ENCODING=ansi` mode for GBK native-tool pipelines
- Harness integration docs verified on real machines: Claude Code, Codex
  (incl. exec approval bypass), OpenCode, Kimi Code
- Benchmark docs: DeepSeek-V4-Pro PowerShell degradation, harness built-in
  shell comparison, Volcano Ark multi-model study

## v0.1.0 — 2026-08-16

- Initial release: bash subset parser, deterministic PowerShell translation,
  ~105 translated commands, native passthrough, UTF-8/GBK handling,
  CLIXML unwrapping, bash-style error rewriting, session persistence
  (cwd/env/OLDPWD), MCP server + CLI, 60 tests incl. 29 real-PowerShell
  integration tests
