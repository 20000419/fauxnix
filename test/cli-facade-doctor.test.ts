import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureDoctorReport } from './doctor-fixture.js';
import { facadeVersionOption } from '../src/facade.js';
import '../src/commands/install-all.js';

const distEntry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const cli = (args: string[]) =>
  spawnSync(process.execPath, [distEntry, ...args], { encoding: 'utf8', timeout: 5_000 });

// Each -c probe can boot a real PowerShell. Wait asynchronously so the
// Vitest worker can service RPCs during a cold start. Close stdin as the
// synchronous helper does, and never accept a dead child as an empty banner.
const facadeDeadline = 15_000;
function facade(args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [distEntry, 'facade', ...args],
      { encoding: 'utf8', timeout: facadeDeadline },
      (error, stdout, stderr) => {
        if (!error) resolve({ status: 0, stdout, stderr });
        else if (error.killed || error.signal || typeof error.code !== 'number') reject(error);
        else resolve({ status: error.code, stdout, stderr });
      },
    );
    child.stdin?.end();
  });
}

describe('CLI help and argv quoting (#259)', () => {
  it('answers --help, -h and help without spawning PowerShell', () => {
    for (const flag of ['--help', '-h', 'help']) {
      const r = cli([flag]);
      expect(r.status, flag).toBe(0);
      expect(r.stdout, flag).toContain('Usage');
    }
  });

  it('keeps multi-token argv quoting intact in translation', () => {
    const r = cli(['translate', 'echo', 'a  b']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("@('a  b')");
  });

  it('passes a single-token command line through verbatim', () => {
    const r = cli(['translate', 'echo a  b']);
    expect(r.status).toBe(0);
    // two separate words after field splitting — the old (pre-#259) shape
    expect(r.stdout).not.toContain("'a  b'");
  });
});

describe('facade --version after leading flags (#259)', () => {
  it('prints the version for -l --version and -i --version', () => {
    for (const flags of [['-l', '--version'], ['-i', '--version']]) {
      const r = cli(['facade', ...flags]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('GNU bash');
    }
  });

  it('treats --version as an option only in the option area', () => {
    expect(facadeVersionOption(['--version'])).toBe(true);
    expect(facadeVersionOption(['-l', '--version'])).toBe(true);
    expect(facadeVersionOption(['-i', '--version'])).toBe(true);
    expect(facadeVersionOption(['--version', '-c', 'echo ok'])).toBe(true);
    // script payload and trailing positionals are data, even as an exact token
    expect(facadeVersionOption(['-c', 'echo --version'])).toBe(false);
    expect(facadeVersionOption(['-c', 'echo', '--version'])).toBe(false);
    expect(facadeVersionOption(['-c', '--version'])).toBe(false);
    expect(facadeVersionOption(['-lc', '--version'])).toBe(false);
  });

  it('does not print the version banner for a -c payload or positional --version', async () => {
    for (const args of [
      ['-c', 'echo --version'],
      ['-c', 'echo', '--version'],
      ['-c', '--version'],
    ]) {
      const r = await facade(args);
      expect(r.stdout, args.join(' ')).not.toContain('GNU bash,');
      // The echo builtin can reject --version (2); portable runs lack a
      // Windows host (127). A crashing CLI must not pass on blank output.
      expect([0, 2, 127], r.stderr).toContain(r.status);
      // A positional --version is $0. The payload itself is plain echo.
      if (process.platform === 'win32' && args[1] === 'echo') {
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout).toMatch(/^\r?\n$/);
      }
    }
  }, 3 * facadeDeadline + 5_000);

  // Execution needs Windows PowerShell. The previous assertion ran
  // `facade -c echo ok` on every host and failed portable CI with exit 127
  // (`SystemRoot` is not set).
  it.skipIf(process.platform !== 'win32')('executes a -c script without treating it as --version', async () => {
    const r = await facade(['-c', 'echo ok']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ok');
    expect(r.stdout).not.toContain('GNU bash,');
  }, facadeDeadline + 5_000);
});

describe('doctor reports Kimi (#259)', () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'fauxnix-doctor-kimi-'));
    mkdirSync(join(home, '.kimi-code'), { recursive: true });
    writeFileSync(
      join(home, '.kimi-code', 'mcp.json'),
      JSON.stringify({ mcpServers: { fauxnix: { command: 'fauxnix', args: ['mcp'] } } }),
    );
  });
  afterAll(() => {
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  it('lists a kimi row flagging the legacy bare shim', async () => {
    const report = await fixtureDoctorReport({ home, cwd: home, env: {} });
    const kimiLine = report.lines.find((l) => l.includes('kimi'));
    expect(kimiLine).toBeDefined();
    expect(String(kimiLine)).toMatch(/fauxnix MCP launcher does not match|absolute launcher/);
  });

  it('recommends install --kimi when no config exists', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'fauxnix-doctor-kimi2-'));
    try {
      const report = await fixtureDoctorReport({ home: empty, cwd: empty, env: {} });
      const kimiLine = report.lines.find((l) => l.includes('kimi'));
      expect(String(kimiLine)).toContain('not detected');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
