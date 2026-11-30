import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { USAGE, doctorOptionsFromArgv, runCli } from '../src/cli.js';
import {
  POWERSHELL_HOST_PROBE_SCRIPT,
  collectDoctorReport,
  interpretPowerShellHost,
  type DoctorOptions,
  type PowerShellHostProbe,
} from '../src/doctor.js';
import { resolveMcpLaunchTuple } from '../src/mcp-launch.js';

const healthyHost: PowerShellHostProbe = {
  languageMode: 'FullLanguage',
  executionPolicy: 'RemoteSigned',
};

const loadMcp = async () => ({ startMcpServer: async () => {} });

function baseOpts(home: string, extra: Partial<DoctorOptions> = {}) {
  return {
    home,
    cwd: home,
    env: {} as NodeJS.ProcessEnv,
    nodeVersion: 'v22.20.0',
    loadMcp,
    powerShellHost: healthyHost,
    ...extra,
  };
}

describe('doctor --strict (#259 follow-up)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), 'fauxnix-doctor-strict-'));
    dirs.push(dir);
    return dir;
  }

  it('parses --strict and rejects unknown doctor arguments before PowerShell', async () => {
    expect(USAGE).toContain('fauxnix doctor [--strict]');
    expect(doctorOptionsFromArgv(['--strict'])).toEqual({ strict: true, unknown: [] });
    expect(doctorOptionsFromArgv([])).toEqual({ strict: false, unknown: [] });
    const errors: string[] = [];
    const orig = console.error;
    const prev = process.exitCode;
    console.error = (...args: unknown[]) => {
      errors.push(args.map((arg) => String(arg)).join(' '));
    };
    process.exitCode = undefined;
    try {
      await runCli(['doctor', '--nope']);
      expect(process.exitCode).toBe(1);
    } finally {
      console.error = orig;
      process.exitCode = prev;
    }
    expect(errors.join('\n')).toContain('unknown doctor argument: --nope');
  });

  it('keeps harness problems non-fatal unless --strict is set', async () => {
    const home = tempHome();
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'npx' } } }));
    const loose = await collectDoctorReport(baseOpts(home));
    const text = loose.lines.join('\n');
    expect(text).toMatch(/claude\s+: found .+fauxnix MCP not listed/);
    expect(text).not.toMatch(/^strict\s+:/m);
    expect(loose.ok).toBe(true);

    const strict = await collectDoctorReport(baseOpts(home, { strict: true }));
    expect(strict.ok).toBe(false);
    expect(strict.lines.join('\n')).toMatch(/strict\s+: FAILED/);
  });

  it('does not fail --strict when harnesses are simply absent', async () => {
    const home = tempHome();
    const report = await collectDoctorReport(baseOpts(home, { strict: true }));
    const text = report.lines.join('\n');
    expect(text).toMatch(/claude\s+: not detected/);
    expect(text).toMatch(/facade\s+: not installed/);
    expect(text).toMatch(/strict\s+: OK/);
    expect(report.ok).toBe(true);
  });

  it('fails --strict when the facade launcher is installed but stale', async () => {
    const home = tempHome();
    const facadeDir = join(home, 'facade');
    mkdirSync(facadeDir);
    writeFileSync(join(facadeDir, 'bash.exe'), '');
    const env = { FAUXNIX_FACADE_DIR: facadeDir };
    const loose = await collectDoctorReport(baseOpts(home, { env }));
    expect(loose.lines.join('\n')).toMatch(/facade\s+: stale /);
    expect(loose.ok).toBe(true);
    const strict = await collectDoctorReport(baseOpts(home, { env, strict: true }));
    expect(strict.ok).toBe(false);
  });
});

describe('PowerShell LanguageMode and ExecutionPolicy probe', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('uses an injected probe and explains FullLanguage vs Restricted', async () => {
    const home = mkdtempSync(join(tmpdir(), 'fauxnix-doctor-probe-'));
    dirs.push(home);
    const report = await collectDoctorReport({
      ...baseOpts(home),
      powerShellHost: { languageMode: 'FullLanguage', executionPolicy: 'Restricted' },
    });
    const text = report.lines.join('\n');
    expect(text).toContain('LanguageMode=FullLanguage; ExecutionPolicy=Restricted');
    expect(text).toContain('FullLanguage: translated scripts may call .NET types.');
    expect(text).toContain('Restricted: script files are not allowed to run.');
    expect(text).toContain('does not override a Group Policy lock');
    expect(report.ok).toBe(true);
    const strict = await collectDoctorReport({
      ...baseOpts(home),
      strict: true,
      powerShellHost: { languageMode: 'FullLanguage', executionPolicy: 'Restricted' },
    });
    expect(strict.ok).toBe(false);
  });

  it('treats injected ConstrainedLanguage as fatal only with --strict', async () => {
    const home = mkdtempSync(join(tmpdir(), 'fauxnix-doctor-clm-'));
    dirs.push(home);
    const probe: PowerShellHostProbe = {
      languageMode: 'ConstrainedLanguage',
      executionPolicy: 'Bypass',
    };
    expect(interpretPowerShellHost(probe)).toContain('ConstrainedLanguage:');
    expect(interpretPowerShellHost(probe)).toContain('.NET calls in translated scripts are blocked');
    const loose = await collectDoctorReport({ ...baseOpts(home), powerShellHost: probe });
    expect(loose.ok).toBe(true);
    expect(loose.lines.join('\n')).toContain('LanguageMode=ConstrainedLanguage');
    const strict = await collectDoctorReport({ ...baseOpts(home), powerShellHost: probe, strict: true });
    expect(strict.ok).toBe(false);
    expect(strict.lines.join('\n')).toContain('ConstrainedLanguage:');
  });

  it('keeps the live probe script on Windows PowerShell 5.1 syntax', () => {
    expect(POWERSHELL_HOST_PROBE_SCRIPT).toContain('$ExecutionContext.SessionState.LanguageMode');
    expect(POWERSHELL_HOST_PROBE_SCRIPT).toContain('Get-ExecutionPolicy');
    expect(POWERSHELL_HOST_PROBE_SCRIPT).not.toMatch(/&&|\|\||\?/);
  });
});

describe('custom MCP server key (#252)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('recognizes a custom key that uses the absolute fauxnix launcher', async () => {
    const launch = resolveMcpLaunchTuple();
    expect(launch.ok).toBe(true);
    if (!launch.ok) return;
    const home = mkdtempSync(join(tmpdir(), 'fauxnix-doctor-key-'));
    dirs.push(home);
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          shell_tools: { command: launch.value.command, args: launch.value.args },
        },
      }),
    );
    const report = await collectDoctorReport(baseOpts(home, { strict: true }));
    const text = report.lines.join('\n');
    expect(text).toMatch(/claude\s+: fauxnix MCP configured as "shell_tools" with an absolute launcher/);
    expect(text).toContain(join(home, '.claude.json'));
    expect(report.ok).toBe(true);

    mkdirSync(join(home, '.kimi-code'));
    writeFileSync(
      join(home, '.kimi-code', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          bash_bridge: { command: 'fauxnix', args: ['mcp'] },
        },
      }),
    );
    const kimi = await collectDoctorReport(baseOpts(home));
    const kimiLine = kimi.lines.find((line) => line.startsWith('kimi'));
    expect(kimiLine).toContain('bash_bridge');
    expect(kimiLine).toMatch(/launcher does not match/);
  });
});
