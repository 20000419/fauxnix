import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// #242 phase 1: the stub source, its build entry, and the CI pipeline are
// repo fixtures; the binary itself is a CI artifact (dist-stub/ is ignored).
// The runtime contract (routing config next to the copied exe, stub picked
// up via FAUXNIX_FACADE_STUB) is covered by facade-launch tests + the CI
// smoke step that runs `bash.exe -c` through a freshly built stub.

describe('facade stub pipeline (#242)', () => {
  it('ships the stub source with the routing contract', () => {
    const src = readFileSync('native/facade-stub.c', 'utf8');
    expect(src).toContain('fauxnix-launch.json');
    expect(src).toContain('CreateProcessW');
    // argv is forwarded verbatim; the stub's own argv[0] is dropped
    expect(src).toContain('i = 1; i < argc; i++');
    // stdio is inherited, exit code is the child's
    expect(src).toContain('GetExitCodeProcess');
  });

  it('ships the build script with arch + checksum handling', () => {
    const build = readFileSync('scripts/build-facade-stub.mjs', 'utf8');
    expect(build).toContain('bash-<arch>.exe');
    expect(build).toContain('SHA256SUMS');
    expect(build).toContain('--arch');
  });

  it('ships the CI workflow building both arches with attestations and release upload', () => {
    const wf = readFileSync('.github/workflows/stub.yml', 'utf8');
    expect(wf).toContain('bash-x64.exe');
    expect(wf).toContain('bash-arm64.exe');
    expect(wf).toContain('stub-smoke-ok');
    // decision A on #242: build provenance anchors authenticity to this repo's CI
    expect(wf).toContain('actions/attest-build-provenance');
    expect(wf).toContain('attestations: write');
    expect(wf).toContain('id-token: write');
    // v* tags attach the binaries + sums to the release for fetch-stub
    expect(wf).toContain('gh release upload');
    // a purchased signtool certificate can still layer on top later
    expect(wf).toContain('signtool');
  });

  it('keeps stub binaries out of the npm package and the repo', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    const files = (pkg.files ?? []).join(',');
    expect(files).not.toContain('dist-stub');
    const ignore = readFileSync('.gitignore', 'utf8');
    expect(ignore).toContain('dist-stub/');
    expect(existsSync('native/facade-stub.c')).toBe(true);
  });
});
