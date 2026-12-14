import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildLauncher, defaultFacadeStubPath } from '../src/facade-launch.js';

const script = fileURLToPath(new URL('../scripts/fetch-stub.mjs', import.meta.url));
const x64 = Buffer.from('fauxnix-stub-fixture-x64');
const arm64 = Buffer.from('fauxnix-stub-fixture-arm64');

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeRelease(dir: string, files: Record<string, Buffer>, sums: string): void {
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  writeFileSync(join(dir, 'SHA256SUMS'), sums);
}

function goodSums(): string {
  return `${sha256(x64)}  bash-x64.exe\n${sha256(arm64)}  bash-arm64.exe\n`;
}

function run(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env,
    windowsHide: true,
  });
}

describe('fetch-stub provenance policy (#317, offline)', () => {
  const fixture = new URL('./fixtures/fetch-stub-release.mjs', import.meta.url).href;

  it.each([
    { mode: 'strict', gh: 'ok', success: true },
    { mode: 'strict', gh: 'unverified', success: false },
    { mode: 'strict', gh: 'missing', success: false },
    { mode: 'strict', gh: 'checksum mismatch', success: false },
    { mode: 'compat', gh: 'unverified', success: true },
  ])('$mode: $gh', ({ mode, gh, success }) => {
    const dir = mkdtempSync(join(tmpdir(), 'fauxnix-provenance-'));
    try {
      const out = join(dir, 'cached.exe');
      const receipt = join(dir, 'verification.json');
      const strict = mode === 'strict';
      const repo = 'example/fauxnix';
      writeFileSync(out, 'previous');
      writeRelease(dir, { 'bash-x64.exe': x64 }, gh === 'checksum mismatch'
        ? goodSums().replace(sha256(x64), sha256(arm64)) : goodSums());
      const result = spawnSync(process.execPath, [
        '--import', fixture, script, '--repo', repo, '--arch', 'x64', '--out', out,
        ...(strict ? ['--require-attestation'] : []),
      ], {
        cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 10_000,
        env: { ...process.env, GH_TOKEN: '', GITHUB_TOKEN: '', FAUXNIX_TEST_GH: gh },
      });
      expect(result.status, result.stderr).toBe(success ? 0 : 1);
      expect(result.stdout.trim()).toBe(success ? `FAUXNIX_FACADE_STUB=${out}` : '');
      expect(readFileSync(out, 'utf8')).toBe(success ? x64.toString() : 'previous');
      expect(readdirSync(dir).filter(name => name.startsWith('.fauxnix-stub-'))).toEqual([]);
      if (gh === 'checksum mismatch') {
        expect(result.stderr).toMatch(/checksum mismatch/);
        expect(existsSync(receipt)).toBe(false);
        return;
      }
      const call = JSON.parse(readFileSync(receipt, 'utf8'));
      expect(call).toMatchObject({ command: 'gh', staged: x64.toString(), previous: 'previous' });
      expect(call.args).toEqual([
        'attestation', 'verify', expect.any(String), '--repo', repo,
        ...(strict ? ['--signer-workflow', `${repo}/.github/workflows/stub.yml`] : []),
      ]);
      if (!success) {
        expect(result.stderr).toMatch(/attestation NOT verified.*refusing to cache stub/);
        expect(result.stderr).not.toMatch(/proceeding checksum-only/);
      }
      if (!strict) expect(result.stderr).toMatch(/proceeding checksum-only/);
      if (gh === 'ok') expect(result.stderr).toContain(`attestation verified against ${repo}/.github/workflows/stub.yml`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses --require-attestation with a checksum-only fixture', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fauxnix-provenance-'));
    try {
      writeRelease(dir, { 'bash-x64.exe': x64 }, goodSums());
      const out = join(dir, 'cached.exe');
      const result = run(['--fixture', dir, '--out', out, '--arch', 'x64', '--require-attestation']);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/--require-attestation cannot be used with --fixture/);
      expect(result.stdout).toBe('');
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fetch-stub release fixture (no network)', () => {
  it('verifies bash-x64.exe and prints FAUXNIX_FACADE_STUB', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fauxnix-fetch-'));
    try {
      writeRelease(dir, { 'bash-x64.exe': x64, 'bash-arm64.exe': arm64 }, goodSums());
      const out = join(dir, 'out', 'bash-x64.exe');
      const result = run(['--fixture', dir, '--arch', 'x64', '--out', out]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(`FAUXNIX_FACADE_STUB=${out}`);
      expect(readFileSync(out).equals(x64)).toBe(true);
      expect(result.stderr).toMatch(/verified bash-x64\.exe/);
      expect(result.stderr).not.toMatch(/checksum mismatch/i);
      // fixture mode degrades attestation to checksum-only — loudly
      expect(result.stderr).toMatch(/attestation verification skipped/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selects bash-arm64.exe when --arch arm64 is set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fauxnix-fetch-'));
    try {
      writeRelease(dir, { 'bash-x64.exe': x64, 'bash-arm64.exe': arm64 }, goodSums());
      const out = join(dir, 'bash-arm64.exe');
      const result = run(['--fixture', dir, '--arch', 'arm64', '--out', out]);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(out).equals(arm64)).toBe(true);
      expect(readFileSync(out).equals(x64)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits non-zero on a tampered checksum and does not write the dest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fauxnix-fetch-'));
    try {
      const tampered = goodSums().replace(sha256(x64), '0'.repeat(64));
      writeRelease(dir, { 'bash-x64.exe': x64, 'bash-arm64.exe': arm64 }, tampered);
      const out = join(dir, 'should-not-exist.exe');
      const result = run(['--fixture', dir, '--arch', 'x64', '--out', out]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/checksum mismatch for bash-x64\.exe/);
      expect(result.stderr).toContain('0'.repeat(64));
      expect(result.stderr).toContain(sha256(x64));
      expect(() => readFileSync(out)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits non-zero when the fixture bytes do not match a listed hash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fauxnix-fetch-'));
    try {
      writeRelease(dir, { 'bash-x64.exe': Buffer.from('tampered-bytes'), 'bash-arm64.exe': arm64 }, goodSums());
      const out = join(dir, 'should-not-exist.exe');
      const result = run(['--fixture', dir, '--arch', 'x64', '--out', out]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/checksum mismatch for bash-x64\.exe/);
      expect(() => readFileSync(out)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('install --claude-shell copies FAUXNIX_FACADE_STUB with no manual copy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fauxnix-fetch-'));
    try {
      writeRelease(dir, { 'bash-x64.exe': x64, 'bash-arm64.exe': arm64 }, goodSums());
      const out = join(dir, 'fetched.exe');
      const result = run(['--fixture', dir, '--arch', 'x64', '--out', out]);
      expect(result.status, result.stderr).toBe(0);
      const launcher = join(dir, 'launcher');
      const exe = await buildLauncher({
        FAUXNIX_FACADE_STUB: out,
        FAUXNIX_FACADE_DIR: launcher,
      });
      expect(readFileSync(exe).equals(x64)).toBe(true);
      const marker = JSON.parse(readFileSync(join(launcher, 'bash.exe.launcher.json'), 'utf8'));
      expect(marker.mode).toBe('stub');
      expect(marker.stubPath).toBe(resolve(out));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('install --claude-shell picks up the stable cache when FAUXNIX_FACADE_STUB is unset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fauxnix-fetch-'));
    const home = join(dir, 'localapp');
    try {
      writeRelease(dir, { 'bash-x64.exe': x64, 'bash-arm64.exe': arm64 }, goodSums());
      const env: NodeJS.ProcessEnv = { ...process.env, LOCALAPPDATA: home };
      delete env.FAUXNIX_FACADE_STUB;
      const result = run(['--fixture', dir, '--arch', process.arch], env);
      expect(result.status, result.stderr).toBe(0);
      const expected = defaultFacadeStubPath({ LOCALAPPDATA: home }, process.arch);
      expect(expected).toBeTruthy();
      expect(result.stdout.trim()).toBe(`FAUXNIX_FACADE_STUB=${expected}`);
      const launcher = join(dir, 'launcher');
      const exe = await buildLauncher({
        LOCALAPPDATA: home,
        FAUXNIX_FACADE_DIR: launcher,
      });
      expect(readFileSync(exe).equals(readFileSync(expected!))).toBe(true);
      const marker = JSON.parse(readFileSync(join(launcher, 'bash.exe.launcher.json'), 'utf8'));
      expect(marker.mode).toBe('stub');
      expect(marker.stubPath).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
