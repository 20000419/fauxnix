// Builds the facade stub binary (RFC #224 Option B, #242): native/facade-stub.c
// → dist-stub/bash-<arch>.exe plus a SHA256SUMS file. The stub is the GA
// replacement for the ~85 MB Node SEA copy: `install --claude-shell` picks it
// up via FAUXNIX_FACADE_STUB.
//
// Local: node scripts/build-facade-stub.mjs [--arch x64|arm64]
//   x64:   gcc or clang on PATH (mingw-w64) — cl.exe via CI
//   arm64: llvm-mingw or MSVC cross; not attempted when unavailable
// CI: .github/workflows/stub.yml builds both arches with MSVC and publishes
// the artifact + checksums. Code signing requires a maintainer certificate
// and is a deliberate no-op here — see the workflow comments.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const arch = process.argv.includes('--arch')
  ? process.argv[process.argv.indexOf('--arch') + 1]
  : 'x64';
if (arch !== 'x64' && arch !== 'arm64') {
  console.error('fauxnix stub: --arch must be x64 or arm64');
  process.exit(2);
}
const source = resolve('native/facade-stub.c');
if (!existsSync(source)) {
  console.error('fauxnix stub: native/facade-stub.c not found (run from the repo root)');
  process.exit(2);
}

function tryRun(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return out;
  } catch {
    return null;
  }
}

function buildWith(compiler, extraArgs) {
  const outDir = resolve('dist-stub');
  mkdirSync(outDir, { recursive: true });
  const exe = resolve(outDir, `bash-${arch}.exe`);
  execFileSync(compiler, [
    '-O2', '-municode', '-o', exe, source, '-lshell32', '-luser32', ...extraArgs,
  ], { stdio: 'inherit' });
  return exe;
}

let exe = null;
if (arch === 'arm64') {
  // llvm-mingw targets aarch64-w64-mingw32; MSVC cross-compile is CI-only
  const prefixes = ['aarch64-w64-mingw32-gcc', 'aarch64-w64-mingw32-clang'];
  for (const cc of prefixes) {
    if (tryRun(cc, ['--version'])) { exe = buildWith(cc, []); break; }
  }
  if (!exe) {
    console.error('fauxnix stub: no aarch64 cross-compiler on PATH; build arm64 on CI (.github/workflows/stub.yml)');
    process.exit(2);
  }
} else {
  for (const cc of ['gcc', 'clang', 'cc']) {
    if (tryRun(cc, ['--version'])) { exe = buildWith(cc, []); break; }
  }
  if (!exe) {
    console.error('fauxnix stub: no gcc/clang on PATH; install mingw-w64 or build on CI');
    process.exit(2);
  }
}

const sum = createHash('sha256').update(readFileSync(exe)).digest('hex');
const sumsPath = resolve('dist-stub', 'SHA256SUMS');
const line = `${sum}  bash-${arch}.exe\n`;
const existing = existsSync(sumsPath) ? readFileSync(sumsPath, 'utf8') : '';
const kept = existing
  .split('\n')
  .filter((l) => l && !l.endsWith(`bash-${arch}.exe`))
  .join('\n');
writeFileSync(sumsPath, (kept ? kept + '\n' : '') + line);
console.log(`fauxnix stub: built ${exe}`);
console.log(`sha256 ${sum}`);
