import { XmlTokenizer, decodeValue, type Token } from "./tokenizer";
import { PrettyPrinter, ShapeCollector, type FormatOptions } from "./formatter";
import { DensityHistogram, DocWriter } from "../store/document";
import type { BackingStore } from "../store/backing";
import type { LoadProgress, Query } from "../types";
import { addSeen, compileQuery, showOnlyTags, type RecordValues } from "./match";

import {
  MAX_FIELDS_PER_RECORD,
  MAX_VALUE_CHARS,
  countNewlines,
  pumpStore,
  pumpStream,
} from "../format/read";

export interface FormatResult {
  shape: ShapeCollector;
  /** Record density per nesting depth 1..4; the right one is picked afterwards. */
  depthHistograms: DensityHistogram[];
  bytesRead: number;
}

/**
 * Reads the raw feed, writes formatted XML into `out`, and learns the
 * document's shape in the same pass. Nothing but the current chunk and one
 * unterminated token is ever held in memory.
 */
export async function formatStream(opts: {
  stream: ReadableStream<Uint8Array>;
  totalBytes: number | null;
  out: DocWriter;
  format: FormatOptions;
  onProgress: (p: LoadProgress) => void;
  shouldCancel: () => boolean;
}): Promise<FormatResult> {
  const { stream, totalBytes, out, format, onProgress, shouldCancel } = opts;
  const tokenizer = new XmlTokenizer();
  const shape = new ShapeCollector();
  const printer = new PrettyPrinter((s) => out.write(s), format);
  const depthHistograms = [
    new DensityHistogram(),
    new DensityHistogram(),
    new DensityHistogram(),
    new DensityHistogram(),
  ];
  const depthCounts = [0, 0, 0, 0];

  const emit = (tok: Token) => {
    if (tok.t === "open" && !tok.selfClose) {
      const d = shape.depth;
      if (d >= 1 && d <= 4) {
        depthHistograms[d - 1].add(out.line() + 1);
        depthCounts[d - 1]++;
      }
    }
    shape.feed(tok);
    printer.feed(tok);
  };

  const bytesRead = await pumpStream(stream, {
    onText: (text) => tokenizer.push(text, emit),
    onTick: (read) =>
      onProgress({
        bytesRead: read,
        totalBytes,
        linesWritten: out.line(),
        records: Math.max(depthCounts[0], depthCounts[1]),
        phase: "format",
      }),
    shouldCancel,
  });
  tokenizer.end(emit);
  printer.finish();

  return { shape, depthHistograms, bytesRead };
}

/**
 * Gathers one record's queryable values from its tokens.
 *
 * A container like <category> holds no text of its own, so child text bubbles
 * up into it. That makes "category contains Shirt" match a record whose <sub>
 * is Shirt, and makes the record tag itself a full-text search.
 */
export class XmlRecordValues {
  values: RecordValues = new Map();
  /** Every field the record holds, blank ones included. */
  seen = new Set<string>();
  private names: string[] = [];
  private texts: string[] = [];

  /** Open elements, the record's own included. */
  get depth(): number {
    return this.names.length;
  }

  reset(): void {
    this.values = new Map();
    this.seen = new Set();
    this.names.length = 0;
    this.texts.length = 0;
  }

  /** Takes one token of the record; true when it closed the record. */
  feed(tok: Token): boolean {
    switch (tok.t) {
      case "open":
        if (!tok.selfClose) {
          this.names.push(tok.name);
          this.texts.push("");
        } else if (this.names.length > 0) {
          // `<color/>` is a field with nothing in it, not a missing one.
          addSeen(this.seen, tok.name);
        }
        return false;
      case "text":
      case "cdata": {
        const top = this.texts.length - 1;
        if (top > 0 && this.texts[top].length < MAX_VALUE_CHARS) {
          this.texts[top] += tok.raw;
        }
        return false;
      }
      case "close": {
        const name = this.names.pop();
        const text = this.texts.pop();
        if (name !== undefined) addSeen(this.seen, name);
        // Stored even at depth 0, so the record tag itself is queryable as
        // "anywhere in this record".
        if (name !== undefined && text) {
          const trimmed = decodeValue(text).trim();
          if (trimmed) {
            const list = this.values.get(name);
            if (list) list.push(trimmed);
            else if (this.values.size < MAX_FIELDS_PER_RECORD) this.values.set(name, [trimmed]);
          }
        }
        const parent = this.texts.length - 1;
        if (text && parent >= 0 && this.texts[parent].length < MAX_VALUE_CHARS) {
          this.texts[parent] += ` ${text}`;
        }
        return this.names.length === 0;
      }
      default:
        return false;
    }
  }
}

export interface QueryResult {
  matched: number;
  scanned: number;
  /** Record positions inside the result document. */
  resultHistogram: DensityHistogram;
  /** The same matches projected onto the source document's line space. */
  matchHistogram: DensityHistogram;
}

/**
 * Second pass: streams the already-formatted document, evaluates each record
 * against the query, and writes the survivors into a new document. The header
 * and footer around the records (`<rss><channel>…`) pass straight through, so
 * the result is a valid feed rather than a bag of fragments.
 */
export async function runQuery(opts: {
  source: BackingStore;
  recordName: string;
  query: Query;
  format: FormatOptions;
  out: DocWriter;
  onProgress: (p: LoadProgress) => void;
  shouldCancel: () => boolean;
}): Promise<QueryResult> {
  const { source, recordName, query, format, out, onProgress, shouldCancel } = opts;
  const predicate = compileQuery(query);
  if (!predicate) throw new Error("Empty query: fill in the tag and value fields.");
  const keep = showOnlyTags(query);

  const tokenizer = new XmlTokenizer();
  const captureBuf: string[] = [];
  const outSink = (s: string) => out.write(s);
  const capSink = (s: string) => captureBuf.push(s);
  const printer = new PrettyPrinter(outSink, format);

  const resultHistogram = new DensityHistogram();
  const matchHistogram = new DensityHistogram();

  let capturing = false;
  const record = new XmlRecordValues();
  let recordSourceLine = 0;
  let sourceLine = 0;
  let matched = 0;
  let scanned = 0;
  /**
   * Nesting inside a record field "show only" leaves out. The field is still
   * read for the conditions — it is only kept out of the printed record.
   */
  let hiddenDepth = 0;

  const emit = (tok: Token) => {
    if (!capturing && tok.t === "open" && !tok.selfClose && tok.name === recordName) {
      capturing = true;
      captureBuf.length = 0;
      record.reset();
      recordSourceLine = sourceLine;
      hiddenDepth = 0;
      printer.sink = capSink;
    }

    // A direct child of the record (one name on the stack: the record's own)
    // that is not on the list starts a stretch the printer never sees.
    if (
      keep &&
      capturing &&
      hiddenDepth === 0 &&
      tok.t === "open" &&
      record.depth === 1 &&
      !keep.has(tok.name)
    ) {
      if (!tok.selfClose) hiddenDepth = 1;
    } else if (hiddenDepth > 0) {
      if (tok.t === "open" && !tok.selfClose) hiddenDepth++;
      else if (tok.t === "close") hiddenDepth--;
    } else {
      printer.feed(tok);
    }
    sourceLine += countNewlines(tok.raw);

    if (!capturing) return;

    if (record.feed(tok)) {
      scanned++;
      capturing = false;
      printer.sink = outSink;
      if (predicate(record.values)) {
        matched++;
        resultHistogram.add(out.line() + 1);
        matchHistogram.add(recordSourceLine);
        for (const piece of captureBuf) out.write(piece);
      }
      captureBuf.length = 0;
    }
  };

  const total = source.size;
  await pumpStore(source, {
    onText: (text) => tokenizer.push(text, emit),
    onTick: (read) =>
      onProgress({
        bytesRead: read,
        totalBytes: total,
        linesWritten: out.line(),
        records: matched,
        phase: "query",
      }),
    shouldCancel,
  });
  tokenizer.end(emit);
  printer.finish();

  return { matched, scanned, resultHistogram, matchHistogram };
}

/**
 * Reads every record of a formatted document and hands each one over, values
 * and all, without writing anything. What `inspect` counts from.
 */
export async function scanXmlRecords(opts: {
  source: BackingStore;
  recordName: string;
  onRecord: (values: RecordValues, seen: ReadonlySet<string>) => void;
  onProgress: (p: LoadProgress) => void;
  shouldCancel: () => boolean;
}): Promise<void> {
  const { source, recordName, onRecord, onProgress, shouldCancel } = opts;
  const tokenizer = new XmlTokenizer();
  const record = new XmlRecordValues();
  let capturing = false;
  let scanned = 0;

  const emit = (tok: Token) => {
    if (!capturing && tok.t === "open" && !tok.selfClose && tok.name === recordName) {
      capturing = true;
      record.reset();
    }
    if (!capturing) return;
    if (record.feed(tok)) {
      capturing = false;
      scanned++;
      onRecord(record.values, record.seen);
    }
  };

  const total = source.size;
  await pumpStore(source, {
    onText: (text) => tokenizer.push(text, emit),
    onTick: (read) =>
      onProgress({
        bytesRead: read,
        totalBytes: total,
        linesWritten: 0,
        records: scanned,
        phase: "query",
      }),
    shouldCancel,
  });
  tokenizer.end(emit);
}
