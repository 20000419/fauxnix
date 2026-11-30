import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { nodeEngineRange, supportsNode } from './runtime-support.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveMcpLaunchTuple, sameMcpLaunchTuple, type McpLaunchTuple } from './mcp-launch.js';
import { sameQwenLaunchTuple } from './qwen-launch.js';
import { kimiConfigPath } from './install.js';
import { launcherStatus } from './facade-launch.js';

const execFileAsync = promisify(execFile);

export type PowerShellHostProbe = {
  languageMode: string;
  executionPolicy: string;
  /** Set when powershell.exe could not be read. languageMode may be empty. */
  error?: string;
};

export type DoctorOptions = {
  home?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  /** Injected MCP-module loader. Default: dynamic import of ./mcp.js (does not start the server). */
  loadMcp?: () => Promise<unknown>;
  /**
   * When true, harness/facade problems and a PowerShell host that cannot run
   * translated scripts fail `ok`. Default false: those findings are printed
   * only, so existing doctor runs stay non-fatal.
   */
  strict?: boolean;
  /**
   * LanguageMode and the effective ExecutionPolicy. Omit to run
   * `powershell.exe -NoProfile -Command`. Tests inject a result so CI does
   * not depend on the machine policy.
   */
  powerShellHost?: PowerShellHostProbe;
};

export type DoctorReport = {
  lines: string[];
  ok: boolean;
};

type LaunchResolution = ReturnType<typeof resolveMcpLaunchTuple>;
type ServerHit = { name: string; cfg: unknown };

const VALUE_INDENT = '             ';

/**
 * Windows PowerShell 5.1 probe. No `&&` / `||` and no ternary — those are
 * PowerShell 7 syntax. `-ExecutionPolicy` is intentionally omitted so
 * Get-ExecutionPolicy reports the effective policy (Group Policy included),
 * not the Bypass flag fauxnix passes when it launches a host.
 */
export const POWERSHELL_HOST_PROBE_SCRIPT = [
  "$mode = 'unknown'",
  "try { $mode = [string]$ExecutionContext.SessionState.LanguageMode } catch { $mode = 'unavailable' }",
  "$policy = 'unknown'",
  "try { $policy = [string](Get-ExecutionPolicy) } catch { $policy = 'unavailable' }",
  "Write-Output ('FAUXNIX_MODE=' + $mode)",
  "Write-Output ('FAUXNIX_POLICY=' + $policy)",
].join('; ');

let liveHostProbe: Promise<PowerShellHostProbe> | undefined;

export async function collectDoctorReport(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const home = opts.home ?? homedir();
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const nodeVersion = opts.nodeVersion ?? process.version;
  const launch = resolveMcpLaunchTuple();
  const host = await resolvePowerShellHost(opts.powerShellHost);

  const lines: string[] = [''];
  lines.push(...encodingLines(env));
  lines.push('');
  lines.push(...powerShellHostLines(host));
  lines.push('');

  const claude = detectClaude(home, cwd, env, launch);
  const codex = detectCodex(home, env, launch);
  const opencode = detectOpenCode(home, env, launch);
  const qwen = detectQwen(home, launch);
  const kimi = detectKimi(home, env, launch);
  const facade = detectFacade(env);
  // Absence ("not detected", experimental facade not installed) is not a
  // failure. A config or launcher that is present but wrong is.
  const harnessProblem = [claude, codex, opencode, qwen, kimi, facade].some(harnessTextIsProblem);
  lines.push(field('claude', claude));
  lines.push(field('codex', codex));
  lines.push(field('opencode', opencode));
  lines.push(field('qwen', qwen));
  lines.push(field('kimi', kimi));
  lines.push(field('facade', facade));
  lines.push('');

  const mcp = await mcpLines(nodeVersion, opts.loadMcp);
  lines.push(...mcp.lines);
  const hostProblem = powerShellHostIsProblem(host);
  if (opts.strict) {
    lines.push('');
    const failed = !mcp.ok || harnessProblem || hostProblem;
    lines.push(
      field(
        'strict',
        failed
          ? 'FAILED — harness, facade, or PowerShell host problems are fatal'
          : 'OK',
      ),
    );
  }
  return { lines, ok: mcp.ok && (!opts.strict || (!harnessProblem && !hostProblem)) };
}

function field(label: string, value: string): string {
  return `${label.padEnd(10)} : ${value}`;
}

function harnessTextIsProblem(text: string): boolean {
  if (text.includes('not detected')) return false;
  if (text.includes('not installed')) return false;
  if (text.startsWith('up to date')) return false;
  if (text.includes('fauxnix MCP configured')) return false;
  return (
    text.includes('not listed') ||
    text.includes('does not match') ||
    text.includes('unreadable') ||
    text.includes('not a JSON object') ||
    text.includes('additional fauxnix') ||
    text.startsWith('stale')
  );
}

function powerShellHostIsProblem(probe: PowerShellHostProbe): boolean {
  if (probe.error) return true;
  if (probe.languageMode !== 'FullLanguage') return true;
  // RemoteSigned / Unrestricted / Bypass still allow fauxnix's host because
  // the process passes -ExecutionPolicy Bypass. Restricted and AllSigned are
  // the policies that block an unsigned generated script when Group Policy
  // wins over that flag.
  return probe.executionPolicy === 'Restricted' || probe.executionPolicy === 'AllSigned';
}

async function resolvePowerShellHost(injected: PowerShellHostProbe | undefined): Promise<PowerShellHostProbe> {
  if (injected) return injected;
  if (!liveHostProbe) liveHostProbe = probePowerShellHost();
  return liveHostProbe;
}

async function probePowerShellHost(): Promise<PowerShellHostProbe> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-Command', POWERSHELL_HOST_PROBE_SCRIPT],
      { windowsHide: true, timeout: 15_000 },
    );
    return parsePowerShellHostProbe(String(stdout));
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stdout?: string | Buffer; stderr?: string | Buffer };
    const parsed = parsePowerShellHostProbe(err.stdout ? err.stdout.toString('utf8') : '');
    if (!parsed.error) return parsed;
    const stderr = err.stderr ? err.stderr.toString('utf8').trim() : '';
    const message =
      err.code === 'ENOENT' ? 'powershell.exe was not found' : stderr || err.message || 'powershell.exe probe failed';
    return { languageMode: parsed.languageMode, executionPolicy: parsed.executionPolicy, error: message };
  }
}

function parsePowerShellHostProbe(stdout: string): PowerShellHostProbe {
  let languageMode = '';
  let executionPolicy = '';
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('FAUXNIX_MODE=')) languageMode = trimmed.slice('FAUXNIX_MODE='.length).trim();
    if (trimmed.startsWith('FAUXNIX_POLICY=')) executionPolicy = trimmed.slice('FAUXNIX_POLICY='.length).trim();
  }
  if (!languageMode || !executionPolicy) {
    return {
      languageMode,
      executionPolicy,
      error: 'probe output did not include LanguageMode and ExecutionPolicy',
    };
  }
  return { languageMode, executionPolicy };
}

export function interpretPowerShellHost(probe: PowerShellHostProbe): string {
  if (probe.error) {
    return `probe failed: ${probe.error} LanguageMode and ExecutionPolicy were not read.`;
  }
  return `${languageBlurb(probe.languageMode)} ${policyBlurb(probe.executionPolicy)}`;
}

function languageBlurb(mode: string): string {
  switch (mode) {
    case 'FullLanguage':
      return 'FullLanguage: translated scripts may call .NET types.';
    case 'ConstrainedLanguage':
      return 'ConstrainedLanguage: .NET calls in translated scripts are blocked (AppLocker, WDAC, or a lockdown policy); fauxnix commands will fail until the session is FullLanguage.';
    case 'RestrictedLanguage':
      return 'RestrictedLanguage: the script language is disabled, so translated scripts cannot run.';
    case 'NoLanguage':
      return 'NoLanguage: only commands are allowed, so translated scripts cannot run.';
    default:
      return `LanguageMode ${mode || 'unknown'}: expected FullLanguage for translated scripts.`;
  }
}

function policyBlurb(policy: string): string {
  switch (policy) {
    case 'Restricted':
      return 'Restricted: script files are not allowed to run. fauxnix launches with -ExecutionPolicy Bypass, which does not override a Group Policy lock.';
    case 'AllSigned':
      return 'AllSigned: only signed scripts run. The generated host script is unsigned, so a Group Policy lock blocks it; -ExecutionPolicy Bypass does not override Group Policy.';
    case 'RemoteSigned':
      return 'RemoteSigned: local scripts run; scripts from the internet must be signed. fauxnix writes its host locally and still passes -ExecutionPolicy Bypass.';
    case 'Unrestricted':
      return 'Unrestricted: scripts run. Downloaded scripts may warn before running.';
    case 'Bypass':
      return 'Bypass: execution policy does not restrict scripts.';
    case 'Undefined':
      return 'Undefined: this scope sets no policy. The effective policy falls through to a more specific scope; Windows clients often end at Restricted.';
    case 'Default':
      return 'Default: scope alias for the default policy, not a separate effective mode.';
    default:
      return `ExecutionPolicy ${policy || 'unknown'}: fauxnix passes -ExecutionPolicy Bypass, which does not override Group Policy.`;
  }
}

function powerShellHostLines(probe: PowerShellHostProbe): string[] {
  if (probe.error && !probe.languageMode) {
    return [field('ps-host', 'probe failed'), VALUE_INDENT + interpretPowerShellHost(probe)];
  }
  const mode = probe.languageMode || 'unknown';
  const policy = probe.executionPolicy || 'unknown';
  return [
    field('ps-host', `LanguageMode=${mode}; ExecutionPolicy=${policy}`),
    VALUE_INDENT + interpretPowerShellHost(probe),
  ];
}

function detectFacade(env: NodeJS.ProcessEnv): string {
  const status = launcherStatus(env);
  const pointed =
    env['CLAUDE_CODE_GIT_BASH_PATH'] === status.exePath ? ', CLAUDE_CODE_GIT_BASH_PATH points at it' : '';
  if (!status.installed) return 'not installed (experimental: fauxnix install --claude-shell)';
  return `${status.upToDate ? 'up to date' : 'stale'} at ${status.exePath}${pointed}`;
}

function encodingLines(env: NodeJS.ProcessEnv): string[] {
  const raw = env.FAUXNIX_NATIVE_ENCODING;
  const current =
    raw === undefined || raw === ''
      ? 'unset → utf8 (default)'
      : raw === 'ansi'
        ? 'ansi → GBK-native admin tools'
        : `${raw} → utf8 (only ansi selects GBK)`;
  return [
    field('encoding', 'UTF-8 default for native-tool pipelines'),
    VALUE_INDENT + `current FAUXNIX_NATIVE_ENCODING=${current}`,
    VALUE_INDENT + 'set FAUXNIX_NATIVE_ENCODING=ansi for GBK-native admin tools (ipconfig, tasklist)',
  ];
}

function detectClaude(home: string, cwd: string, env: NodeJS.ProcessEnv, launch: LaunchResolution): string {
  const userPath = claudeUserConfigPath(home, env);
  const projectPath = join(cwd, '.mcp.json');
  const userExists = existsSync(userPath);
  const projectExists = existsSync(projectPath);

  let user: ReturnType<typeof inspectClaudeJson> | undefined;
  let project: ReturnType<typeof inspectClaudeJson> | undefined;
  if (userExists) user = inspectClaudeJson(userPath, launch, true);
  if (projectExists) {
    const inspected = inspectClaudeJson(projectPath, launch, false);
    // Project-scope Claude MCP is always a top-level mcpServers object.
    if (!inspected.parseError && inspected.hasTopLevelMcpServers) project = inspected;
  }

  if (!userExists && !project) return 'not detected — see README';

  if (user && user.hits.length) return claudeHitMessage(user.hits, userPath, launch);
  if (project && project.hits.length) return claudeHitMessage(project.hits, projectPath, launch);

  if (userExists && user?.parseError) {
    return `found ${userPath} (unreadable JSON) — see README`;
  }
  if (userExists) {
    return `found ${userPath}, fauxnix MCP not listed — run: claude mcp add fauxnix -- fauxnix mcp`;
  }
  return `found ${projectPath}, fauxnix MCP not listed — see README`;
}

function claudeHitMessage(hits: ServerHit[], path: string, launch: LaunchResolution): string {
  const custom = describeCustomKey(
    hits.map((hit) => hit.name),
    path,
    launch.ok && hits.every((hit) => matchesExpectedLaunch(hit.cfg, launch.value)),
    'see README',
  );
  return custom ?? `fauxnix MCP configured (${path})`;
}

export function claudeUserConfigPath(home: string, env: NodeJS.ProcessEnv): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  if (dir) return join(dir, '.claude.json');
  return join(home, '.claude.json');
}

export function codexConfigPath(home: string, env: NodeJS.ProcessEnv): string {
  const codexHome = env.CODEX_HOME?.trim() || join(home, '.codex');
  return join(codexHome, 'config.toml');
}

export function openCodeConfigPath(home: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  return join(xdg, 'opencode', 'opencode.json');
}

function inspectClaudeJson(
  path: string,
  launch: LaunchResolution,
  includeProjects: boolean,
): {
  parseError: boolean;
  hasTopLevelMcpServers: boolean;
  hits: ServerHit[];
} {
  const text = readText(path);
  if (text === undefined) {
    return { parseError: true, hasTopLevelMcpServers: false, hits: [] };
  }
  let data: unknown;
  try {
    data = JSON.parse(stripBom(text));
  } catch {
    return { parseError: true, hasTopLevelMcpServers: false, hits: [] };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { parseError: true, hasTopLevelMcpServers: false, hits: [] };
  }
  const rec = data as Record<string, unknown>;
  const hasTopLevelMcpServers = isServerMap(rec.mcpServers);
  const hits: ServerHit[] = [];
  if (hasTopLevelMcpServers) hits.push(...recognizedHits(rec.mcpServers, launch));
  if (includeProjects) {
    const projects = rec.projects;
    if (projects && typeof projects === 'object' && !Array.isArray(projects)) {
      for (const proj of Object.values(projects as Record<string, unknown>)) {
        if (!proj || typeof proj !== 'object' || Array.isArray(proj)) continue;
        const servers = (proj as Record<string, unknown>).mcpServers;
        if (isServerMap(servers)) hits.push(...recognizedHits(servers, launch));
      }
    }
  }
  return { parseError: false, hasTopLevelMcpServers, hits };
}

function detectCodex(home: string, env: NodeJS.ProcessEnv, launch: LaunchResolution): string {
  const path = codexConfigPath(home, env);
  if (!existsSync(path)) return 'not detected — see README';
  const text = readText(path);
  if (text === undefined) return `found ${path} (unreadable) — see README`;
  const body = stripBom(text);
  const tables = codexMcpTables(body).filter((table) => codexTablePointsAtFauxnix(table, launch));
  if (tables.length === 0) {
    if (hasCodexFauxnix(body)) return `fauxnix MCP configured (${path})`;
    return `found ${path}, fauxnix MCP not listed — run: codex mcp add fauxnix -- fauxnix mcp`;
  }
  const hits = tables.map((table) => ({
    name: table.name,
    cfg: { command: table.command, args: table.args },
  }));
  const custom = describeCustomKey(
    hits.map((hit) => hit.name),
    path,
    launch.ok && hits.every((hit) => matchesExpectedLaunch(hit.cfg, launch.value)),
    'run: codex mcp add fauxnix -- fauxnix mcp',
  );
  return custom ?? `fauxnix MCP configured (${path})`;
}

type CodexMcpTable = { name: string; command?: string; args: string[] };

function codexMcpTables(text: string): CodexMcpTable[] {
  const tables: CodexMcpTable[] = [];
  for (const table of text.split(/^\s*\[/m)) {
    const header = (table.split(/[\]\r\n]/, 1)[0] ?? '').trim();
    const server = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(.+)$/i.exec(header);
    if (!server) continue;
    const quoted = /^(?:"([^"]*)"|'([^']*)')$/.exec(server[1].trim());
    const name = quoted ? (quoted[1] ?? quoted[2] ?? server[1].trim()) : server[1].trim();
    const cmd = /^\s*command\s*=\s*(?:"([^"]*)"|'([^']*)')/im.exec(table);
    const command = cmd?.[1] ?? cmd?.[2];
    const argsMatch = /^\s*args\s*=\s*\[([^\]]*)\]/im.exec(table);
    const args = argsMatch
      ? [...argsMatch[1].matchAll(/"([^"]*)"|'([^']*)'/g)].map((match) => match[1] ?? match[2] ?? '')
      : [];
    tables.push({ name, command, args });
  }
  return tables;
}

function codexTableIsLegacyRecognized(table: CodexMcpTable): boolean {
  if (/^fauxnix$/i.test(table.name)) return true;
  if (table.command && isFauxnixExecutable(table.command)) return true;
  return table.args.some(isFauxnixExecutable);
}

function codexTablePointsAtFauxnix(table: CodexMcpTable, launch: LaunchResolution): boolean {
  if (codexTableIsLegacyRecognized(table)) return true;
  if (table.command && chunkReferencesFauxnix(table.command)) return true;
  if (table.args.some(chunkReferencesFauxnix)) return true;
  return launch.ok && matchesExpectedLaunch({ command: table.command, args: table.args }, launch.value);
}

export function hasCodexFauxnix(text: string): boolean {
  return codexMcpTables(text).some(codexTableIsLegacyRecognized);
}

function detectOpenCode(home: string, env: NodeJS.ProcessEnv, launch: LaunchResolution): string {
  const path = openCodeConfigPath(home, env);
  if (!existsSync(path)) return 'not detected — see README';
  const text = readText(path);
  if (text === undefined) return `found ${path} (unreadable) — see README`;
  let data: unknown;
  try {
    data = JSON.parse(stripBom(text));
  } catch {
    return `found ${path} (unreadable JSON) — see README`;
  }
  const hits = openCodeHits(data, launch);
  if (hits.length === 0) {
    if (hasOpenCodeFauxnix(data)) return `fauxnix MCP configured (${path})`;
    return `found ${path}, fauxnix MCP not listed — add mcp.fauxnix (see README)`;
  }
  const custom = describeCustomKey(
    hits.map((hit) => hit.name),
    path,
    launch.ok && hits.every((hit) => matchesExpectedLaunch(hit.cfg, launch.value)),
    'add mcp.fauxnix (see README)',
  );
  return custom ?? `fauxnix MCP configured (${path})`;
}

function openCodeHits(data: unknown, launch: LaunchResolution): ServerHit[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const mcp = (data as Record<string, unknown>).mcp;
  if (!isServerMap(mcp)) return [];
  const hits: ServerHit[] = [];
  const take = (map: unknown) => {
    if (!isServerMap(map)) return;
    hits.push(...recognizedHits(map, launch));
  };
  take(mcp);
  take((mcp as Record<string, unknown>).servers);
  return hits;
}

/** Kimi Code (`install --kimi`) — mcp.json under KIMI_CODE_HOME or ~/.kimi-code (#259). */
function detectKimi(home: string, env: NodeJS.ProcessEnv, launch: LaunchResolution): string {
  const path = kimiConfigPath(home, env);
  if (!existsSync(path)) return 'not detected — see README';
  const text = readText(path);
  if (text === undefined) return `found ${path} (unreadable) — see README`;
  let data: unknown;
  try {
    data = JSON.parse(stripBom(text));
  } catch {
    return `found ${path} (unreadable JSON) — see README`;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return `found ${path} (not a JSON object) — see README`;
  }
  const servers = (data as Record<string, unknown>).mcpServers;
  if (!isServerMap(servers)) {
    return `found ${path}, fauxnix MCP not listed — run: fauxnix install --kimi`;
  }
  const map = servers as Record<string, unknown>;
  if (launch.ok && sameMcpLaunchTuple(map.fauxnix, launch.value)) {
    return `fauxnix MCP configured with an absolute launcher (${path})`;
  }
  const hits = recognizedHits(map, launch);
  const custom = describeCustomKey(
    hits.map((hit) => hit.name),
    path,
    launch.ok && hits.every((hit) => matchesExpectedLaunch(hit.cfg, launch.value)),
    'run: fauxnix install --kimi',
  );
  if (custom) return custom;
  if (map.fauxnix != null || serverMapHasFauxnix(servers) || hits.length) {
    return `found ${path}, fauxnix MCP launcher does not match this installation — run: fauxnix install --kimi`;
  }
  return `found ${path}, fauxnix MCP not listed — run: fauxnix install --kimi`;
}

function detectQwen(home: string, launch: LaunchResolution): string {
  const path = join(home, '.qwen', 'settings.json');
  if (!existsSync(path)) return 'not detected — see README';
  const text = readText(path);
  if (text === undefined) return `found ${path} (unreadable) — see README`;
  let data: unknown;
  try {
    data = JSON.parse(stripBom(text));
  } catch {
    return `found ${path} (unreadable JSON) — see README`;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return `found ${path} (not a JSON object) — see README`;
  }
  const servers = (data as Record<string, unknown>).mcpServers;
  if (!isServerMap(servers)) {
    return `found ${path}, fauxnix MCP not listed — run: fauxnix install --qwen`;
  }
  const map = servers as Record<string, unknown>;
  const extraNames = fauxnixServerNames(servers).filter((name) => name !== 'fauxnix');
  if (extraNames.length) {
    return `found ${path}, additional fauxnix MCP entries (${extraNames.join(', ')}) — remove them, then run: fauxnix install --qwen`;
  }
  const config = map.fauxnix;
  if (launch.ok && sameQwenLaunchTuple(config, launch.value)) {
    return `fauxnix MCP configured with an absolute launcher (${path})`;
  }
  const hits = recognizedHits(map, launch);
  const custom = describeCustomKey(
    hits.map((hit) => hit.name),
    path,
    launch.ok && hits.every((hit) => matchesExpectedLaunch(hit.cfg, launch.value)),
    'run: fauxnix install --qwen',
  );
  if (custom) return custom;
  if (config != null || serverMapHasFauxnix(servers) || hits.length) {
    return `found ${path}, fauxnix MCP launcher does not match this installation — run: fauxnix install --qwen`;
  }
  return `found ${path}, fauxnix MCP not listed — run: fauxnix install --qwen`;
}

/**
 * Custom MCP key (#252): the server is not named "fauxnix" but its command
 * still points at this install. Returns undefined when a canonical `fauxnix`
 * key is present so those messages stay unchanged.
 */
function describeCustomKey(
  names: string[],
  path: string,
  absolute: boolean,
  mismatchHint: string,
): string | undefined {
  const unique: string[] = [];
  for (const name of names) if (!unique.includes(name)) unique.push(name);
  const custom = unique.filter((name) => !/^fauxnix$/i.test(name));
  if (custom.length === 0 || custom.length !== unique.length) return undefined;
  const listed = custom.join(', ');
  if (absolute) return `fauxnix MCP configured as "${listed}" with an absolute launcher (${path})`;
  return `found ${path}, fauxnix MCP server "${listed}" launcher does not match this installation — ${mismatchHint}`;
}

function recognizedHits(value: unknown, launch: LaunchResolution): ServerHit[] {
  if (!isServerMap(value)) return [];
  const hits: ServerHit[] = [];
  for (const [name, cfg] of Object.entries(value as Record<string, unknown>)) {
    if (name === 'servers') continue;
    if (isRecognizedFauxnix(name, cfg, launch)) hits.push({ name, cfg });
  }
  return hits;
}

function isRecognizedFauxnix(name: string, cfg: unknown, launch: LaunchResolution): boolean {
  if (looksLikeFauxnixServer(name, cfg)) return true;
  if (collectCommandChunks(cfg).some(chunkReferencesFauxnix)) return true;
  return launch.ok && matchesExpectedLaunch(cfg, launch.value);
}

function matchesExpectedLaunch(cfg: unknown, expected: McpLaunchTuple): boolean {
  if (sameMcpLaunchTuple(cfg, expected)) return true;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return false;
  const command = (cfg as Record<string, unknown>).command;
  if (!Array.isArray(command)) return false;
  const parts = command.filter((part): part is string => typeof part === 'string');
  const expectedParts = [expected.command, ...expected.args];
  return parts.length === expectedParts.length && parts.every((part, index) => part === expectedParts[index]);
}

export function hasOpenCodeFauxnix(data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const mcp = (data as Record<string, unknown>).mcp;
  if (!isServerMap(mcp)) return false;
  if (serverMapHasFauxnix(mcp)) return true;
  const nested = (mcp as Record<string, unknown>).servers;
  return isServerMap(nested) && serverMapHasFauxnix(nested);
}

export function isServerMap(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function serverMapHasFauxnix(value: unknown): boolean {
  return fauxnixServerNames(value).length > 0;
}

export function fauxnixServerNames(value: unknown): string[] {
  if (!isServerMap(value)) return [];
  const names: string[] = [];
  for (const [name, cfg] of Object.entries(value as Record<string, unknown>)) {
    if (name === 'servers') continue;
    if (looksLikeFauxnixServer(name, cfg)) names.push(name);
  }
  return names;
}

function looksLikeFauxnixServer(name: string, cfg: unknown): boolean {
  if (/^fauxnix(-cli)?$/i.test(name)) return true;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return false;
  const chunks = collectCommandChunks(cfg);
  return chunks.some(isFauxnixExecutable);
}

function collectCommandChunks(cfg: unknown): string[] {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return [];
  const rec = cfg as Record<string, unknown>;
  const chunks: string[] = [];
  if (typeof rec.command === 'string') chunks.push(rec.command);
  if (Array.isArray(rec.command)) {
    for (const part of rec.command) if (typeof part === 'string') chunks.push(part);
  }
  if (Array.isArray(rec.args)) {
    for (const part of rec.args) if (typeof part === 'string') chunks.push(part);
  }
  return chunks;
}

function chunkReferencesFauxnix(value: string): boolean {
  if (isFauxnixExecutable(value)) return true;
  const norm = value.replace(/\\/g, '/').toLowerCase();
  return /(?:^|\/)fauxnix(?:-cli)?(?:\/|$)/.test(norm);
}

function isFauxnixExecutable(s: string): boolean {
  const base = s.replace(/\\/g, '/').split('/').pop()?.trim() ?? '';
  return /^fauxnix(-cli)?(\.cmd|\.exe)?$/i.test(base);
}

async function mcpLines(
  nodeVersion: string,
  loadMcp?: () => Promise<unknown>,
): Promise<{ lines: string[]; ok: boolean }> {
  const nodeOk = supportsNode(nodeVersion);
  let moduleOk = false;
  let moduleDetail = '';
  try {
    const mod = await (loadMcp ?? defaultLoadMcp)();
    moduleOk =
      !!mod && typeof (mod as { startMcpServer?: unknown }).startMcpServer === 'function';
    if (!moduleOk) moduleDetail = 'startMcpServer export missing';
  } catch (e) {
    moduleDetail = e instanceof Error ? e.message : String(e);
  }

  const lines = [
    field('node', `${nodeVersion.startsWith('v') ? nodeVersion : 'v' + nodeVersion}${nodeOk ? ` (${nodeEngineRange} required)` : `  FAILED (requires ${nodeEngineRange})`}`),
    field('mcp', moduleOk ? 'module loads' : `FAILED to load${moduleDetail ? ': ' + moduleDetail : ''}`),
    VALUE_INDENT + 'start with: fauxnix mcp',
  ];
  return { lines, ok: nodeOk && moduleOk };
}

async function defaultLoadMcp(): Promise<unknown> {
  return import('./mcp.js');
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
