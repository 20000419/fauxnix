# RFC: opt-in workflow provenance for facade stub downloads

Tracking: [#317](https://github.com/20000419/fauxnix/issues/317). Follow-up to [#242](https://github.com/20000419/fauxnix/issues/242).

## Why

The release checksum verifies the downloaded bytes against the accompanying
list. A maintainer may also want evidence of which workflow built those bytes.
Make that a requirement on request, without requiring GitHub CLI for ordinary
installs or offline fixtures.

## Contract

From a source checkout, with a trusted GitHub CLI on PATH that supports
[`gh attestation verify --signer-workflow`](https://cli.github.com/manual/gh_attestation_verify)
and has access to the repository's attestations:

```sh
node scripts/fetch-stub.mjs --arch x64 --require-attestation
```

- Require a matching SHA-256 and a successful GitHub provenance check for
  `20000419/fauxnix/.github/workflows/stub.yml`. An explicit `--repo owner/name`
  changes both the release source and the expected signer repository.
- Stage the named asset next to the cache, verify it, recheck the staged
  bytes, then rename it into place. Do not pre-delete the previous file.
  A missing or incompatible CLI, failed verification or verification timeout
  exits nonzero in strict mode without replacing the cache or printing
  `FAUXNIX_FACADE_STUB`. The previous file, if any, is not newly verified.
- `--fixture` is offline and checksum-only; combining it with strict mode is
  a usage error. Without the flag, retain #242's repository-level best-effort
  attestation check and explicit warning on checksum-only fallback.

## Non-goals

This checks a workflow identity, not a tag or source commit. The v2.3.0
release assets were built separately from the tag. This option does not
enable code signing, change release publication, check later local edits or
enforce a policy in `npm install` or `fauxnix install --claude-shell`.
The fetch script is not part of the npm package.

## Tests

Run `npm run build`, then `npm test -- --dir test test/fetch-stub.test.ts`.
Offline tests run the script in fresh Node processes with a local release
fixture and a simulated GitHub CLI. Check the requested signer, verification
before replacement, checksum rejection, failure preservation and compatibility
fallback. These tests do not attest a real binary. Check an actual release
separately using the command above with `--tag` and a fresh `--out` path.
