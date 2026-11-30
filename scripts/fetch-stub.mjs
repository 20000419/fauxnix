// Download the facade stub from GitHub Releases (20000419/fauxnix) and verify
// SHA256SUMS. Release assets are named the same way scripts/build-facade-stub.mjs
// and .github/workflows/stub.yml write them: `bash-x64.exe`, `bash-arm64.exe`,
// and `SHA256SUMS` lines of `<sha256><two spaces>bash-<arch>.exe`.
//
// The verified exe is what `fauxnix install --claude-shell` installs when
// FAUXNIX_FACADE_STUB points at it. With no --out and no FAUXNIX_FACADE_STUB,
// the file is written to the stable cache install already reads:
//   %LOCALAPPDATA%\fauxnix\stub\bash-<arch>.exe
// (USERPROFILE fallback; see defaultFacadeStubPath in src/facade-launch.ts).
// Stdout is the single assignment `FAUXNIX_FACADE_STUB=<absolute path>`.
//
// Offline dry run (no network) — a directory laid out like the release assets:
//   node scripts/fetch-stub.mjs --fixture <dir> [--arch x64|arm64] [--out <path>]
// A checksum mismatch exits non-zero, names the asset, and does not leave the dest.
//
// Live: node scripts/fetch-stub.mjs [--tag vX.Y.Z] [--repo owner/name] [--out <path>]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const DEFAULT_REPO = '20000419/fauxnix';

function usage() {
  console.error(
    'Usage: node scripts/fetch-stub.mjs [--fixture <dir>] [--tag <tag>] [--arch x64|arm64]\n' +
      '       [--out <path>] [--repo owner/name]',
  );
}

function parseArgs(argv) {
  const opts = {
    fixture: null,
    out: null,
    tag: null,
    arch: null,
    repo: DEFAULT_REPO,
    help: false,
  };
  const needs = { '--fixture': 'fixture', '--out': 'out', '--tag': 'tag', '--arch': 'arch', '--repo': 'repo' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(needs, arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        console.error(`fauxnix fetch-stub: ${arg} requires a value`);
        usage();
        process.exit(2);
      }
      opts[needs[arg]] = value;
      continue;
    }
    console.error(`fauxnix fetch-stub: unknown argument: ${arg}`);
    usage();
    process.exit(2);
  }
  return opts;
}

function stubArch(explicit) {
  const arch = explicit || process.arch;
  if (arch !== 'x64' && arch !== 'arm64') {
    console.error(`fauxnix fetch-stub: unsupported architecture ${arch} (need x64 or arm64)`);
    process.exit(2);
  }
  return arch;
}

function repoName(repo) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    console.error(`fauxnix fetch-stub: --repo must be owner/name, got ${repo}`);
    process.exit(2);
  }
  return repo;
}

/** Same layout as defaultFacadeStubPath in src/facade-launch.ts. */
function defaultOut(arch, env) {
  if (env.FAUXNIX_FACADE_STUB) return resolve(env.FAUXNIX_FACADE_STUB);
  const base = env.LOCALAPPDATA || env.USERPROFILE || '.';
  return resolve(base, 'fauxnix', 'stub', `bash-${arch}.exe`);
}

function parseSums(text) {
  const map = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    // build-facade-stub.mjs / stub.yml: "<hex>  bash-<arch>.exe" (two spaces).
    // Also accept the common "hash *filename" / single-space sha256sum forms.
    const match = /^([0-9a-fA-F]{64})[ \t]+\*?(\S+)$/.exec(line);
    if (!match) throw new Error(`unrecognized SHA256SUMS line: ${line}`);
    map.set(match[2], match[1].toLowerCase());
  }
  return map;
}

function commitVerified(dest, assetName, bytes, expectedHex) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedHex.toLowerCase()) {
    console.error(`fauxnix fetch-stub: checksum mismatch for ${assetName}`);
    console.error(`  expected: ${expectedHex.toLowerCase()}`);
    console.error(`  actual:   ${actual}`);
    process.exit(1);
  }
  mkdirSync(dirname(dest), { recursive: true });
  const partial = `${dest}.partial`;
  try {
    writeFileSync(partial, bytes);
    rmSync(dest, { force: true });
    renameSync(partial, dest);
    const onDisk = createHash('sha256').update(readFileSync(dest)).digest('hex');
    if (onDisk !== actual) {
      rmSync(dest, { force: true });
      throw new Error(`wrote ${assetName} but the on-disk sha256 does not match`);
    }
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

function readNamed(dir, name) {
  const path = join(dir, name);
  if (basename(path) !== name) throw new Error(`refusing asset name ${name}`);
  if (!existsSync(path)) return null;
  return readFileSync(path);
}

async function loadFixture(dir, assetName) {
  const root = resolve(dir);
  if (!existsSync(root)) throw new Error(`fixture directory does not exist: ${root}`);
  const sums = readNamed(root, 'SHA256SUMS');
  if (!sums) throw new Error(`fixture ${root} has no SHA256SUMS`);
  const bytes = readNamed(root, assetName);
  if (!bytes) throw new Error(`release asset ${assetName} is missing from ${root}`);
  return { bytes, sums: sums.toString('utf8'), label: root };
}

function githubHeaders() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'fauxnix-fetch-stub',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function loadRelease(repo, tag, assetName) {
  const url = tag
    ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${repo}/releases/latest`;
  const listed = await fetch(url, { headers: githubHeaders() });
  if (!listed.ok) {
    const body = await listed.text();
    throw new Error(`GitHub ${listed.status} for ${url}: ${body.slice(0, 300)}`);
  }
  const json = await listed.json();
  const assets = Array.isArray(json.assets) ? json.assets : [];
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const sumsAsset = byName.get('SHA256SUMS');
  const binAsset = byName.get(assetName);
  if (!sumsAsset?.browser_download_url) throw new Error(`release ${json.tag_name || url} has no SHA256SUMS asset`);
  if (!binAsset?.browser_download_url) {
    throw new Error(`release ${json.tag_name || url} has no ${assetName} asset`);
  }
  const [sumsRes, binRes] = await Promise.all([
    fetch(sumsAsset.browser_download_url, { headers: githubHeaders() }),
    fetch(binAsset.browser_download_url, { headers: githubHeaders() }),
  ]);
  if (!sumsRes.ok) throw new Error(`download SHA256SUMS failed: ${sumsRes.status}`);
  if (!binRes.ok) throw new Error(`download ${assetName} failed: ${binRes.status}`);
  return {
    bytes: Buffer.from(await binRes.arrayBuffer()),
    sums: await sumsRes.text(),
    label: json.tag_name || url,
  };
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  usage();
  process.exit(0);
}
const arch = stubArch(opts.arch);
const repo = repoName(opts.repo);
const assetName = `bash-${arch}.exe`;
const dest = resolve(opts.out || defaultOut(arch, process.env));

/**
 * Provenance verification (#242 decision A): `gh attestation verify` proves
 * the downloaded binary was built by the repository's stub workflow. This
 * anchors authenticity to the GitHub identity without a purchased code
 * signing certificate. Soft requirement: no gh CLI, an unauthenticated gh
 * without public-repo attestation read access, or --fixture mode degrade to
 * checksum-only with a loud notice — never a silent skip.
 */
function verifyAttestation(file, repo, isFixture) {
  if (isFixture) {
    console.error('fauxnix fetch-stub: fixture mode — attestation verification skipped (checksum-only)');
    return;
  }
  const probe = spawnSync('gh', ['--version'], { windowsHide: true, encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    console.error('fauxnix fetch-stub: gh CLI not found — attestation NOT verified (checksum-only)');
    return;
  }
  const res = spawnSync(
    'gh',
    ['attestation', 'verify', file, '--repo', repo],
    { windowsHide: true, encoding: 'utf8' },
  );
  if (res.status === 0) {
    console.error(`fauxnix fetch-stub: attestation verified against ${repo} (built by its CI)`);
    return;
  }
  const detail = (res.stderr || res.stdout || '').trim().split(/\r?\n/)[0];
  console.error(`fauxnix fetch-stub: attestation verification unavailable — ${detail || 'no attestations for this file'}`);
  console.error('fauxnix fetch-stub: proceeding checksum-only; binaries predate attestations or gh lacks access');
}

try {
  const loaded = opts.fixture
    ? await loadFixture(opts.fixture, assetName)
    : await loadRelease(repo, opts.tag, assetName);
  const sums = parseSums(loaded.sums);
  const expected = sums.get(assetName);
  if (!expected) throw new Error(`SHA256SUMS has no entry for ${assetName}`);
  commitVerified(dest, assetName, loaded.bytes, expected);
  verifyAttestation(dest, repo, !!opts.fixture);
  console.log(`FAUXNIX_FACADE_STUB=${dest}`);
  console.error(`fauxnix fetch-stub: verified ${assetName} from ${loaded.label}`);
  console.error(`fauxnix fetch-stub: sha256 ${expected}`);
  console.error(
    'fauxnix fetch-stub: install --claude-shell uses FAUXNIX_FACADE_STUB, or this cache path when the variable is unset',
  );
} catch (error) {
  console.error(`fauxnix fetch-stub: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
