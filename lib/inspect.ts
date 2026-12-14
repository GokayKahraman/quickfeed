import type { FieldStats, InspectProbe, ValueCount } from "./types";
import { fold, hasField, valuesFor, type RecordValues } from "./xml/match";

/**
 * Different values counted before the count stops growing.
 *
 * A product id field has one value per record, so on a multi-million-record
 * feed an uncapped map would hold the whole feed again. Past this many the
 * answer is "at least", and is shown that way rather than estimated.
 */
export const MAX_DISTINCT = 100_000;
/**
 * Most common values sent back for the list.
 *
 * The list shows 20, 50 or 100 of them; sending the largest choice once lets
 * the user switch between them without another pass over the feed.
 */
export const TOP_VALUES = 100;

interface Tally {
  /** The value as first seen, for display; the key is the folded form. */
  display: string;
  count: number;
}

/**
 * Counts one field across a stream of records.
 *
 * The field name and the values are matched the way the filter matches them —
 * `valuesFor` for the name, `fold` unless case-sensitive — so a number read
 * here is the number of records the matching filter would return.
 */
export class FieldInspector {
  private records = 0;
  private present = 0;
  private filled = 0;
  private multiple = 0;
  private capped = false;
  private matching = 0;
  private readonly tallies = new Map<string, Tally>();
  private readonly norm: (s: string) => string;
  private readonly needle: string | null;

  constructor(
    private readonly tag: string,
    private readonly caseSensitive: boolean,
    private readonly probe: InspectProbe | null,
  ) {
    this.norm = caseSensitive ? (s) => s : fold;
    const value = probe?.value.trim();
    this.needle = value ? this.norm(value) : null;
  }

  add(values: RecordValues, seen: ReadonlySet<string>): void {
    this.records++;
    const raw = valuesFor(values, this.tag);
    if (raw.length === 0) {
      if (hasField(seen, this.tag)) this.present++;
      return;
    }
    this.present++;
    this.filled++;
    if (raw.length > 1) this.multiple++;

    // A record counts once per value, however often it repeats the value.
    const mine = new Set<string>();
    for (const v of raw) {
      const key = this.norm(v.trim());
      if (mine.has(key)) continue;
      mine.add(key);
      const tally = this.tallies.get(key);
      if (tally) tally.count++;
      else if (this.tallies.size < MAX_DISTINCT) this.tallies.set(key, { display: v.trim(), count: 1 });
      else this.capped = true;
    }

    if (this.needle !== null && this.probe) {
      const needle = this.needle;
      const hit =
        this.probe.op === "exact"
          ? [...mine].some((v) => v === needle)
          : [...mine].some((v) => v.includes(needle));
      if (hit) this.matching++;
    }
  }

  finish(extra: { filtered: boolean; elapsedMs: number }): FieldStats {
    let unique = 0;
    let repeated = 0;
    let repeatedRecords = 0;
    for (const t of this.tallies.values()) {
      if (t.count === 1) unique++;
      else {
        repeated++;
        repeatedRecords += t.count;
      }
    }

    const top: ValueCount[] = [...this.tallies.values()]
      .sort((a, b) => b.count - a.count || a.display.localeCompare(b.display))
      .slice(0, TOP_VALUES)
      .map((t) => ({ value: t.display, count: t.count }));

    return {
      tag: this.tag,
      records: this.records,
      filtered: extra.filtered,
      caseSensitive: this.caseSensitive,
      present: this.present,
      missing: this.records - this.present,
      empty: this.present - this.filled,
      filled: this.filled,
      multiple: this.multiple,
      distinct: this.tallies.size,
      distinctCapped: this.capped,
      unique,
      repeated,
      repeatedRecords,
      top,
      probe:
        this.probe && this.needle !== null
          ? {
              ...this.probe,
              matching: this.matching,
              notMatching: this.filled - this.matching,
            }
          : null,
      elapsedMs: extra.elapsedMs,
    };
  }
}
