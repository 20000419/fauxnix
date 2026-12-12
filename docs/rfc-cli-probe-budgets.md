# RFC: separate CLI cold starts from doctor fixture checks

Tracking: [#324](https://github.com/20000419/fauxnix/issues/324). Related: #259, #293.

## Why

In [the Core Node 22 job](https://github.com/20000419/fauxnix/actions/runs/48931471259/job/150494530744),
three consecutive `facade -c` processes took 6.1 s in a single 5 s test.
A single live invocation took 2.1 s. A config-only doctor test also ran
the machine policy probe, which has its own 15 s deadline. Neither test
should depend on every host starting in a fraction of the default budget.

On #321 the native session integration file passed all 195 tests on both
[Core Node 22](https://github.com/20000419/fauxnix/actions/runs/48931982490/job/150496226745)
and [Core Node 24](https://github.com/20000419/fauxnix/actions/runs/48931982490/job/150496226661).
The facade test still timed out in both jobs, independently of that fix.

## Contract

- Keep all three CLI probes and run them serially. Close stdin, await exit
  asynchronously, and give each child 15 s. Reject timeouts, signals and
  unexpected exit codes even when the version banner is absent.
- Use the existing host-probe injection for harness fixtures only. The
  separate Windows CLI smoke must report both LanguageMode and ExecutionPolicy
  from a real probe, without requiring a particular machine policy.

## Non-goals

No production changes, global timeout increase, retries, skipped cases,
test-count changes or runner changes.

## Tests

Run `npm test -- --dir test` and the Windows matrix. With an isolated
test-only delay of 2 s per CLI and 6 s for the policy probe, the three
affected checks should pass. A stalled CLI and a blank-output exit 1
must each fail the banner test.
