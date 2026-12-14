# RFC: short file previews with `head`

Tracking: [#323](https://github.com/20000419/fauxnix/issues/323), follow-up to
the stdin newline work in [#286](https://github.com/20000419/fauxnix/pull/286).

## Why

Even `head -n 1 file` reads and splits the entire file before choosing a line.
This change is limited to the read path. Preserving an unterminated last
line at the output boundary is separate work under #323.

## Contract

- After the existing file checks, a positive preview of up to 128 lines
  (including the default 10) of a file larger than 16 KiB may use one
  16 KiB buffer and one read. Return early only if the bytes actually read
  include all requested line endings and the selected bytes are ASCII.
- Keep the current CRLF and CR to LF normalization. A CR in the last byte
  of the probe terminates a line whether or not LF follows it.
- The existing decoder chooses UTF-8, then GBK, then ASCII based on the
  **whole file**. Only ASCII prefixes are independent of that choice. For a
  non-ASCII or incomplete prefix, close the probe and use the full decoder.
  That fallback can read the whole file in addition to the probe.

## Non-goals

No new flags, path handling, encoding rules or changes to output, byte mode,
stdin, zero/negative counts, `tail` or `grep`. This is not a streaming reader
for arbitrary files.

## Tests

Check complete lines against GNU `head`, CRLF against the existing LF
contract, and short/unterminated files against the previous behavior.
Exercise a long first line, a probe boundary, and a non-ASCII prefix whose
encoding is determined by a byte after the probe.

Build both checkouts. Run `node scripts/benchmark-runtime-workloads.mjs BASE .`
on Windows to compare `head_small` and `head_large` with identical first ten
lines. Timings alternate warmed hosts and exclude startup and translation.
