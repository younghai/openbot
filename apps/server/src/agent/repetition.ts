/**
 * Has the text stopped saying anything new?
 *
 * A model that has lost its way repeats a block of its own output. Asked for a chart,
 * qwen2.5:14b put one in the answer as an inline image, `![…](data:image/svg+xml;base64,…)`, and
 * went on emitting the same sixty-four characters for 4,389 frames — three minutes, until the call
 * was given up (measured 2026-11-28). An inline image is not shown here in any case.
 *
 * True when the end of the text is one block repeated back to back at least three times, for at
 * least `span` characters. The block has to carry some variety: a row of dashes or a table's
 * separator row repeats too, with two characters, and is not a model losing its way.
 *
 * No imports: unit-tested on its own.
 */
export function repeating(text: string, span = 400, shortest = 12, longest = 132): boolean {
  const tail = text.slice(-span * 2);
  if (tail.length < span) return false;
  for (let period = shortest; period <= longest; period += 4) {
    const block = tail.slice(-period);
    if (new Set(block).size < 5) continue;
    let run = 1;
    // the block before it, and the one before that: the same, back to back
    while ((run + 1) * period <= tail.length && tail.slice(-(run + 1) * period, -run * period) === block) run++;
    if (run >= 3 && run * period >= span) return true;
  }
  return false;
}
