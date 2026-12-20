// Fastest CSV dedupe sprint — Node, zero dependencies.
//
// For every `<id>.in` file in the input directory, write `<id>.out`:
// the header line verbatim once, then each data line the first time it
// appears, in original order. Comparison is whole-line, byte-exact
// (a trailing `\r` from CRLF input is part of the line and is kept).
// One trailing empty line is dropped; every output line ends in `\n`.
//
// Design (built for speed + leanness, correctness first):
//  * The whole file is read once as a Buffer. Lines are located with
//    Buffer.indexOf (native memchr) — no string is ever created for a
//    data line, so Unicode / arbitrary bytes cost nothing extra.
//  * Seen lines live in an open-addressing hash table over two
//    Uint32Arrays (hash, offset) — 8 bytes per slot, no per-line
//    objects, no Set of strings. The table is sized from the file
//    size up front and only grows (rehashing from stored hashes)
//    if the estimate was too small.
//  * The hash mixes the line length plus 4-byte chunks from the
//    start, middle and end of the line through an FNV-style multiply
//    and a MurmurHash3 finalizer, so similar lines (shared prefix,
//    shared suffix, timestamps) still scatter across the table.
//    Short lines are hashed in full. A hash hit is always verified
//    byte-for-byte against the original line in the input buffer,
//    so sampling can only ever cost a comparison, never correctness.
//  * Output is assembled by copying whole kept *segments* of the
//    input buffer (runs of consecutive kept lines) instead of line
//    by line. With few duplicates that is a handful of native
//    memcpy calls; the bytes, line endings and order are untouched.
//  * The header is printed but is NOT inserted into the seen table:
//    a data line identical to the header is kept on its first
//    occurrence like any other data line.

import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR || '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR || '/output';

// Hash one line. Everything is inlined — no helper calls in the hot
// path: at millions of lines, eleven function calls per line cost
// more than the arithmetic they wrap. Chunk reads are little-endian
// 32-bit loads assembled from bytes (line starts are unaligned, so
// a Uint32Array view cannot be used).
function hashLine(b, start, len) {
  let h = (0x9e3779b9 ^ len) | 0;
  if (len <= 32) {
    // Short line: hash every byte, in 4-byte chunks, with an
    // overlapping final chunk covering the tail.
    let i = start;
    const chunkEnd = start + (len & ~3);
    for (; i < chunkEnd; i += 4) {
      h = Math.imul(h ^ (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)), 0x01000193);
    }
    if (len & 3) {
      if (len >= 4) {
        const t = start + len - 4;
        h = Math.imul(h ^ (b[t] | (b[t + 1] << 8) | (b[t + 2] << 16) | (b[t + 3] << 24)), 0x01000193);
      } else {
        for (; i < start + len; i++) h = Math.imul(h ^ b[i], 0x01000193);
      }
    }
  } else {
    // Long line: sample six chunks — start, middle, end. Similar
    // lines (shared prefix/suffix) still scatter, and any difference
    // outside the sample is caught by the byte-compare on a hash
    // hit, so sampling trades only comparisons, never correctness.
    const mid = start + ((len >> 1) & ~3);
    const end = start + len;
    let i = start;
    h = Math.imul(h ^ (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)), 0x01000193);
    i += 4;
    h = Math.imul(h ^ (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)), 0x01000193);
    i = mid - 4;
    h = Math.imul(h ^ (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)), 0x01000193);
    i = mid;
    h = Math.imul(h ^ (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)), 0x01000193);
    i = end - 8;
    h = Math.imul(h ^ (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)), 0x01000193);
    i = end - 4;
    h = Math.imul(h ^ (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)), 0x01000193);
  }
  // MurmurHash3-style finalizer: avalanches the mixed chunks so the
  // low bits (used for table indexing) are as random as the high bits.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h === 0 ? 1 : h; // 0 is the empty-slot sentinel
}

function dedupeBuffer(buf) {
  const n = buf.length;
  if (n === 0) return buf;

  // --- seen-line table, sized from the file size -------------------
  // Assume ~32 bytes/line; capacity keeps load factor under ~0.7.
  // If lines turn out shorter, the table grows by rehashing the
  // stored (hash, offset) pairs — line bytes are never re-read.
  let cap = 1024;
  const estLines = n >> 5;
  while (cap < estLines * 1.5 && cap < 1 << 24) cap <<= 1;
  let mask = cap - 1;
  let hashes = new Int32Array(cap); // 0 = empty (hashLine never returns 0)
  let offsets = new Uint32Array(cap);
  let used = 0;

  const grow = () => {
    const oldHashes = hashes;
    const oldOffsets = offsets;
    cap <<= 1;
    mask = cap - 1;
    hashes = new Int32Array(cap);
    offsets = new Uint32Array(cap);
    for (let i = 0; i < oldHashes.length; i++) {
      const h = oldHashes[i];
      if (h === 0) continue;
      let slot = h & mask;
      while (hashes[slot] !== 0) slot = (slot + 1) & mask;
      hashes[slot] = h;
      offsets[slot] = oldOffsets[i];
    }
  };

  // --- scan lines, remember kept segments --------------------------
  // A segment is a run of consecutive kept lines copied verbatim
  // (including their original `\n` / `\r\n` endings). A duplicate
  // closes the current segment just before it and opens a new one
  // just after it.
  const segStarts = [];
  const segEnds = [];
  let segStart = 0;

  let pos = 0;
  let isHeader = true;
  while (pos < n) {
    const nl = buf.indexOf(10, pos); // '\n'
    const lineEnd = nl === -1 ? n : nl;
    const next = nl === -1 ? n : nl + 1;
    const len = lineEnd - pos;

    if (isHeader) {
      isHeader = false; // header: kept, but not marked as seen
    } else {
      const h = hashLine(buf, pos, len);
      let slot = h & mask;
      let duplicate = false;
      for (;;) {
        const slotHash = hashes[slot];
        if (slotHash === 0) {
          hashes[slot] = h;
          offsets[slot] = pos;
          if (++used > cap * 0.7) grow();
          break;
        }
        if (slotHash === h) {
          // Verify byte-for-byte against the stored line. Its end is
          // the next '\n' after its offset (or EOF); length must
          // match before paying for the compare.
          const other = offsets[slot];
          const otherNl = buf.indexOf(10, other);
          const otherLen = (otherNl === -1 ? n : otherNl) - other;
          if (otherLen === len &&
              buf.compare(buf, pos, lineEnd, other, other + len) === 0) {
            duplicate = true;
            break;
          }
        }
        slot = (slot + 1) & mask;
      }
      if (duplicate) {
        if (segStart < pos) {
          segStarts.push(segStart);
          segEnds.push(pos);
        }
        segStart = next;
      }
    }
    pos = next;
  }
  if (segStart < n) {
    segStarts.push(segStart);
    segEnds.push(n);
  }

  // --- assemble output ----------------------------------------------
  let total = 0;
  for (let i = 0; i < segStarts.length; i++) total += segEnds[i] - segStarts[i];
  // Every output line must end with a newline. Segments copied from
  // the input already end with one, except possibly a final kept
  // line whose input had no trailing newline.
  const lastSeg = segStarts.length - 1;
  const needNewline = total > 0 && buf[segEnds[lastSeg] - 1] !== 10;
  const out = Buffer.allocUnsafe(total + (needNewline ? 1 : 0));
  let writePos = 0;
  for (let i = 0; i < segStarts.length; i++) {
    writePos += buf.copy(out, writePos, segStarts[i], segEnds[i]);
  }
  if (needNewline) out[writePos] = 10;
  return out;
}

function main() {
  if (!existsSync(INPUT_DIR)) return;
  mkdirSync(OUTPUT_DIR, { recursive: true });
  for (const name of readdirSync(INPUT_DIR)) {
    if (!name.endsWith('.in')) continue;
    const data = readFileSync(join(INPUT_DIR, name));
    const result = dedupeBuffer(data);
    writeFileSync(join(OUTPUT_DIR, name.slice(0, -3) + '.out'), result);
  }
}

main();
