import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FauxnixSession } from '../src/executor.js';
import { parseCommand } from '../src/parser.js';
import { resolvePowerShell } from '../src/powershell.js';
import { translateCommandList } from '../src/translator.js';
import '../src/commands/install-all.js';

const selection = resolvePowerShell();
const runnable = process.platform === 'win32' && !selection.error &&
  spawnSync(selection.executable, ['-NoProfile', '-Command', 'exit 0']).status === 0;

// Runtime expectations captured from Git Bash (GNU bash 5.2) on the same
// scripts before this suite was written: heredoc output must be byte-equal.
describe.skipIf(!runnable)('heredocs on Windows (runtime parity)', { timeout: 30000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-heredoc-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    // literal body through cat — bytes exactly as written
    ["cat << 'EOF'\nalpha\nbeta\nEOF", 'alpha\nbeta\n'],
    // tab-stripped <<- removes ALL leading tabs, like bash
    ['cat <<- EOF\n\tone\n\t\tdeep\n\ttab\nEOF', 'one\ndeep\ntab\n'],
    // unquoted body expands session variables
    ['NAME=world; cat << EOF\nhello $NAME\nEOF', 'hello world\n'],
    // command substitution inside the body
    ["cat << EOF\nnow=$(echo sub)\nEOF", 'now=sub\n'],
    // double quotes survive in an expanding body with $vars intact
    ['V=x; cat << EOF\njson: {"k": "$V"}\nEOF', 'json: {"k": "x"}\n'],
    // byte-exact consumption: md5sum over the reconstructed stream
    ["md5sum << 'EOF'\npayload\nEOF", '249c850f62ea50feb918b095fc56d763  -\n'],
    // line counting
    ['wc -l << EOF\na\nb\nc\nEOF', '3\n'],
    // filtering (grep b matches both abc and bde — substring semantics)
    ['grep b << EOF\nabc\nbde\nxyz\nEOF', 'abc\nbde\n'],
    // blank lines are body content
    ["cat << 'EOF'\na\n\nb\nEOF", 'a\n\nb\n'],
    // heredoc plus output redirect on the same command
    ["cat << 'EOF' > out.txt\nwritten\nEOF\ncat out.txt", 'written\n'],
    // multiple heredocs: the last one is stdin, like bash
    ["cat << A << B\nfirst\nA\nsecond\nB", 'second\n'],
    // empty body
    ['wc -c << EOF\nEOF', '0\n'],
  ])('%s runs byte-identical to bash', async (command, stdout) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });

  it('feeds native passthrough too (translated probe)', async () => {
    // sort is translated; feeds from heredoc like a file would
    const result = await run("sort << 'EOF'\nb\na\nEOF");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe('a\nb\n');
  });
});
