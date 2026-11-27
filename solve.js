// Faster drop-in for makefun-diff 1.0.0 (MIT, make.fun's own line diff).
//
// Same answer as makefun-diff 1.0.0 for every input, computed with the same
// rule: common line prefix, then common line suffix, then Myers's greedy
// search between them (deletion wins a tie, no edge pruning, snake over every
// run of equal lines), rendered as the same patch with 3 lines of context.
// The speed comes from the shape of the work, not from a different answer:
//
//   - Lines are tokenized once with indexOf, then interned to small integer
//     ids (one Map pass), so every line comparison in the search is an
//     integer comparison.
//   - A cheap greedy walk over the interned lines (jumping only to a line
//     that occurs once in each text, and only over at most 64 lines) yields
//     a valid edit script, hence a valid upper bound Dbound on the true
//     edit distance D*. Myers's search is then pruned to the diagonals that
//     can still belong to a shortest path: at level d, only k with
//     d + |(n-m) - k| <= Dbound. A diagonal outside that band cannot be on
//     any shortest path, and every diagonal of the reference's own path is
//     inside it, so the path found (and its tie-breaks) are unchanged.
//   - The Myers trace lives in one flat Int32Array (one slot per diagonal
//     per edit distance, no per-level arrays, no per-path objects), storing
//     x+1 with 0 for "undefined", so no initial fill is needed: a slot is
//     written exactly once, at its own level, before any later level reads
//     it.
//   - Most levels run a tight unchecked loop: the furthest point of the
//     previous level is provably still inside both texts (maxX < n and
//     maxX + d - 1 < m), so both edit candidates are always valid and the
//     per-diagonal work is one load, one comparison, the snake, one store.
//     The checked loop (with the validity tests) only runs for levels near
//     the ends of the texts, where a diagonal can actually run out of lines.
//
// Lines: a text is cut after every "\n" (the only separator; "\r" is part of
// its line); a last line with no "\n" is a line too; the empty text has no
// lines; "\n" has one empty line. Two lines are equal only when their code
// units match, the "\n" (or its absence) included.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
/** The greedy walk only jumps to a unique line at most this many lines ahead. */
const GREEDY_CAP = 64;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const lines = [];
  let start = 0;
  let idx;
  while ((idx = text.indexOf('\n', start)) !== -1) {
    lines.push(text.slice(start, idx + 1));
    start = idx + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/**
 * Intern the middle's lines to integer ids, shared between both texts.
 * Returns [ia, ib, posA, posB, countA, countB]: the id arrays, each id's
 * sorted positions in its text, and each id's occurrence counts.
 */
function intern(A, B) {
  const map = new Map();
  const ia = new Int32Array(A.length);
  const ib = new Int32Array(B.length);
  let next = 0;
  for (let i = 0; i < A.length; i++) {
    let id = map.get(A[i]);
    if (id === undefined) {
      id = next++;
      map.set(A[i], id);
    }
    ia[i] = id;
  }
  for (let i = 0; i < B.length; i++) {
    let id = map.get(B[i]);
    if (id === undefined) {
      id = next++;
      map.set(B[i], id);
    }
    ib[i] = id;
  }
  const countA = new Int32Array(next);
  const countB = new Int32Array(next);
  const posA = new Array(next);
  const posB = new Array(next);
  for (let i = 0; i < ia.length; i++) {
    const id = ia[i];
    countA[id]++;
    const arr = posA[id];
    if (arr === undefined) posA[id] = [i];
    else arr.push(i);
  }
  for (let j = 0; j < ib.length; j++) {
    const id = ib[j];
    countB[id]++;
    const arr = posB[id];
    if (arr === undefined) posB[id] = [j];
    else arr.push(j);
  }
  return [ia, ib, posA, posB, countA, countB];
}

/** First index in the sorted array arr whose value is >= x. */
function lowerBound(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The edit count of one valid edit script, found by a greedy walk: keep
 * equal lines; on a mismatch, jump to the next occurrence of the current
 * line in the other text when that line is unique in both texts and the
 * jump is short, else replace one line. A valid script's count is an upper
 * bound on the true edit distance, which is all the pruning needs.
 */
function greedyUpper(ia, ib, n, m, posA, posB, countA, countB) {
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < n && j < m) {
    if (ia[i] === ib[j]) {
      i++;
      j++;
      continue;
    }
    let j2 = -1;
    if (countA[ia[i]] === 1 && countB[ia[i]] === 1) {
      const pb = posB[ia[i]];
      const t = lowerBound(pb, j);
      if (t < pb.length) j2 = pb[t];
    }
    let i2 = -1;
    if (countA[ib[j]] === 1 && countB[ib[j]] === 1) {
      const pa = posA[ib[j]];
      const t = lowerBound(pa, i);
      if (t < pa.length) i2 = pa[t];
    }
    if (j2 !== -1 && j2 - j > GREEDY_CAP) j2 = -1;
    if (i2 !== -1 && i2 - i > GREEDY_CAP) i2 = -1;
    if (j2 === -1 && i2 === -1) {
      edits += 2;
      i++;
      j++;
      continue;
    }
    if (i2 === -1 || (j2 !== -1 && j2 - j <= i2 - i)) {
      edits += j2 - j;
      j = j2;
      i++;
      j++;
    } else {
      edits += i2 - i;
      i = i2;
      i++;
      j++;
    }
  }
  edits += n - i + (m - j);
  return edits;
}

/**
 * The edit script of the middle (A into B, interned ids) as forward runs
 * [{ kind: '=' | '-' | '+', count }], by Myers's greedy search with a flat
 * trace, pruned to diagonals that can belong to a shortest path
 * (Dbound >= the true distance). Coordinates are lines consumed: x in A,
 * y in B, diagonal k = x - y. Trace layout: level d starts at d*d; diagonal
 * k lives at d*d + (k + d); the value is the furthest x reached after the
 * snake, stored as x+1, with 0 for "undefined". Capacity starts at D = 4096
 * and doubles when a deeper level needs more.
 */
function myersOps(A, B, n, m, Dbound) {
  const delta = n - m;
  let cap = 4096 * 4096 + 2 * 4096 + 1;
  let V = new Int32Array(cap);

  // d = 0: snake from (0, 0).
  let x = 0;
  while (x < n && x < m && A[x] === B[x]) x++;
  V[0] = x + 1;
  let D = 0;
  let K = 0;
  let mx = x; // furthest x stored at the previous level (level 0 here)
  if (x < n || x < m) {
    let found = false;
    let checked = false; // once a level needs the validity tests, all later ones do
    for (let d = 1; !found; d++) {
      if (d > n + m) throw new Error('makefun-diff: the search ended without reaching both ends');
      const need = d * d + 2 * d + 1;
      if (need > V.length) {
        let nc = V.length * 2;
        while (nc < need) nc *= 2;
        const NV = new Int32Array(nc);
        NV.set(V);
        V = NV;
      }
      const base = d * d;
      const prevBase = (d - 1) * (d - 1);
      const lim = 2 * d - 2;
      // Kept diagonals: d + |delta - k| <= Dbound, within [-d, d], k = d (mod 2).
      let klo = delta - (Dbound - d);
      if (klo < -d) klo = -d;
      let khi = delta + (Dbound - d);
      if (khi > d) khi = d;
      if (((klo - d) & 1) !== 0) klo++;
      if (klo > khi) continue; // no diagonal kept (cannot happen while d <= Dbound); mx unchanged
      const jFirst = klo + d;
      const jLast = khi + d;
      // Unchecked regime: every furthest point of the previous level is
      // still inside both texts, so both edit candidates are always valid.
      if (!checked && !(mx < n && mx + d - 1 < m)) checked = true;
      let levelMx = 0;
      if (!checked) {
        let sD = jFirst >= 2 ? V[prevBase + jFirst - 2] : 0; // stored s of diagonal k-1 (0 = none)
        for (let j = jFirst; j <= jLast; j += 2) {
          const k = j - d;
          const sI = j < 2 * d ? V[prevBase + j] : 0;
          // Deletion's x is sD (stored x+1 of the k-1 point, plus one line);
          // insertion's x is sI - 1 (the k+1 point's x). Deletion wins a tie:
          // this is the reference's rule (it compares oldPos+1 for the
          // deletion against oldPos for the insertion, one less).
          const xd = sD;
          const xi = sI - 1;
          x = xd >= xi ? xd : xi;
          sD = sI;
          let y = x - k;
          while (x < n && y < m && A[x] === B[y]) {
            x++;
            y++;
          }
          V[base + j] = x + 1;
          if (x > levelMx) levelMx = x;
          if (x >= n && y >= m) {
            D = d;
            K = k;
            found = true;
            break;
          }
        }
      } else {
        let sD = jFirst >= 2 ? V[prevBase + jFirst - 2] : 0;
        for (let j = jFirst; j <= jLast; j += 2) {
          const k = j - d;
          const sI = j <= lim ? V[prevBase + j] : 0;
          // Deletion candidate: one old line past the (d-1)-point on k-1.
          let xDel = -2;
          if (sD > 0) {
            const v = sD - 1;
            if (v < n) xDel = v + 1;
          }
          // Insertion candidate: one new line past the (d-1)-point on k+1.
          let xIns = -2;
          if (sI > 0) {
            const v = sI - 1;
            if (v - (k + 1) < m) xIns = v;
          }
          sD = sI;
          if (xDel === -2 && xIns === -2) continue; // slot stays 0 (undefined)
          x = xDel >= xIns ? xDel : xIns;
          let y = x - k;
          while (x < n && y < m && A[x] === B[y]) {
            x++;
            y++;
          }
          V[base + j] = x + 1;
          if (x > levelMx) levelMx = x;
          if (x >= n && y >= m) {
            D = d;
            K = k;
            found = true;
            break;
          }
        }
      }
      mx = levelMx;
    }
  }

  // Backtrack from (D, K) at (n, m), recomputing each edit's start point
  // from trace[d-1] with the same candidate rule as the forward pass.
  // (Never "walk back while the lines are equal": that can overshoot the
  // edit point after an insertion.)
  const rev = [];
  let xx = n;
  let yy = m;
  let k = K;
  for (let d = D; d >= 1; d--) {
    const j = k + d;
    const prevBase = (d - 1) * (d - 1);
    let xDel = -2;
    if (j >= 2) {
      const s = V[prevBase + j - 2];
      if (s > 0) {
        const v = s - 1;
        if (v < n) xDel = v + 1;
      }
    }
    let xIns = -2;
    if (j <= 2 * d - 2) {
      const s = V[prevBase + j];
      if (s > 0) {
        const v = s - 1;
        if (v - (k + 1) < m) xIns = v;
      }
    }
    if (xDel >= xIns) {
      const xe = xDel;
      const ye = xe - k;
      const keep = xx - xe;
      if (keep > 0) rev.push({ kind: '=', count: keep });
      rev.push({ kind: '-', count: 1 });
      xx = xe - 1;
      yy = ye;
      k = k - 1;
    } else {
      const xe = xIns;
      const ye = xe - k;
      const keep = xx - xe;
      if (keep > 0) rev.push({ kind: '=', count: keep });
      rev.push({ kind: '+', count: 1 });
      xx = xe;
      yy = ye - 1;
      k = k + 1;
    }
  }
  if (xx > 0) rev.push({ kind: '=', count: xx });

  // Reverse and merge adjacent runs of one kind.
  const ops = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = ops[ops.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else ops.push({ kind: r.kind, count: r.count });
  }
  return ops;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new, as makefun-diff 1.0.0 returns it. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;

  // Fast path: identical texts are the header alone. Count the lines
  // without tokenizing: one per "\n", plus a last line when the text is
  // non-empty and does not end in "\n".
  if (oldText === newText) {
    let n = 0;
    let idx = -1;
    while ((idx = oldText.indexOf('\n', idx + 1)) !== -1) n++;
    if (oldText.length > 0 && oldText.charCodeAt(oldText.length - 1) !== 10) n++;
    return `${FORMAT} old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }

  const a = tokenize(oldText);
  const b = tokenize(newText);
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const nn = n - prefix - suffix;
  const mm = m - prefix - suffix;

  // The edit script of the middle. An empty middle is all insertions or
  // all deletions; that is also what Myers would return, without the trace.
  let ops;
  if (nn === 0 && mm === 0) ops = [];
  else if (nn === 0) ops = [{ kind: '+', count: mm }];
  else if (mm === 0) ops = [{ kind: '-', count: nn }];
  else {
    const [ia, ib, posA, posB, countA, countB] = intern(a.slice(prefix, n - suffix), b.slice(prefix, m - suffix));
    const Dbound = greedyUpper(ia, ib, nn, mm, posA, posB, countA, countB);
    const bound = Dbound > Math.abs(nn - mm) ? Dbound : Math.abs(nn - mm);
    ops = myersOps(ia, ib, nn, mm, bound);
  }

  // The full runs: prefix keep, middle script, suffix keep.
  const runs = [];
  if (prefix > 0) runs.push({ kind: '=', count: prefix });
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === op.kind) last.count += op.count;
    else runs.push({ kind: op.kind, count: op.count });
  }
  if (suffix > 0) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === '=') last.count += suffix;
    else runs.push({ kind: '=', count: suffix });
  }

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r.kind === '=') {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === '-') {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
