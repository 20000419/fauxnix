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

// Git Bash (GNU bash 5.2.26) on this machine, captured with
// bash --noprofile --norc before the suite was written.
// md5sum here defaults to binary mode (`*-`). Fauxnix's translated md5sum
// prints GNU text mode (`  -`), the same digest as `md5sum -t`, matching the
// heredoc suite. od -c bytes are copied exactly.
const GIT_USR = 'C:\\Program Files\\Git\\usr\\bin';

describe.skipIf(!runnable)('pipeline trailing newline on Windows (#271)', { timeout: 30000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-pipe-nl-'));
    session = new FauxnixSession();
    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'Path';
    session.env[pathKey] = GIT_USR + ';' + (process.env[pathKey] ?? '');
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    ['echo hi | cat | wc -c', '3\n'],
    ["printf 'hi' | cat | wc -c", '2\n'],
    ["printf 'a\\nb' | cat | wc -c", '3\n'],
    ["printf 'a\\n\\nb\\n' | cat | wc -c", '5\n'],
    ['echo hi | cat', 'hi\n'],
    ["printf 'a\\nb' | cat", 'a\nb'],
    // digest of a\nb\n; text-mode suffix (Git Bash default is `*-`)
    ["printf 'a\\nb\\n' | cat | md5sum", 'dd8c6a395b5dd36c56d23275028f526c  -\n'],
    ["printf 'a\\nb' | cat | md5sum", '8cdeb44417f3c26826595d5820cf5700  -\n'],
    ['echo hi | head -n 1 | wc -c', '3\n'],
    ["printf 'hi' | head -n 1 | wc -c", '2\n'],
    ["printf 'a\\nb' | head -n 2 | wc -c", '3\n'],
    ['echo hi | tail -n 1 | wc -c', '3\n'],
    ["printf 'a\\nb' | tail -n 1 | wc -c", '1\n'],
    ['echo hi | nl | wc -c', '10\n'],
    ["printf 'hi' | nl | wc -c", '10\n'],
    ['echo hi | tac | wc -c', '3\n'],
    ["printf 'a\\nb' | tac | wc -c", '3\n'],
    ["printf 'a\\nb\\n' | tac | wc -c", '4\n'],
    // Git Bash `echo x | od -c` — no EF BB BF, no extra CR
    ['echo x | od -c', '0000000   x  \\n\n0000002\n'],
  ])('%s matches the Git Bash byte count', async (command, stdout) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(stdout);
  });
});
