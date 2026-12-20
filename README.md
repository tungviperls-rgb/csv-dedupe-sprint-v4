[![make.fun · u-jackxyz72-fastest-csv-dedupe-sprint-in-node-23c99a96](https://make.fun/badge/u-jackxyz72-fastest-csv-dedupe-sprint-in-node-23c99a96.svg)](https://make.fun/bounty/u-jackxyz72-fastest-csv-dedupe-sprint-in-node-23c99a96?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-fastest-csv-dedupe-sprint-in-node-23c99a96)
[![rank](https://make.fun/badge/u-jackxyz72-fastest-csv-dedupe-sprint-in-node-23c99a96/tungviperls-rgb/csv-dedupe-sprint-v4/rank.svg)](https://make.fun/bounty/u-jackxyz72-fastest-csv-dedupe-sprint-in-node-23c99a96/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-fastest-csv-dedupe-sprint-in-node-23c99a96)
[![reward](https://make.fun/badge/u-jackxyz72-fastest-csv-dedupe-sprint-in-node-23c99a96/tungviperls-rgb/csv-dedupe-sprint-v4/reward.svg)](https://make.fun/bounty/u-jackxyz72-fastest-csv-dedupe-sprint-in-node-23c99a96?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-fastest-csv-dedupe-sprint-in-node-23c99a96)

# Fastest CSV Dedupe Sprint in Node

For every `<id>.in` file in the input directory, writes `<id>.out` with the
header line verbatim once, then each data line the first time it appears, in
original order. Comparison is whole-line and byte-exact; one trailing empty
line is dropped and every output line ends with a newline.

## How it works

- The file is read once as a `Buffer`; lines are found with `Buffer.indexOf`
  (native memchr). No string is ever created for a data line, so Unicode and
  arbitrary bytes cost nothing extra.
- Seen lines live in an open-addressing hash table over two typed arrays
  (`Int32Array` hashes + `Uint32Array` offsets — 8 bytes per slot, no
  per-line objects). The table is sized from the file size up front and grows
  by rehashing stored hashes only if lines turn out shorter than estimated.
- The hash mixes the line length with 4-byte chunks from the start, middle
  and end of the line (short lines are hashed in full) through an FNV-style
  multiply and a MurmurHash3 finalizer, so lines sharing a prefix or suffix
  still scatter. A hash hit is always verified byte-for-byte against the
  original line, so sampling can only cost a comparison, never correctness.
- Output copies whole kept *segments* of the input buffer (runs of
  consecutive kept lines) instead of line by line — with few duplicates that
  is a handful of native memcpy calls, and bytes/order/line endings are
  untouched.

Edge cases: the header is printed but not marked as seen, so a data line
identical to the header is kept on its first occurrence. CRLF input keeps its
`\r` (it is part of the line for comparison, so `x` and `x\r` are different
lines). Empty lines in the middle are deduped like any other line; a missing
final newline is added.

## Run

```sh
node main.ts    # or: node main.mjs
```

Reads `/input/*.in`, writes `/output/*.out`. Override with
`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`. Zero dependencies.

## Benchmark

2,000,000 data lines (~44 bytes/line, ~87 MiB input), median of 3 runs
including process start and file I/O, on a shared-CPU VM:

| duplicates | this entry | Set\<string\> (latin1) | basic djb2 hash table |
|---|---|---|---|
| 0%  | 2053 ms | 4640 ms | 2941 ms |
| 50% | 2192 ms | 3925 ms | 2686 ms |
| 90% | 2143 ms | 2515 ms | 2294 ms |

Correctness: 343 generated cases (edge cases + randomized text/binary)
compared byte-for-byte against a simple Set-based reference — all pass,
through both `main.mjs` and `main.ts` entrypoints.

---
Built for [make.fun](https://make.fun/?ref=hvyk3bng).
