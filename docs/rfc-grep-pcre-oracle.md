# RFC: keep the grep -P ASCII contract stable across Git Bash updates

Tracking: [#316](https://github.com/20000419/fauxnix/issues/316).

## Why

[Run 48717214208](https://github.com/20000419/fauxnix/actions/runs/48717214208)
shows three differences on the x64 Desktop Node 24 and both ARM64 jobs.
Those jobs report Git 2.56.1.windows.2; the three jobs where the grep tests
pass report 2.56.1.windows.1. Git's version alone does not identify its grep.

The same three differences reproduce with GNU grep 3.11 and 3.12 on Linux
(both linked to PCRE2 10.46). In a UTF-8 locale the latter enables Unicode
properties for word and space matching. In particular, the two versions
disagree on *whether* `caf` is a whole word in `café`, not just how the line
is printed.

## Contract

Keep [the documented ASCII classes](command-specs.md) and ASCII word edges
for `grep -P`. For these three fixtures, require both Fauxnix and GNU grep
with `LC_ALL=C` to return status 0, empty stderr and the exact ASCII-profile
stdout. Continue checking the live `C.UTF-8` oracle separately; accept only
the two recorded outcomes below. Other fixtures still compare directly
against `C.UTF-8`.

| Probe | Input | ASCII stdout | Unicode-aware stdout |
| --- | --- | --- | --- |
| `-Po '\w+'` | `ab_12 café\n` | `ab_12\ncaf\n` | `ab_12\ncafé\n` |
| `-Po '\s+'` | `a\u00a0b c\t\n` | ` \n\t\n` | `\u00a0\n \n\t\n` |
| `-Pw caf` | `café\n` | `café\n` | empty, status 1 |

## Non-goals

No locale switch in production, no change to decoding or the translator,
and no runner, architecture or Node version exemptions.

## Tests

Run `npm test -- test/grep-pcre.test.ts test/grep-pcre.windows.test.ts` on
Windows with Git Bash installed. The last row must emit the **entire**
accented line in Fauxnix; stripping a byte cannot pass. For an independent
oracle check, pipe the inputs above through both grep versions with each
locale, recording stdout and exit status. A Linux oracle check does not
exercise the Windows PowerShell host.
