/// <reference lib="webworker" />

/**
 * Every expensive operation lives here: downloading, decoding, formatting,
 * indexing, querying and slicing lines. The main thread only ever receives
 * summaries and the handful of lines currently on screen.
 *
 * Three feed shapes share this one machine. Each has its own tokenizer and
 * printer, but from `DocWriter` outwards — the line index, the density tape,
 * the viewer, the find bar and the download — everything downstream is
 * format-blind, because all three write plain lines into the same store.
 */

import { createBackingStore, purgeTempFiles, type BackingStore } from "../store/backing";
import { DensityHistogram, DocReader, DocWriter, type LineIndex } from "../store/document";
import { formatStream, runQuery, scanXmlRecords } from "../xml/pipeline";
import { formatJsonStream, runJsonQuery, scanJsonRecords } from "../json/pipeline";
import { ROOT_ITEM } from "../json/formatter";
import { formatCsvStream, runCsvQuery, scanCsvRecords, ROW_RECORD } from "../csv/pipeline";
import { FieldInspector } from "../inspect";
import { leafValue, shapeOf, stripIndent } from "../format/block";
import { Cancelled, maybeDecompress, peekStream } from "../format/read";
import { extensionFor, mimeFor, sniffFeed } from "../format/detect";
import {
  buildSearchRegex,
  compileQuery,
  describeQuery,
  foldForSearch,
  showOnlyTags,
  type RecordValues,
} from "../xml/match";
import { authTypeForScheme, packSpec, specFor, unsendableField } from "../auth";
import type {
  AuthChallenge,
  AuthType,
  ColumnInfo,
  DocSummary,
  FeedFormat,
  FieldInfo,
  FindMatch,
  LoadProgress,
  WorkerRequest,
  WorkerResponse,
} from "../types";

interface OpenDoc {
  summary: DocSummary;
  store: BackingStore;
  index: LineIndex;
  reader: DocReader;
  /** Indent the document was written with, so a query pass matches it. */
  indent: string;
}

const docs = new Map<string, OpenDoc>();
/** Lines pulled per search batch; big enough to amortise, small enough to yield. */
const SEARCH_BATCH = 4096;
/** Hits kept for navigation. Beyond this the bar reports the total as "+". */
const MAX_MATCHES = 20000;
/** Lines read per batch while feeling for a block's far edge. */
const BLOCK_BATCH = 2048;
/**
 * Ceilings on one copied block.
 *
 * A click on the root element of a 3 GB feed asks for the whole document; the
 * clipboard is not the way to get it, and the download button already is.
 */
const MAX_BLOCK_LINES = 200_000;
const MAX_BLOCK_CHARS = 8 * 1024 * 1024;
/** Bytes read before the format is decided. One header row is plenty. */
const SNIFF_BYTES = 64 * 1024;
const yieldToLoop = () => new Promise<void>((r) => setTimeout(r, 0));

let cancelled = false;
let docSeq = 0;
/** Set while a download snapshot has the file handle closed. */
let snapshotting: Promise<void> | null = null;
/** Newest find request; an older scan sees the mismatch and bails out. */
let searchSeq = 0;

const ctx = self as unknown as DedicatedWorkerGlobalScope;

function post(msg: WorkerResponse, transfer?: Transferable[]): void {
  ctx.postMessage(msg, transfer ?? []);
}

function baseName(name: string): string {
  const cleaned = name.split(/[\\/]/).pop() ?? "feed";
  return (
    cleaned.replace(/\.(xml|rss|atom|txt|json|jsonl|ndjson|csv|tsv)?(\.gz)?$/i, "") || "feed"
  );
}

function slugify(s: string): string {
  return (
    s
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .toLowerCase() || "query"
  );
}

async function releaseAll(): Promise<void> {
  for (const doc of docs.values()) await doc.store.dispose();
  docs.clear();
}

/**
 * Thrown when the feed asked to be signed in to.
 *
 * Separate from a plain failure so the app can tell the difference without
 * reading the message: one is a dead end, the other is a question the user can
 * answer.
 */
class NeedsCredentials extends Error {
  constructor(
    message: string,
    readonly challenge: AuthChallenge,
  ) {
    super(message);
    this.name = "NeedsCredentials";
  }
}

/**
 * Thrown when a bot-protection wall in front of the feed refused the proxy.
 *
 * Separate for the same reason: the app has something to offer here too — the
 * feed opens in the user's own browser, so it can be saved from there and
 * loaded as a file.
 */
class BlockedByWall extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedByWall";
  }
}

/**
 * Scheme and realm out of a `WWW-Authenticate` line, both optional in practice.
 *
 * Feed APIs very often send no such line at all — a bare 401, or a 403 — and a
 * bearer token or API key never announces itself even in principle. So a null
 * scheme is the ordinary case, not a malformed one: it means the app cannot
 * know, and has to ask.
 */
function parseChallenge(
  header: string | null,
  rejected: boolean,
  attempted: AuthType | null,
): AuthChallenge {
  const scheme = header?.trim().split(/[\s,]/, 1)[0] || null;
  const realm = header?.match(/realm\s*=\s*"([^"]*)"/i)?.[1] ?? null;
  return { scheme, realm, rejected, attempted, suggested: authTypeForScheme(scheme) };
}

/**
 * What went wrong, in the terms the user can act on.
 *
 * A 401 is the whole reason this path exists, so it never surfaces as a bare
 * status line: it says whether the credentials were wrong or simply missing.
 */
const SCHEME_LABEL: Record<AuthType, string> = {
  none: "no sign-in",
  basic: "username and password",
  bearer: "bearer token",
  apikey: "API key",
};

function describeFetchFailure(
  status: number,
  statusText: string,
  attempted: AuthType | null,
  challenge: string | null,
): string {
  if (status === 401 || status === 403) {
    /* A host asking for Digest, NTLM or one of the signing schemes will keep
       refusing whatever this app sends. Naming it beats letting the user retype
       a password that was right all along. */
    const named = challenge?.trim().split(/[\s,]/, 1)[0];
    if (named && !authTypeForScheme(named)) {
      return `This feed asks for ${named} authentication, which QuickFeed cannot perform. It can send a username and password, a bearer token or an API key.`;
    }
    if (attempted) {
      return status === 401
        ? `The feed rejected that ${SCHEME_LABEL[attempted]}.`
        : `The feed accepted the ${SCHEME_LABEL[attempted]} but refuses access to this address (403).`;
    }
    return status === 401
      ? "This feed needs a sign-in."
      : "The feed refused access (403). It may need a sign-in.";
  }
  return `The server returned ${status} ${statusText}.`;
}

/** Opens the feed as a byte stream, whichever way the user pointed at it. */
async function openSource(
  source: Extract<WorkerRequest, { type: "load" }>["source"],
  onProgress: (p: LoadProgress) => void,
): Promise<{ stream: ReadableStream<Uint8Array>; totalBytes: number | null; name: string }> {
  if (source.kind === "file") {
    const { stream, gzipped } = await maybeDecompress(source.file.stream());
    return {
      stream,
      totalBytes: gzipped ? null : source.file.size,
      name: source.file.name,
    };
  }

  onProgress({
    bytesRead: 0,
    totalBytes: null,
    linesWritten: 0,
    records: 0,
    phase: "download",
  });

  const target = source.viaProxy
    ? `/api/proxy?url=${encodeURIComponent(source.url)}`
    : source.url;

  /*
   * The sign-in never travels in our own query string — that is what would put
   * a feed password into browser history, the referrer and every access log on
   * the way. Through the proxy the whole spec rides one request header on a
   * same-origin call (so no preflight, and nothing to log) and the proxy
   * applies it upstream; direct, it is applied here.
   *
   * An API key the host wants as a query parameter is the one thing that has
   * to end up in a URL — it is what the API is asking for — but even that is
   * added by the proxy, so it appears only in the request to the feed host.
   */
  const unsendable = unsendableField(source.auth);
  if (unsendable) {
    throw new Error(
      `That ${unsendable} contains a character an HTTP header cannot carry. Check for a stray character from the paste — keys and tokens are plain ASCII.`,
    );
  }

  const spec = specFor(source.auth);
  const headers: Record<string, string> = {};
  let url = target;
  if (spec) {
    if (source.viaProxy) {
      headers["x-feed-auth"] = packSpec(spec);
    } else {
      if (spec.header) headers[spec.header.name] = spec.header.value;
      if (spec.query) {
        const u = new URL(source.url);
        u.searchParams.set(spec.query.name, spec.query.value);
        url = u.toString();
      }
    }
  }

  const attempted = source.auth && source.auth.type !== "none" ? source.auth.type : null;

  let res: Response;
  try {
    res = await fetch(url, { redirect: "follow", headers });
  } catch (err) {
    throw new Error(
      source.viaProxy
        ? `Could not reach the address: ${(err as Error).message}`
        : attempted
          ? 'The browser could not sign in to this address directly. Sending a sign-in header direct needs the host to allow it in CORS, which feed hosts rarely do — turn on "Fetch through proxy" and try again.'
          : 'The browser could not read this address directly (CORS). Turn on "Fetch through proxy" and try again.',
    );
  }
  if (!res.ok && res.headers.get("x-feed-blocked") === "bot-protection") {
    /* No sign-in gets past this, so the sign-in box is not offered: the user
       would be asked for a password the feed never wanted. */
    throw new BlockedByWall(
      "The site's bot protection blocked the proxy — it lets browsers in, but not servers. The feed itself does not need a sign-in.",
    );
  }
  if (!res.ok) {
    const header = res.headers.get("x-feed-authenticate") ?? res.headers.get("www-authenticate");
    const message = describeFetchFailure(res.status, res.statusText, attempted, header);

    /*
     * A 401 is the plain form of the question. A 403 counts too, but only
     * before anything was tried: hosts that gate a feed on a sign-in without
     * bothering with the 401 are common, while a 403 *after* one is usually the
     * account lacking access, and re-asking would be telling the user to fix
     * the wrong thing.
     */
    const challenge = parseChallenge(header, Boolean(attempted), attempted);
    const answerable = !challenge.scheme || challenge.suggested !== null;
    if (answerable && (res.status === 401 || (res.status === 403 && !attempted))) {
      throw new NeedsCredentials(message, challenge);
    }
    throw new Error(message);
  }
  if (!res.body) throw new Error("The response body is empty.");

  const encoded = res.headers.get("content-encoding");
  const declared = res.headers.get("content-length");
  const { stream, gzipped } = await maybeDecompress(res.body);

  let name = "feed";
  try {
    const path = new URL(source.url).pathname;
    const last = path.split("/").filter(Boolean).pop();
    if (last) name = decodeURIComponent(last);
  } catch {
    /* keep default */
  }

  return {
    stream,
    totalBytes: encoded || gzipped || !declared ? null : Number(declared),
    name,
  };
}

/** What every format's first pass has to report, whatever it parsed. */
interface Formatted {
  rootName: string | null;
  recordName: string | null;
  recordCount: number;
  /** Nesting level of the record, for picking the right density curve. */
  recordDepth: number;
  recordCandidates: FieldInfo[];
  recordChildren: Record<string, FieldInfo[]>;
  fields: FieldInfo[];
  depthHistograms: DensityHistogram[];
  bytesRead: number;
  columns?: ColumnInfo[];
  raggedRows?: number;
}

async function formatByKind(
  format: FeedFormat,
  delimiter: string,
  stream: ReadableStream<Uint8Array>,
  totalBytes: number | null,
  writer: DocWriter,
  req: Extract<WorkerRequest, { type: "load" }>,
  onProgress: (p: LoadProgress) => void,
): Promise<Formatted> {
  const shouldCancel = () => cancelled;

  if (format === "csv") {
    const { shape, histogram, bytesRead } = await formatCsvStream({
      stream,
      totalBytes,
      out: writer,
      delimiter,
      onProgress,
      shouldCancel,
    });
    return {
      rootName: null,
      recordName: ROW_RECORD,
      recordCount: shape.recordCount,
      recordDepth: 1,
      recordCandidates: shape.recordCandidates,
      recordChildren: { [ROW_RECORD]: shape.fields },
      fields: shape.fields,
      depthHistograms: [histogram],
      bytesRead,
      columns: shape.columns,
      raggedRows: shape.raggedRows,
    };
  }

  if (format === "json") {
    const { shape, depthHistograms, bytesRead } = await formatJsonStream({
      stream,
      totalBytes,
      out: writer,
      indent: req.indent,
      onProgress,
      shouldCancel,
    });
    const recordName = shape.recordName() ?? ROOT_ITEM;
    const stat = shape.names.get(recordName);
    const recordCandidates = shape.recordCandidates();
    return {
      rootName: shape.rootName,
      recordName,
      recordCount: stat?.count ?? 0,
      recordDepth: stat?.minDepth ?? 1,
      recordCandidates,
      recordChildren: shape.recordChildren(recordCandidates, recordName),
      fields: shape.fieldNames(),
      depthHistograms,
      bytesRead,
    };
  }

  const { shape, depthHistograms, bytesRead } = await formatStream({
    stream,
    totalBytes,
    out: writer,
    format: { indent: req.indent, collapseText: req.collapseText },
    onProgress,
    shouldCancel,
  });
  const recordName = shape.recordName();
  const stat = recordName ? shape.names.get(recordName) : null;
  const recordCandidates = shape.recordCandidates();
  return {
    rootName: shape.rootName,
    recordName,
    recordCount: stat?.count ?? 0,
    recordDepth: stat?.minDepth ?? 1,
    recordCandidates,
    recordChildren: shape.recordChildren(recordCandidates, recordName),
    fields: shape.fieldNames(),
    depthHistograms,
    bytesRead,
  };
}

async function handleLoad(req: Extract<WorkerRequest, { type: "load" }>): Promise<void> {
  await releaseAll();
  const started = performance.now();
  const onProgress = (p: LoadProgress) => post({ id: req.id, type: "progress", progress: p });

  const opened = await openSource(req.source, onProgress);
  // Decide the format before building any parser, then replay the bytes that
  // the decision was made from so the parser still sees the feed from the top.
  const { stream, head } = await peekStream(opened.stream, SNIFF_BYTES);
  const { format, delimiter } = sniffFeed(head, opened.name);

  const id = `doc${++docSeq}`;
  const store = await createBackingStore(id);
  const writer = new DocWriter(store);

  let result: Formatted;
  try {
    result = await formatByKind(
      format,
      delimiter,
      stream,
      opened.totalBytes,
      writer,
      req,
      onProgress,
    );
  } catch (err) {
    await store.dispose();
    throw err;
  }

  const index = writer.close();
  const byDepth = result.depthHistograms.map((h) => h.finalize(index.lineCount));
  const depth = result.recordDepth;
  const histogram =
    depth >= 1 && depth <= byDepth.length ? byDepth[depth - 1] : (byDepth[0] ?? []);

  const summary: DocSummary = {
    id,
    kind: "source",
    label: opened.name,
    fileName: `${baseName(opened.name)}.formatted.${extensionFor(format, delimiter)}`,
    byteLength: index.byteLength,
    lineCount: index.lineCount,
    rootName: result.rootName,
    recordName: result.recordName,
    recordCount: result.recordCount,
    format,
    delimiter: format === "csv" ? delimiter : undefined,
    columns: result.columns,
    raggedRows: result.raggedRows,
    recordAuto: result.recordName,
    recordCandidates: result.recordCandidates,
    recordChildren: result.recordChildren,
    fields: result.fields,
    histogram,
    depthHistograms: byDepth,
    persistent: store.persistent,
    elapsedMs: Math.round(performance.now() - started),
    sourceBytes: result.bytesRead,
  };

  docs.set(id, {
    summary,
    store,
    index,
    reader: new DocReader(store, index),
    indent: req.indent,
  });
  post({ id: req.id, type: "doc", doc: summary });
}

interface Filtered {
  matched: number;
  scanned: number;
  resultHistogram: DensityHistogram;
  matchHistogram: DensityHistogram;
}

async function handleQuery(req: Extract<WorkerRequest, { type: "query" }>): Promise<void> {
  const src = docs.get(req.docId);
  if (!src) throw new Error("Source document not found.");
  const { format, delimiter } = src.summary;
  // The detected record tag is only a guess; the user can name a different one.
  const recordName = req.recordName?.trim() || src.summary.recordName;
  if (!recordName) {
    throw new Error(
      format === "csv"
        ? "This table has no rows to filter."
        : "No repeating record was found in this document. Pick one in the Record box.",
    );
  }

  // One result at a time; the previous one is dropped before a new one starts.
  for (const [key, doc] of [...docs]) {
    if (doc.summary.kind === "result") {
      await doc.store.dispose();
      docs.delete(key);
    }
  }

  const started = performance.now();
  const id = `doc${++docSeq}`;
  const store = await createBackingStore(id);
  const writer = new DocWriter(store);
  const onProgress = (p: LoadProgress) => post({ id: req.id, type: "progress", progress: p });
  const shouldCancel = () => cancelled;

  let result: Filtered;
  try {
    if (format === "csv") {
      result = await runCsvQuery({
        source: src.store,
        delimiter: delimiter || ",",
        query: req.query,
        out: writer,
        onProgress,
        shouldCancel,
      });
    } else if (format === "json") {
      result = await runJsonQuery({
        source: src.store,
        recordName,
        query: req.query,
        indent: src.indent,
        out: writer,
        onProgress,
        shouldCancel,
      });
    } else {
      result = await runQuery({
        source: src.store,
        recordName,
        query: req.query,
        format: { indent: "    ", collapseText: false },
        out: writer,
        onProgress,
        shouldCancel,
      });
    }
  } catch (err) {
    await store.dispose();
    throw err;
  }

  const index = writer.close();
  const description = describeQuery(req.query);
  // A table result draws only the columns it kept, so its widths go with them.
  const kept = showOnlyTags(req.query);
  const columns =
    kept && src.summary.columns
      ? src.summary.columns.filter((c) => kept.has(c.name))
      : src.summary.columns;
  const summary: DocSummary = {
    id,
    kind: "result",
    label: description,
    fileName: `${baseName(src.summary.label)}.${slugify(description)}.${extensionFor(
      format,
      delimiter,
    )}`,
    byteLength: index.byteLength,
    lineCount: index.lineCount,
    rootName: src.summary.rootName,
    recordName,
    recordCount: result.matched,
    format,
    delimiter,
    columns,
    recordAuto: src.summary.recordAuto,
    recordCandidates: src.summary.recordCandidates,
    recordChildren: src.summary.recordChildren,
    fields: src.summary.fields,
    histogram: result.resultHistogram.finalize(index.lineCount),
    depthHistograms: [],
    persistent: store.persistent,
    elapsedMs: Math.round(performance.now() - started),
    query: req.query,
    matchHistogram: result.matchHistogram.finalize(src.summary.lineCount),
    scannedRecords: result.scanned,
  };

  docs.set(id, {
    summary,
    store,
    index,
    reader: new DocReader(store, index),
    indent: src.indent,
  });
  post({ id: req.id, type: "doc", doc: summary });
}

/**
 * Counts one field across the records in view.
 *
 * Always reads the source document. A result is the same records, but it may
 * have been cut down by "show only" — the field asked about could be one it
 * left out — and a JSON result is rebuilt as a bare array. Re-applying the
 * result's conditions to the source answers the same question without either
 * problem.
 */
async function handleInspect(req: Extract<WorkerRequest, { type: "inspect" }>): Promise<void> {
  const src = docs.get(req.docId);
  if (!src) throw new Error("Source document not found.");
  if (snapshotting) await snapshotting;
  const { format, delimiter } = src.summary;
  const recordName = req.recordName?.trim() || src.summary.recordName;
  if (!recordName) {
    throw new Error("No repeating record was found in this document. Pick one in the Record box.");
  }
  const tag = req.tag.trim();
  if (!tag) throw new Error("Pick a field to inspect.");

  // "Show only" changes what a result prints, never which records it holds.
  const predicate = req.filter
    ? compileQuery({ ...req.filter, showOnly: { enabled: false, tags: [] } })
    : null;

  const started = performance.now();
  const inspector = new FieldInspector(tag, req.caseSensitive, req.probe ?? null);
  const onRecord = (values: RecordValues, seen: ReadonlySet<string>) => {
    if (!predicate || predicate(values)) inspector.add(values, seen);
  };
  const onProgress = (p: LoadProgress) => post({ id: req.id, type: "progress", progress: p });
  const shouldCancel = () => cancelled;

  if (format === "csv") {
    await scanCsvRecords({
      source: src.store,
      delimiter: delimiter || ",",
      onRecord,
      onProgress,
      shouldCancel,
    });
  } else if (format === "json") {
    await scanJsonRecords({ source: src.store, recordName, onRecord, onProgress, shouldCancel });
  } else {
    await scanXmlRecords({ source: src.store, recordName, onRecord, onProgress, shouldCancel });
  }

  post({
    id: req.id,
    type: "inspect",
    stats: inspector.finish({
      filtered: predicate !== null,
      elapsedMs: Math.round(performance.now() - started),
    }),
  });
}

/**
 * Scans the whole document for a find query.
 *
 * The viewer only ever holds ~35 lines, so the browser's own find has nothing
 * to search — this walks every line through the index instead, in batches that
 * yield between them so a newer keystroke can supersede the scan and so the
 * worker stays responsive on a multi-million-line document.
 */
async function handleSearch(req: Extract<WorkerRequest, { type: "search" }>): Promise<void> {
  const token = ++searchSeq;
  const doc = docs.get(req.docId);
  if (!doc) throw new Error("Document not found.");

  const empty = { matches: [] as FindMatch[], total: 0, truncated: false };
  if (!req.query) {
    post({ id: req.id, type: "search", ...empty, superseded: false });
    return;
  }

  const { re, foldHaystack } = buildSearchRegex(req.query, req.options);
  const matches: FindMatch[] = [];
  let total = 0;
  const lineCount = doc.index.lineCount;

  for (let from = 0; from < lineCount; from += SEARCH_BATCH) {
    if (token !== searchSeq) {
      post({ id: req.id, type: "search", ...empty, superseded: true });
      return;
    }
    if (snapshotting) await snapshotting;

    const lines = doc.reader.lines(from, SEARCH_BATCH);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const hay = foldHaystack ? foldForSearch(raw) : raw;
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(hay)) !== null) {
        // A pattern able to match nothing would spin forever otherwise.
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        total++;
        if (matches.length < MAX_MATCHES) {
          matches.push({ line: from + i, col: m.index, len: m[0].length });
        }
      }
    }
    await yieldToLoop();
  }

  post({
    id: req.id,
    type: "search",
    matches,
    total,
    truncated: total > matches.length,
    superseded: false,
  });
}

/**
 * Finds the element or object a line belongs to, and lifts it out whole.
 *
 * The bounds are read off the indentation — see `shapeOf` for why that is
 * exact rather than a guess — which means a click on `<item>` can answer with
 * its far edge without parsing anything. Clicking the closing line works the
 * same way in reverse, so the tag at either end of a long record copies it.
 *
 * Both the scan and the collection run in batches that yield, because the
 * block may be a root element holding the entire document.
 */
async function handleBlock(req: Extract<WorkerRequest, { type: "block" }>): Promise<void> {
  const doc = docs.get(req.docId);
  if (!doc) throw new Error("Document not found.");
  if (snapshotting) await snapshotting;

  const format = doc.summary.format;
  const lineCount = doc.index.lineCount;
  const answer = (from: number, to: number, text: string, truncated: boolean, value = false) =>
    post({ id: req.id, type: "block", from, to, text, truncated, value });

  if (lineCount === 0) {
    answer(0, 0, "", false);
    return;
  }

  const line = Math.max(0, Math.min(req.line, lineCount - 1));
  const anchor = shapeOf(doc.reader.lines(line, 1)[0] ?? "", format);
  let from = line;
  let to = line;
  /** Set when the far edge was still out of reach at the cap. */
  let overrun = false;

  if (anchor.role === "open") {
    let found = -1;
    for (let at = line + 1; at < lineCount && found === -1; at += BLOCK_BATCH) {
      if (at - line > MAX_BLOCK_LINES) {
        overrun = true;
        break;
      }
      const lines = doc.reader.lines(at, BLOCK_BATCH);
      for (let i = 0; i < lines.length; i++) {
        const shape = shapeOf(lines[i], format);
        if (shape.role === "close" && shape.indent === anchor.indent) {
          found = at + i;
          break;
        }
      }
      await yieldToLoop();
    }
    // An unterminated element means a truncated feed, not a runaway block:
    // the open line on its own is all there is to give.
    if (found !== -1) to = found;
  } else if (anchor.role === "close") {
    let found = -1;
    for (let at = line; at > 0 && found === -1; at -= BLOCK_BATCH) {
      if (line - at > MAX_BLOCK_LINES) {
        overrun = true;
        break;
      }
      const start = Math.max(0, at - BLOCK_BATCH);
      const lines = doc.reader.lines(start, at - start);
      for (let i = lines.length - 1; i >= 0; i--) {
        const shape = shapeOf(lines[i], format);
        if (shape.role === "open" && shape.indent === anchor.indent) {
          found = start + i;
          break;
        }
      }
      await yieldToLoop();
    }
    if (found !== -1) from = found;
  }

  if (overrun || to - from + 1 > MAX_BLOCK_LINES) {
    answer(from, to, "", true);
    return;
  }

  const parts: string[] = [];
  let chars = 0;
  for (let at = from; at <= to; at += BLOCK_BATCH) {
    const lines = doc.reader.lines(at, Math.min(BLOCK_BATCH, to - at + 1));
    for (const raw of lines) {
      const text = stripIndent(raw, anchor.indent);
      chars += text.length + 1;
      if (chars > MAX_BLOCK_CHARS) {
        answer(from, to, "", true);
        return;
      }
      parts.push(text);
    }
    await yieldToLoop();
  }

  let text = parts.join("\n");
  // The printer writes a separator at the end of the line it follows, so a
  // block that is not its parent's last child ends in a comma that would make
  // the pasted fragment invalid on its own.
  if (format === "json" && text.endsWith(",")) text = text.slice(0, -1);
  const value = leafValue(text, format);
  if (value !== null) answer(from, to, value, false, true);
  else answer(from, to, text, false);
}

async function handle(req: WorkerRequest): Promise<void> {
  switch (req.type) {
    case "load":
      cancelled = false;
      await handleLoad(req);
      break;
    case "query":
      cancelled = false;
      await handleQuery(req);
      break;
    case "lines": {
      // Taking a download snapshot briefly closes the file handle.
      if (snapshotting) await snapshotting;
      const doc = docs.get(req.docId);
      if (!doc) throw new Error("Document not found.");
      post({
        id: req.id,
        type: "lines",
        from: req.from,
        lines: doc.reader.lines(req.from, req.count),
      });
      return;
    }
    case "block":
      await handleBlock(req);
      return;
    case "search":
      await handleSearch(req);
      return;
    case "inspect":
      cancelled = false;
      await handleInspect(req);
      return;
    case "snapshot": {
      const doc = docs.get(req.docId);
      if (!doc) throw new Error("Document not found.");
      const pending = doc.store.snapshot(
        mimeFor(doc.summary.format, doc.summary.delimiter),
      );
      snapshotting = pending.then(
        () => undefined,
        () => undefined,
      );
      const blob = await pending;
      snapshotting = null;
      post({ id: req.id, type: "snapshot", blob, fileName: doc.summary.fileName });
      return;
    }
    case "release": {
      const doc = docs.get(req.docId);
      if (doc) {
        await doc.store.dispose();
        docs.delete(req.docId);
      }
      break;
    }
    case "cancel":
      cancelled = true;
      break;
  }
  post({ id: req.id, type: "done" });
}

ctx.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  if (req.type === "cancel") {
    cancelled = true;
    post({ id: req.id, type: "done" });
    return;
  }
  handle(req).catch((err: unknown) => {
    const message =
      err instanceof Cancelled
        ? "Operation cancelled."
        : err instanceof Error
          ? err.message
          : String(err);
    post({
      id: req.id,
      type: "error",
      message,
      ...(err instanceof NeedsCredentials ? { authChallenge: err.challenge } : {}),
      ...(err instanceof BlockedByWall ? { blocked: true as const } : {}),
    });
  });
};

void purgeTempFiles();
