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
// A checksum mismatch exits non-zero, names the asset, and leaves the destination untouched.
//
// Live: node scripts/fetch-stub.mjs [--tag vX.Y.Z] [--repo owner/name] [--out <path>]
// Add --require-attestation to require this repo's stub workflow before promotion.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const DEFAULT_REPO = '20000419/fauxnix';

function usage() {
  console.error(
    'Usage: node scripts/fetch-stub.mjs [--fixture <dir>] [--tag <tag>] [--arch x64|arm64]\n' +
      '       [--out <path>] [--repo owner/name] [--require-attestation]\n' +
      '       --require-attestation requires GitHub CLI and a live release (not --fixture).',
  );
}

function parseArgs(argv) {
  const opts = {
    fixture: null,
    out: null,
    tag: null,
    arch: null,
    repo: DEFAULT_REPO,
    requireAttestation: false,
    help: false,
  };
  const needs = { '--fixture': 'fixture', '--out': 'out', '--tag': 'tag', '--arch': 'arch', '--repo': 'repo' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--require-attestation') {
      opts.requireAttestation = true;
      continue;
    }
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

function commitVerified(dest, assetName, bytes, expectedHex, opts) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedHex.toLowerCase()) {
    console.error(`fauxnix fetch-stub: checksum mismatch for ${assetName}`);
    console.error(`  expected: ${expectedHex.toLowerCase()}`);
    console.error(`  actual:   ${actual}`);
    process.exit(1);
  }
  mkdirSync(dirname(dest), { recursive: true });
  // Keep the previous cache entry available until all requested checks pass.
  // A unique sibling directory keeps each concurrent fetch's cleanup local.
  const stage = mkdtempSync(join(dirname(dest), '.fauxnix-stub-'));
  const partial = join(stage, assetName);
  try {
    writeFileSync(partial, bytes, { flag: 'wx' });
    verifyAttestation(partial, opts);
    const onDisk = createHash('sha256').update(readFileSync(partial)).digest('hex');
    if (onDisk !== actual) {
      throw new Error(`wrote ${assetName} but the on-disk sha256 does not match`);
    }
    renameSync(partial, dest);
  } finally {
    rmSync(stage, { recursive: true, force: true });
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
if (opts.requireAttestation && opts.fixture) {
  console.error('fauxnix fetch-stub: --require-attestation cannot be used with --fixture');
  process.exit(2);
}
const arch = stubArch(opts.arch);
const repo = repoName(opts.repo);
const assetName = `bash-${arch}.exe`;
const dest = resolve(opts.out || defaultOut(arch, process.env));

/**
 * Preserve #242's best-effort repository check by default. Strict mode also
 * requires the signer workflow; neither mode pins the build to a release tag.
 */
function verifyAttestation(file, { repo, fixture, requireAttestation }) {
  if (fixture) {
    console.error('fauxnix fetch-stub: fixture mode — attestation verification skipped (checksum-only)');
    return;
  }
  const workflow = `${repo}/.github/workflows/stub.yml`;
  const args = ['attestation', 'verify', file, '--repo', repo];
  if (requireAttestation) args.push('--signer-workflow', workflow);
  const res = spawnSync('gh', args, {
    windowsHide: true, encoding: 'utf8', timeout: requireAttestation ? 60_000 : undefined,
  });
  if (!res.error && res.status === 0) {
    console.error(`fauxnix fetch-stub: attestation verified against ${requireAttestation ? workflow : repo}`);
    return;
  }
  const detail = res.error?.message || (res.stderr || res.stdout || '').trim().split(/\r?\n/)[0];
  const failure = `attestation NOT verified: ${detail || 'gh attestation verify failed'}`;
  if (requireAttestation) throw new Error(`${failure}; refusing to cache stub`);
  console.error(`fauxnix fetch-stub: ${failure}; proceeding checksum-only`);
}

try {
  const loaded = opts.fixture
    ? await loadFixture(opts.fixture, assetName)
    : await loadRelease(repo, opts.tag, assetName);
  const sums = parseSums(loaded.sums);
  const expected = sums.get(assetName);
  if (!expected) throw new Error(`SHA256SUMS has no entry for ${assetName}`);
  commitVerified(dest, assetName, loaded.bytes, expected, opts);
  console.log(`FAUXNIX_FACADE_STUB=${dest}`);
  console.error(`fauxnix fetch-stub: SHA256 verified ${assetName} from ${loaded.label}`);
  console.error(`fauxnix fetch-stub: sha256 ${expected}`);
  console.error(
    'fauxnix fetch-stub: install --claude-shell uses FAUXNIX_FACADE_STUB, or this cache path when the variable is unset',
  );
} catch (error) {
  console.error(`fauxnix fetch-stub: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
