"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Intake from "../components/Intake";
import FindBar from "../components/FindBar";
import QueryBar, { newCondition } from "../components/QueryBar";
import InspectField from "../components/InspectField";
import RecordMenu from "../components/RecordMenu";
import Tape from "../components/Tape";
import DocViewer, { type ViewerApi } from "../components/DocViewer";
import SignInPrompt from "../components/SignInPrompt";
import {
  FeedAuthError,
  FeedBlockedError,
  FeedEngine,
  fieldWord,
  formatBytes,
  formatCount,
  formatMs,
  recordLabel,
  triggerDownload,
} from "../lib/engine";
import { formatLabel } from "../lib/format/detect";
import { isUsable } from "../lib/xml/match";
import type {
  AuthChallenge,
  DocSummary,
  FindMatch,
  FindOptions,
  FeedAuth,
  LoadProgress,
  Query,
} from "../lib/types";

type Phase = "intake" | "ready" | "viewing";

type LoadSource = Parameters<FeedEngine["load"]>[0];

/** A feed that asked to be signed in to, held with the attempt that provoked it. */
type PendingAuth = {
  source: Extract<LoadSource, { kind: "url" }>;
  challenge: AuthChallenge;
  /** Kept so dismissing the prompt still leaves the failure on screen. */
  message: string;
};

export default function Page() {
  const engineRef = useRef<FeedEngine | null>(null);
  const viewerApi = useRef<ViewerApi | null>(null);

  const [phase, setPhase] = useState<Phase>("intake");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<LoadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The address a bot-protection wall kept the proxy from, while that is the error shown. */
  const [blockedUrl, setBlockedUrl] = useState<string | null>(null);
  const [pendingAuth, setPendingAuth] = useState<PendingAuth | null>(null);

  const [source, setSource] = useState<DocSummary | null>(null);
  const [result, setResult] = useState<DocSummary | null>(null);
  const [activeKind, setActiveKind] = useState<"source" | "result">("source");

  const [indent, setIndent] = useState("    ");
  const [collapseText, setCollapseText] = useState(false);
  const [query, setQuery] = useState<Query>(() => ({
    conditions: [newCondition()],
    combinator: "AND",
    caseSensitive: false,
    showOnly: { enabled: false, tags: [] },
  }));
  const [viewport, setViewport] = useState({ first: 0, visible: 0 });
  /* Rows the reader has marked in the table view, by line index. Held here
     rather than in the viewer so the status bar can report and clear them. */
  const [selectedRows, setSelectedRows] = useState<Set<number>>(() => new Set());
  /** Set when the user rejects the auto-detected record tag. */
  const [recordOverride, setRecordOverride] = useState<string | null>(null);

  /**
   * "parked" while the records of a value picked in the inspector are shown:
   * the dialog keeps its counts so the user can go back to them.
   */
  const [inspect, setInspect] = useState<"closed" | "open" | "parked">("closed");
  /** Field the parked inspector was looking at, for the way back. */
  const [parkedTag, setParkedTag] = useState<string | null>(null);
  /**
   * The records one inspector counts over, fixed when it is opened from the
   * top bar: every record, or the result in view at that moment.
   *
   * "Back to overview" returns to the same inspector, so a value or field
   * picked there replaces the previous pick. Opening it again from the top
   * bar starts a new one inside whatever is on screen, so picks stack.
   */
  const [inspectScope, setInspectScope] = useState<{
    key: number;
    filter: Query | null;
    label: string | null;
    recordName: string | null;
  }>({ key: 0, filter: null, label: null, recordName: null });
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findOptions, setFindOptions] = useState<FindOptions>({
    caseSensitive: false,
    wholeWord: false,
    regex: false,
  });
  const [hits, setHits] = useState<FindMatch[]>([]);
  const [hitTotal, setHitTotal] = useState(0);
  const [hitTruncated, setHitTruncated] = useState(false);
  const [currentHit, setCurrentHit] = useState(0);
  const [searching, setSearching] = useState(false);
  const [findError, setFindError] = useState<string | null>(null);

  useEffect(() => {
    const engine = new FeedEngine();
    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  const active = activeKind === "result" && result ? result : source;

  const onViewport = useCallback((first: number, visible: number) => {
    setViewport((prev) =>
      prev.first === first && prev.visible === visible ? prev : { first, visible },
    );
  }, []);

  const runLoad = useCallback(
    async (source_: LoadSource) => {
      const engine = engineRef.current;
      if (!engine) return;
      setBusy(true);
      setError(null);
      setBlockedUrl(null);
      setProgress(null);
      setResult(null);
      setActiveKind("source");
      setRecordOverride(null);
      setInspect("closed");
      // Fields picked for the last feed mean nothing in the next one.
      setQuery((q) => ({ ...q, showOnly: { ...q.showOnly, tags: [] } }));
      try {
        const doc = await engine.load(source_, { indent, collapseText }, setProgress);
        setSource(doc);
        setPendingAuth(null);
        setPhase("ready");
      } catch (err) {
        /* A feed asking to be signed in to is a question, not a dead end: it
           opens the prompt, holding on to the attempt so answering it replays
           the same fetch rather than making the user rebuild it. */
        if (err instanceof FeedAuthError && source_.kind === "url") {
          setPendingAuth({ source: source_, challenge: err.challenge, message: err.message });
          setError(null);
        } else {
          setPendingAuth(null);
          setError((err as Error).message);
          if (err instanceof FeedBlockedError && source_.kind === "url") {
            setBlockedUrl(source_.url);
          }
        }
        setPhase("intake");
      } finally {
        setBusy(false);
        setProgress(null);
      }
    },
    [indent, collapseText],
  );

  /** Answers the challenge by running the attempt again, the sign-in attached. */
  const signIn = useCallback(
    (auth: FeedAuth) => {
      if (!pendingAuth) return;
      void runLoad({ ...pendingAuth.source, auth });
    },
    [pendingAuth, runLoad],
  );

  /* The record tag drives the query, the rail count and the tape, so it is
     resolved once here rather than in each of them. */
  const effectiveRecord = recordOverride ?? source?.recordName ?? null;
  const recordInfo = source?.fields.find((f) => f.name === effectiveRecord) ?? null;

  const changeRecord = useCallback(
    (name: string) => {
      setRecordOverride(name);
      // Counts made over the old record describe other records.
      setInspect("closed");
      // Picked fields belonged to the old record; the switch stays as it was.
      setQuery((q) => ({ ...q, showOnly: { ...q.showOnly, tags: [] } }));
      // The old result was filtered on a different tag; it no longer applies.
      const engine = engineRef.current;
      if (engine && result) void engine.release(result.id);
      setResult(null);
      setActiveKind("source");
    },
    [result],
  );

  const runQuery = useCallback(
    async (q: Query) => {
      const engine = engineRef.current;
      if (!engine || !source) return;
      setBusy(true);
      setError(null);
      try {
        const doc = await engine.query(source.id, q, effectiveRecord, setProgress);
        setResult(doc);
        setActiveKind("result");
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setBusy(false);
        setProgress(null);
      }
    },
    [source, effectiveRecord],
  );

  const applyQuery = useCallback(() => runQuery(query), [runQuery, query]);

  /**
   * Turns a value picked in the inspector into a filter and runs it, so the
   * records behind the count are one click away.
   *
   * When the counts were made inside a filter, the value narrows that filter
   * rather than replacing it. It is the filter the counts came from, not the
   * result now on screen: after one value has been opened, the screen shows
   * that value's records, and the next value must not land inside them. Values were counted as written, so
   * the condition matches case too, unless that would change how the kept
   * conditions match. "Either A or B, and C" cannot be written here, so an OR
   * filter of several conditions gives way to the value alone.
   */
  const showValue = useCallback(
    (tag: string, value: string, within: Query | null) => {
      const base = within ?? undefined;
      const kept = base ? base.conditions.filter(isUsable) : [];
      const narrows = kept.length > 0 && (base!.combinator === "AND" || kept.length === 1);
      const next: Query = {
        ...query,
        conditions: [...(narrows ? kept : []), { ...newCondition(), tag, op: "exact", value }],
        combinator: "AND",
        caseSensitive: narrows ? base!.caseSensitive : true,
      };
      setInspect("parked");
      setParkedTag(tag);
      setQuery(next);
      void runQuery(next);
    },
    [query, runQuery],
  );

  const clearQuery = useCallback(() => {
    const engine = engineRef.current;
    if (engine && result) void engine.release(result.id);
    setResult(null);
    setActiveKind("source");
  }, [result]);

  const download = useCallback(async (doc: DocSummary | null) => {
    const engine = engineRef.current;
    if (!engine || !doc) return;
    try {
      const { blob, fileName } = await engine.snapshot(doc.id);
      triggerDownload(blob, fileName);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  const reset = useCallback(() => {
    setInspect("closed");
    setSource(null);
    setResult(null);
    setPhase("intake");
    setError(null);
    setRecordOverride(null);
    setQuery({
      conditions: [newCondition()],
      combinator: "AND",
      caseSensitive: false,
      showOnly: { enabled: false, tags: [] },
    });
  }, []);

  const queryProgress = busy && progress?.phase === "query" ? progress : null;

  const tapeMatches = useMemo(() => {
    if (!result) return undefined;
    return activeKind === "source" ? result.matchHistogram : undefined;
  }, [result, activeKind]);

  /* Density is captured per nesting level during the format pass, so switching
     the record tag re-points the tape instead of leaving it showing the wrong
     element. Levels deeper than 4 were not captured; the tape keeps its
     original curve there. */
  const tapeHistogram = useMemo(() => {
    if (!source) return [];
    if (activeKind === "result" && result) return result.histogram;
    const depth = recordInfo?.depth ?? -1;
    if (depth >= 1 && depth <= 4 && source.depthHistograms[depth - 1]) {
      return source.depthHistograms[depth - 1];
    }
    return source.histogram;
  }, [source, result, activeKind, recordInfo]);

  /* ------------------------------------------------------------------ find */

  const activeDocId = active?.id ?? null;

  /* Debounced so a long word does not queue one full-document scan per
     keystroke; the worker drops any scan a newer one supersedes. */
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || !activeDocId || !findOpen) return;
    if (!findQuery) {
      setHits([]);
      setHitTotal(0);
      setHitTruncated(false);
      setFindError(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    let live = true;
    const timer = setTimeout(() => {
      engine
        .search(activeDocId, findQuery, findOptions)
        .then((res) => {
          if (!live || res.superseded) return;
          setHits(res.matches);
          setHitTotal(res.total);
          setHitTruncated(res.truncated);
          setCurrentHit(0);
          setFindError(null);
          setSearching(false);
          if (res.matches.length > 0) {
            viewerApi.current?.scrollToLine(res.matches[0].line, { center: true });
          }
        })
        .catch((err: Error) => {
          if (!live) return;
          setHits([]);
          setHitTotal(0);
          setFindError(err.message);
          setSearching(false);
        });
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [activeDocId, findOpen, findQuery, findOptions]);

  // Switching documents invalidates hit positions — and line numbers, so the
  // marked rows go with them.
  useEffect(() => {
    setHits([]);
    setHitTotal(0);
    setCurrentHit(0);
    setSelectedRows(new Set());
  }, [activeDocId]);

  const clearSelection = useCallback(() => setSelectedRows(new Set()), []);

  const stepHit = useCallback(
    (delta: number) => {
      if (hits.length === 0) return;
      const next = (currentHit + delta + hits.length) % hits.length;
      setCurrentHit(next);
      viewerApi.current?.scrollToLine(hits[next].line, { center: true });
    },
    [hits, currentHit],
  );

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setHits([]);
    setHitTotal(0);
    setFindError(null);
  }, []);

  /* Ctrl/Cmd+F is taken over on purpose: the browser's own find can only see
     the ~35 rows the viewer keeps in the DOM. */
  useEffect(() => {
    if (phase !== "viewing") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFindOpen(true);
      } else if (e.key === "Escape" && findOpen) {
        closeFind();
      } else if (e.key === "Escape" && selectedRows.size > 0) {
        clearSelection();
      } else if (e.key === "F3") {
        e.preventDefault();
        stepHit(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, findOpen, closeFind, stepHit, selectedRows, clearSelection]);

  /* ---------------------------------------------------------------- intake */

  if (phase === "intake" || !source) {
    return (
      <div className="shell">
        <header className="rail">
          <span className="wordmark">
            QUICK<em>FEED</em>
          </span>
          <span className="rail-note">runs in your browser · nothing is uploaded</span>
        </header>
        {/* While the prompt is up, the form behind it is not just visually
            covered: `inert` takes it out of the tab order and out of what a
            screen reader walks, so the sign-in is the only thing there. */}
        <div className="layer" inert={pendingAuth ? true : undefined}>
          <Intake
            busy={busy}
            progress={progress}
            error={error}
            blockedUrl={error ? blockedUrl : null}
            indent={indent}
            collapseText={collapseText}
            onIndentChange={setIndent}
            onCollapseChange={setCollapseText}
            onFile={(file) => runLoad({ kind: "file", file })}
            onUrl={(url, viaProxy, auth) => runLoad({ kind: "url", url, viaProxy, auth })}
            onCancel={() => engineRef.current?.cancel()}
          />
        </div>
        {pendingAuth && (
          <SignInPrompt
            url={pendingAuth.source.url}
            challenge={pendingAuth.challenge}
            busy={busy}
            onSubmit={signIn}
            onCancel={() => {
              setError(pendingAuth.message);
              setPendingAuth(null);
            }}
          />
        )}
      </div>
    );
  }

  /* ----------------------------------------------------------------- ready */

  if (phase === "ready") {
    const grew =
      source.sourceBytes && source.sourceBytes > 0
        ? (source.byteLength / source.sourceBytes - 1) * 100
        : null;
    return (
      <div className="shell">
        <header className="rail">
          <span className="wordmark">
            QUICK<em>FEED</em>
          </span>
          <span className="rail-note">formatting complete</span>
        </header>

        <div className="ready-wrap">
          <div className="card ready">
            <p className="eyebrow">Ready</p>
            <h2 className="ready-name">{source.label}</h2>

            <dl className="ready-grid">
              <div>
                <dt>source</dt>
                <dd>{formatBytes(source.sourceBytes ?? 0)}</dd>
              </div>
              <div>
                <dt>formatted</dt>
                <dd>
                  {formatBytes(source.byteLength)}
                  {grew !== null && <em> {grew >= 0 ? "+" : ""}{grew.toFixed(0)}%</em>}
                </dd>
              </div>
              <div>
                <dt>lines</dt>
                <dd>{formatCount(source.lineCount)}</dd>
              </div>
              <div>
                <dt>records</dt>
                <dd className="accent">
                  {formatCount(source.recordCount)}
                  {source.recordName && (
                    <em>
                      {" "}
                      {recordLabel(source.format, source.recordName)}
                      {source.format !== "csv" && " · change it in the top bar"}
                    </em>
                  )}
                </dd>
              </div>
              <div>
                <dt>{source.format === "xml" ? "root tag" : "format"}</dt>
                <dd>
                  {source.format === "xml"
                    ? source.rootName
                      ? `<${source.rootName}>`
                      : "—"
                    : formatLabel(source.format, source.delimiter)}
                  {source.format === "csv" && source.columns && (
                    <em> {source.columns.length} columns</em>
                  )}
                </dd>
              </div>
              <div>
                <dt>time</dt>
                <dd>{formatMs(source.elapsedMs)}</dd>
              </div>
            </dl>

            <div className="ready-actions">
              <button type="button" className="btn primary lg" onClick={() => setPhase("viewing")}>
                View in browser
              </button>
              <button type="button" className="btn lg" onClick={() => download(source)}>
                ↓ Download formatted file
              </button>
            </div>

            <p className="ready-foot">
              {source.persistent
                ? "The file is kept in the browser’s own disk storage and is deleted when you close the tab."
                : "This browser has no disk storage available, so the document is held in memory — very large files may strain the tab."}
            </p>
            <button type="button" className="btn ghost" onClick={reset}>
              Choose another file
            </button>
            {error && <p className="alert">{error}</p>}
          </div>
        </div>
      </div>
    );
  }

  /* --------------------------------------------------------------- viewing */

  const doc = active!;

  return (
    <div className="shell">
      <header className="rail">
        <span className="wordmark">
          QUICK<em>FEED</em>
        </span>

        {result && (
          <div className="seg">
            <button
              type="button"
              aria-pressed={activeKind === "source"}
              onClick={() => setActiveKind("source")}
            >
              Source
            </button>
            <button
              type="button"
              aria-pressed={activeKind === "result"}
              onClick={() => setActiveKind("result")}
            >
              Result · {formatCount(result.recordCount)}
            </button>
          </div>
        )}

        <div className="facts">
          <span className="fact">
            <span className="fact-k">document</span>
            <span className="fact-v" title={doc.label}>
              {doc.label}
            </span>
          </span>
          <span className="fact">
            <span className="fact-k">size</span>
            <span className="fact-v">{formatBytes(doc.byteLength)}</span>
          </span>
          <span className="fact">
            <span className="fact-k">lines</span>
            <span className="fact-v">{formatCount(doc.lineCount)}</span>
          </span>
        </div>

        <RecordMenu
          format={source.format}
          recordName={effectiveRecord}
          recordAuto={source.recordAuto}
          candidates={source.recordCandidates}
          count={activeKind === "result" ? doc.recordCount : (recordInfo?.count ?? doc.recordCount)}
          onChange={changeRecord}
        />

        <span className="rail-spacer" />
        <button
          type="button"
          className="btn ghost"
          onClick={() => {
            const inResult = activeKind === "result" && !!result?.query;
            setInspectScope((prev) => ({
              key: prev.key + 1,
              filter: inResult ? result!.query! : null,
              label: inResult ? result!.label : null,
              recordName: inResult ? result!.recordName : effectiveRecord,
            }));
            setInspect("open");
          }}
          disabled={busy || !effectiveRecord}
          title={`Count how one ${fieldWord(source.format)} is filled across the records`}
        >
          Inspect field
        </button>
        <button type="button" className="btn" onClick={() => download(doc)}>
          ↓ {activeKind === "result" ? "Download result" : "Download this file"}
        </button>
        <button type="button" className="btn ghost" onClick={reset}>
          New file
        </button>
      </header>

      <QueryBar
        query={query}
        onChange={setQuery}
        onApply={applyQuery}
        onClear={clearQuery}
        fields={source.fields}
        result={result}
        busy={busy}
        recordName={effectiveRecord}
        recordFields={(effectiveRecord && source.recordChildren[effectiveRecord]) || []}
        format={source.format}
        inspectTag={inspect === "parked" ? parkedTag : null}
        onBackToInspect={() => setInspect("open")}
      />

      {queryProgress && (
        <div className="bar indeterminate" style={{ flex: "0 0 3px" }}>
          <i />
        </div>
      )}

      <Tape
        histogram={tapeHistogram}
        matchHistogram={tapeMatches}
        lineCount={doc.lineCount}
        firstLine={viewport.first}
        visibleLines={viewport.visible}
        recordName={effectiveRecord}
        format={source.format}
        onSeek={(line) => viewerApi.current?.scrollToLine(line)}
      />

      <div className="viewer-shell">
        {findOpen && (
          <FindBar
            query={findQuery}
            onQueryChange={setFindQuery}
            options={findOptions}
            onOptionsChange={setFindOptions}
            total={hitTotal}
            truncated={hitTruncated}
            current={currentHit}
            searching={searching}
            error={findError}
            onStep={stepHit}
            onClose={closeFind}
          />
        )}
        <DocViewer
          engine={engineRef.current!}
          docId={doc.id}
          lineCount={doc.lineCount}
          apiRef={viewerApi}
          onViewport={onViewport}
          hits={hits}
          currentHit={currentHit}
          format={doc.format}
          delimiter={doc.delimiter}
          columns={doc.columns}
          selected={selectedRows}
          onSelectedChange={setSelectedRows}
          emptyMessage={{
            title: "No matching records",
            detail: `Loosen the condition, or check the ${
              doc.format === "csv" ? "column" : doc.format === "json" ? "key" : "tag"
            } name.`,
          }}
        />
      </div>

      {inspect !== "closed" && (
        <InspectField
          key={inspectScope.key}
          engine={engineRef.current!}
          docId={source.id}
          recordName={inspectScope.recordName}
          fields={
            (effectiveRecord && source.recordChildren[effectiveRecord]?.length
              ? source.recordChildren[effectiveRecord]
              : source.fields) ?? []
          }
          filter={inspectScope.filter}
          filterLabel={inspectScope.label}
          noun={fieldWord(source.format)}
          onClose={() => setInspect("closed")}
          hidden={inspect === "parked"}
          onShowValue={showValue}
        />
      )}

      <footer className="status">
        <span>
          lines {formatCount(viewport.first + 1)}–
          {formatCount(Math.min(doc.lineCount, viewport.first + viewport.visible))}
        </span>
        <span>{formatCount(doc.recordCount)} records</span>
        {result && activeKind === "source" && (
          <span className="live">◆ {formatCount(result.recordCount)} matches marked</span>
        )}
        {selectedRows.size > 0 && (
          <span className="sel">
            ▣ {formatCount(selectedRows.size)} row{selectedRows.size === 1 ? "" : "s"} selected
            <button type="button" onClick={clearSelection}>
              clear
            </button>
          </span>
        )}
        {findOpen && hitTotal > 0 && (
          <span className="live">
            ⌕ {formatCount(hitTotal)}{hitTruncated ? "+" : ""} hits
          </span>
        )}
        <span className="spacer" />
        {error && <span className="warnish">{error}</span>}
        <span className={doc.persistent ? "" : "warnish"}>
          {doc.persistent ? "browser disk" : "memory mode"}
        </span>
        <span className="narrow-hide">{formatMs(doc.elapsedMs)}</span>
      </footer>
    </div>
  );
}
