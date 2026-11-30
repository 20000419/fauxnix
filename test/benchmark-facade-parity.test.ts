import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Hermetic: a temp cwd with fixture files, no GitHub. Channels that cannot
// run on this OS are skipped inside the script; the table is still printed.
const script = fileURLToPath(new URL('../scripts/benchmark-facade-parity.mjs', import.meta.url));

describe('facade parity benchmark (RFC #224 T6/T7)', () => {
  it('prints the three channel names and a totals row', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'fauxnix-parity-'));
    try {
      writeFileSync(join(cwd, 'words.txt'), 'one\ntwo\n');
      writeFileSync(join(cwd, 'notes.txt'), 'note\n');
      const env = { ...process.env };
      delete env.FAUXNIX_FACADE_STUB;
      const result = spawnSync(process.execPath, [script, cwd], {
        encoding: 'utf8',
        env,
        timeout: 240_000,
        windowsHide: true,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('Git Bash + facade');
      expect(result.stdout).toContain('PowerShell');
      expect(result.stdout).toContain('in-process executor');
      expect(result.stdout).toContain('**Totals**');
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }, 240_000);
});
