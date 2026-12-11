// RFC #224 T6/T7 gate: one deterministic command set, three channels, error
// rates versus Git Bash. This is not an LLM benchmark — see
// docs/benchmark-deepseek-v4-pro.md for the report shape (markdown table,
// per-task errors, a totals row). An error is an exit-code or stderr
// disagreement with Git Bash after CRLF normalization and trimming. Stdout-only
// differences (wc padding, redirection encoding) are not errors. A missing
// file is expected to be non-zero; it counts only when a channel disagrees
// with Git Bash.
//
// Channels:
//   1. Git Bash + facade — oracle is `C:\Program Files\Git\bin\bash.exe`
//      (override FAUXNIX_BENCH_GIT_BASH). The facade half is the Windows stub
//      PE (FAUXNIX_FACADE_STUB or dist-stub/bash-<arch>.exe). When that binary
//      is not already present this script tries scripts/build-facade-stub.mjs.
//      If it cannot be built, the facade half is `skipped: <reason>`, never 0.
//   2. PowerShell — `powershell.exe -NoProfile -Command` with the same text.
//   3. in-process executor — FauxnixSession (not MCP). The repo's MCP tests
//      either mock the host or pay for a full stdio server; the executor is
//      the same translation path the MCP `bash` tool calls.
//
// Usage: node scripts/benchmark-facade-parity.mjs [cwd]
// Exit 0 after the report. Error counts are data, not a process failure.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cwd = resolve(process.argv[2] ?? process.cwd());
const gitBash = process.env.FAUXNIX_BENCH_GIT_BASH || 'C:\\Program Files\\Git\\bin\\bash.exe';
const arch = process.arch === 'x64' || process.arch === 'arm64' ? process.arch : null;

const COMMANDS = [
  // T6/T7 HARD gate: the full 2.3.0 language surface, deterministic and
  // side-effect-light. Errors are exit-code/stderr disagreements with Git
  // Bash; stdout-only differences (padding, encodings) do not count.
  'echo hello',
  "printf 'a\\nb\\n' | wc -l",
  'cat words.txt',
  'cat missing-fixture.txt',
  'echo routed > routed.txt',
  'echo *.txt',
  // quoting and word splitting
  'echo "a  b" \'c d\'',
  // variables, expansion, string ops
  'X=world; echo "hi $X"',
  'X=abcd; echo ${X:1:2}',
  'echo $((3*7+1))',
  // control flow
  'for i in 1 2 3; do printf "%s," "$i"; done; echo',
  'for ((i=0;i<3;i++)); do printf "%s" "$i"; done; echo',
  'if [ -f words.txt ]; then echo yes; else echo no; fi',
  'case b in a) echo A;; b) echo B;; *) echo S;; esac',
  // functions (2.3.0)
  'f() { echo "in:$1"; }; f x',
  // heredoc (2.3.0)
  "cat << 'EOF'\nheredoc line\nEOF",
  // while read as a pipeline stage (2.3.0)
  "printf 'p\nq\n' | while read l; do echo \"got $l\"; done",
  // text filters
  "printf '1\\n2\\n' | awk '{s+=$1} END {print s}'",
  "echo hello | sed 's/l/L/g'",
  "printf 'x\\ny\\n' | grep x",
  // redirects and exit codes
  'echo more >> routed.txt',
  'cat missing-fixture.txt 2>&1 | wc -l',
  'grep -q hello words.txt; echo rc=$?',
  'false; echo code=$?',
  // glob over real files
  'echo *.md',
];

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function normErr(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function cell(value) {
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function spawnCommand(bin, args, timeout) {
  const result = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
  if (result.error && result.error.code === 'ETIMEDOUT') {
    return {
      exitCode: 124,
      stdout: result.stdout || '',
      stderr: `${result.stderr || ''}bench: timed out`,
    };
  }
  if (result.error) {
    return {
      exitCode: 127,
      stdout: result.stdout || '',
      stderr: `${result.stderr || ''}${result.error.message}`,
      spawnError: result.error.code || 'SPAWN',
    };
  }
  return {
    exitCode: result.status === null || result.status === undefined ? 1 : result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

function runSeries(bin, prefix, timeout, missing) {
  const results = [];
  for (const command of COMMANDS) {
    const result = spawnCommand(bin, [...prefix, command], timeout);
    if (results.length === 0 && result.spawnError === 'ENOENT') {
      return { skip: missing || `${bin} was not found` };
    }
    results.push(result);
  }
  return { results };
}

function runGitBash() {
  if (!existsSync(gitBash)) return { skip: `Git Bash not found at ${gitBash}` };
  return runSeries(gitBash, ['-c'], 20_000, `Git Bash not found at ${gitBash}`);
}

function runPowerShell() {
  if (process.platform !== 'win32') {
    return { skip: `powershell.exe -NoProfile is the Windows built-in host; not present on ${process.platform}` };
  }
  return runSeries(
    'powershell.exe',
    ['-NoProfile', '-Command'],
    25_000,
    'powershell.exe was not found on PATH',
  );
}

function resolveFacadeBinary() {
  if (process.platform !== 'win32') {
    return {
      skip: `facade binary is a Windows PE (bash-${arch || process.arch}.exe) and cannot be built on ${process.platform}`,
    };
  }
  if (!arch) return { skip: `unsupported architecture ${process.arch} (need x64 or arm64)` };
  const candidates = [];
  if (process.env.FAUXNIX_FACADE_STUB) candidates.push(process.env.FAUXNIX_FACADE_STUB);
  candidates.push(join(root, 'dist-stub', `bash-${arch}.exe`));
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return { exe: candidate, via: 'existing binary' };
  }
  const build = spawnSync(
    process.execPath,
    [join(root, 'scripts', 'build-facade-stub.mjs'), '--arch', arch],
    { cwd: root, encoding: 'utf8', timeout: 60_000, windowsHide: true },
  );
  const built = join(root, 'dist-stub', `bash-${arch}.exe`);
  if (build.status === 0 && existsSync(built)) return { exe: built, via: 'scripts/build-facade-stub.mjs' };
  const detail = [build.stderr, build.stdout, build.error?.message]
    .filter(Boolean)
    .join('\n')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .pop();
  return { skip: detail || `facade stub build exited ${build.status}` };
}

function stageFacade(exe) {
  const bundle = join(root, 'dist', 'facade-sea.cjs');
  if (!existsSync(bundle)) {
    return { skip: 'dist/facade-sea.cjs is missing — run npm run build before launching the facade binary' };
  }
  const dir = mkdtempSync(join(tmpdir(), 'fauxnix-facade-bench-'));
  const bash = join(dir, 'bash.exe');
  copyFileSync(exe, bash);
  writeFileSync(
    join(dir, 'fauxnix-launch.json'),
    JSON.stringify({ node: process.execPath, bundle }),
  );
  return { bash, dir };
}

function runFacade() {
  const found = resolveFacadeBinary();
  if (found.skip) return { skip: found.skip, via: 'not built' };
  const staged = stageFacade(found.exe);
  if (staged.skip) return { skip: staged.skip, via: found.via };
  try {
    const probe = spawnCommand(staged.bash, ['--version'], 40_000);
    if (probe.spawnError || probe.exitCode !== 0 || !probe.stdout.includes('fauxnix facade')) {
      const why = oneLine(probe.stderr || probe.stdout || probe.spawnError || `exit ${probe.exitCode}`);
      return { skip: `facade binary probe failed: ${why}`, via: found.via, dir: staged.dir };
    }
    const series = runSeries(staged.bash, ['-c'], 40_000, 'facade bash.exe was not found');
    return { ...series, via: found.via, dir: staged.dir, bash: staged.bash };
  } finally {
    try {
      rmSync(staged.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      /* a locked temp bash.exe is reclaimed with the OS temp dir */
    }
  }
}

async function runExecutor() {
  if (process.platform !== 'win32') {
    return { skip: `in-process executor needs the Windows PowerShell host; not available on ${process.platform}` };
  }
  const executorJs = join(root, 'dist', 'executor.js');
  if (!existsSync(executorJs)) return { skip: 'dist/executor.js is missing — run npm run build' };
  let session = null;
  try {
    await import(pathToFileURL(join(root, 'dist', 'commands', 'install-all.js')).href);
    const { FauxnixSession } = await import(pathToFileURL(executorJs).href);
    const { parseCommand } = await import(pathToFileURL(join(root, 'dist', 'parser.js')).href);
    const { translateCommandList, EXECUTE_TRANSLATION } = await import(
      pathToFileURL(join(root, 'dist', 'translator.js')).href
    );
    session = new FauxnixSession();
    const results = [];
    for (const command of COMMANDS) {
      let plans;
      try {
        plans = translateCommandList(parseCommand(command), EXECUTE_TRANSLATION);
      } catch (error) {
        results.push({
          exitCode: 2,
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      const result = await session.run(plans, { cwd, timeoutMs: 25_000 });
      if (results.length === 0 && (result.spawnError || result.infrastructureError)) {
        return {
          skip: oneLine(result.stderr) || 'in-process executor could not start the PowerShell host',
        };
      }
      results.push({
        exitCode: result.exitCode ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
      });
    }
    return { results };
  } catch (error) {
    return { skip: oneLine(error instanceof Error ? error.message : error) || 'in-process executor failed' };
  } finally {
    if (session) {
      try {
        await session.dispose();
      } catch {
        /* the report is still due even if the host is already gone */
      }
    }
  }
}

function classify(oracle, other) {
  if (!oracle || oracle.skip) return 'unscored';
  if (!other || other.skip) return 'skipped';
  const exitDiff = oracle.exitCode !== other.exitCode;
  const errDiff = normErr(oracle.stderr) !== normErr(other.stderr);
  if (exitDiff && errDiff) return 'exit+stderr';
  if (exitDiff) return 'exit';
  if (errDiff) return 'stderr';
  return '0';
}

function countErrors(labels) {
  return labels.filter((label) => label !== '0' && label !== 'skipped' && label !== 'unscored').length;
}

function totalCell(channel, labels) {
  if (channel.skip) return `skipped: ${oneLine(channel.skip)}`;
  if (labels.every((label) => label === 'unscored')) return 'unscored (no Git Bash oracle)';
  const ran = labels.filter((label) => label !== 'unscored').length;
  return `${countErrors(labels)}/${ran}`;
}

const git = runGitBash();
const facade = runFacade();
const powershell = runPowerShell();
const executor = await runExecutor();

const gitRows = git.results || COMMANDS.map(() => ({ skip: true }));
const facadeRows = facade.results || COMMANDS.map(() => ({ skip: true }));
const psRows = powershell.results || COMMANDS.map(() => ({ skip: true }));
const exRows = executor.results || COMMANDS.map(() => ({ skip: true }));

const facadeLabels = COMMANDS.map((_, i) => classify(git.skip ? null : gitRows[i], facade.skip ? null : facadeRows[i]));
const psLabels = COMMANDS.map((_, i) => classify(git.skip ? null : gitRows[i], powershell.skip ? null : psRows[i]));
const exLabels = COMMANDS.map((_, i) => classify(git.skip ? null : gitRows[i], executor.skip ? null : exRows[i]));

const lines = [];
lines.push('# Facade parity (RFC #224 T6/T7)');
lines.push('');
lines.push(
  'Same deterministic commands on three channels. An **error** is an exit-code or stderr mismatch versus Git Bash ' +
    `(\`${gitBash}\`) after CRLF→LF and trim. Stdout-only differences are not errors. ` +
    'The missing-file command is an error only when it disagrees with Git Bash. ' +
    'A channel that cannot run is **skipped** with a reason — never a zero.',
);
lines.push('');
lines.push('| Command | Git Bash + facade | PowerShell | in-process executor |');
lines.push('|---|---|---|---|');
for (let i = 0; i < COMMANDS.length; i++) {
  const command = '`' + cell(COMMANDS[i]) + '`';
  const bashHalf = git.skip ? 'bash skipped' : 'bash 0';
  const facadeHalf = facade.skip ? 'facade skipped' : `facade ${facadeLabels[i]}`;
  lines.push(`| ${command} | ${cell(`${bashHalf} / ${facadeHalf}`)} | ${cell(psLabels[i])} | ${cell(exLabels[i])} |`);
}
const bashTotal = git.skip ? `bash skipped: ${oneLine(git.skip)}` : `bash 0/${COMMANDS.length}`;
const facadeTotal = facade.skip
  ? `facade skipped: ${oneLine(facade.skip)}`
  : `facade ${totalCell(facade, facadeLabels)}`;
lines.push(
  `| **Totals** | ${cell(`**${bashTotal} · ${facadeTotal}**`)} | ${cell(`**${totalCell(powershell, psLabels)}**`)} | ${cell(`**${totalCell(executor, exLabels)}**`)} |`,
);
lines.push('');
lines.push('## Channels');
lines.push('');
lines.push(`- Git Bash + facade: oracle \`${gitBash}\`; facade ${facade.skip ? `skipped: ${oneLine(facade.skip)}` : `ran via ${facade.via}`}.`);
lines.push('- PowerShell: `powershell.exe -NoProfile -Command` (same command text, not a model-authored PowerShell rewrite).');
lines.push('- in-process executor: `FauxnixSession` from `dist/executor.js` (not MCP).');
lines.push('');
lines.push(
  `node ${process.version}, ${process.platform}/${process.arch}, cwd \`${cwd}\`. ` +
    'Cells: `0` agreement, `exit` / `stderr` / `exit+stderr` disagreement, `skipped` / `unscored` when that channel or the oracle did not run.',
);
lines.push('');

process.stdout.write(lines.join('\n'));
