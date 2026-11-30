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

// Runtime expectations captured from Git Bash 5.2.37 (`bash --noprofile --norc`)
// except where a comment marks a pipeline line-object deviation.
describe.skipIf(!runnable)('while read pipelines on Windows', { timeout: 60000 }, () => {
  let directory: string;
  let session: FauxnixSession;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fauxnix-while-read-'));
    session = new FauxnixSession();
  });
  afterAll(async () => {
    await session?.dispose();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const run = (command: string) => session.run(translateCommandList(parseCommand(command)), { cwd: directory });

  it.each([
    // multi-line, delimiter stripped, echo "$x" keeps internal spaces
    ["printf 'one\\ntwo\\nthree\\n' | while read x; do echo \"$x\"; done", 'one\ntwo\nthree\n', 0],
    ["printf 'a  b\\n' | while read x; do echo \"$x\"; done", 'a  b\n', 0],
    ["printf '  a  b  \\n' | while read x; do echo \"$x\"; done", 'a  b\n', 0],
    // read -r a b, default IFS: last name keeps the unsplit remainder
    ["printf 'alpha  beta gamma\\n' | while read -r a b; do echo \"$a:$b\"; done", 'alpha:beta gamma\n', 0],
    ["printf 'p  q   r\\n' | while read -r a b; do printf 'A={%s} B={%s}\\n' \"$a\" \"$b\"; done", 'A={p} B={q   r}\n', 0],
    ["printf '  foo\\tbar  baz  \\n' | while read a b; do printf 'A={%s} B={%s}\\n' \"$a\" \"$b\"; done", 'A={foo} B={bar  baz}\n', 0],
    ["printf 'only\\n' | while read -r a b; do printf 'A={%s} B={%s}\\n' \"$a\" \"$b\"; done", 'A={only} B={}\n', 0],
    ["printf '   \\n' | while read x; do printf '{%s}\\n' \"$x\"; done", '{}\n', 0],
    ["printf 'a\\n\\nb\\n' | while read x; do printf '{%s}\\n' \"$x\"; done", '{a}\n{}\n{b}\n', 0],
    // delimiter is not part of the value
    ["printf 'hello\\n' | while read x; do printf '%s' \"$x\"; done", 'hello', 0],
    // raw chunk with no final newline: bash read fails, body does not run
    ["printf 'one\\ntwo' | while read x; do echo \"$x\"; done", 'one\n', 0],
    ["printf '' | while read x; do echo NO; done", '', 0],
    // a chunk with no newline at all is one line object, so the body runs
    ["printf 'partial' | while read x; do echo \"$x\"; done", 'partial\n', 0],
    // loop status is the last body command, not the failing read
    ["printf 'a\\nb\\n' | while read x; do echo \"$x\"; false; done", 'a\nb\n', 1],
    ["printf 'a\\nb\\n' | while read x; do false; echo \"$x\"; done", 'a\nb\n', 0],
    ["printf 'hi there\\n' | while read; do echo \"$REPLY\"; done", 'hi there\n', 0],
    // backslash escapes unless -r; escaped newline continues the record
    ["printf '%s\\n' 'a\\b' | while read x; do printf '{%s}\\n' \"$x\"; done", '{ab}\n', 0],
    ["printf '%s\\n' 'a\\b' | while read -r x; do printf '{%s}\\n' \"$x\"; done", '{a\\b}\n', 0],
    ["printf '%s\\n' 'a\\\\b' | while read x; do printf '{%s}\\n' \"$x\"; done", '{a\\b}\n', 0],
    ["printf '%s\\n' 'foo\\' 'bar' | while read x; do printf '{%s}\\n' \"$x\"; done", '{foobar}\n', 0],
    ["printf '%s\\n' 'foo\\' 'bar' | while read -r x; do printf '{%s}\\n' \"$x\"; done", '{foo\\}\n{bar}\n', 0],
    ["printf '%s\\n' 'foo\\ bar baz' | while read a b; do printf 'A={%s} B={%s}\\n' \"$a\" \"$b\"; done", 'A={foo bar} B={baz}\n', 0],
    ["printf 'a\\nb\\nc\\n' | while read x; do if [ \"$x\" = b ]; then break; fi; echo \"$x\"; done", 'a\n', 0],
    ["printf 'a\\nb\\nc\\n' | while read x; do if [ \"$x\" = b ]; then continue; fi; echo \"$x\"; done", 'a\nc\n', 0],
    // non-pipeline while still runs
    ['i=0; while [ $i -lt 2 ]; do echo $i; i=$((i+1)); done', '0\n1\n', 0],
  ])('%s', async (command, stdout, exitCode) => {
    const result = await run(command);
    expect(result.exitCode, result.stderr + '\n' + result.stdout).toBe(exitCode);
    expect(result.stdout).toBe(stdout);
  });

  it('echoes every cat line; a partial tail line skips the body like bash', async () => {
    const terminated = await run(
      "printf 'one\\ntwo\\nthree\\n' > wf.txt; cat wf.txt | while read x; do echo \"$x\"; done",
    );
    expect(terminated.exitCode, terminated.stderr).toBe(0);
    expect(terminated.stdout).toBe('one\ntwo\nthree\n');
    // After the #286 transport fix the partial tail no longer runs the body —
    // bash semantics (read returns non-zero at EOF without a newline).
    // Known residual deviation: a SINGLE un-terminated line (no newline at
    // all in the stream) still enters the body once (single-object payload
    // carries no terminator bit) — documented in the README deviation list.
    const partial = await run(
      "printf 'one\\ntwo' > wf2.txt; cat wf2.txt | while read x; do echo \"$x\"; done",
    );
    expect(partial.exitCode, partial.stderr).toBe(0);
    expect(partial.stdout).toBe('one\n');
  });

  it('feeds the loop stdout into a later pipeline stage', async () => {
    const result = await run("printf 'a\\nb\\nc\\n' | while read x; do echo \"$x\"; done | wc -l");
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toBe('3\n');
  });
});
