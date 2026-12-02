import type { EventIngress, PollingSource } from './model.js';
import { EventRevisionConflict } from './facts.js';

export async function pollSource(source: PollingSource, ingress: EventIngress) {
  let cursor: string | undefined;
  const counts = { scanned: 0, added: 0, duplicates: 0, conflicts: 0 };
  const seen = new Set<string>();
  // shortcut: offset pages can shift during concurrent edits; use a snapshot cursor if this API later exposes one.
  do {
    const page = await source.read(cursor);
    for (const event of page.events) {
      counts.scanned++;
      try {
        const result = await ingress.accept(event);
        if (result.duplicate) counts.duplicates++;
        else counts.added++;
      } catch (error) {
        if (!(error instanceof EventRevisionConflict)) throw error;
        counts.conflicts++;
        console.error(error.message);
      }
    }
    cursor = page.nextCursor;
    if (cursor) {
      if (seen.has(cursor) || seen.size >= 1000) throw new Error('Source pagination did not terminate');
      seen.add(cursor);
    }
  } while (cursor);
  return counts;
}
