"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FeedEngine } from "../lib/engine";
import { formatCount, formatMs } from "../lib/engine";
import type { FieldInfo, FieldStats, InspectProbe, Query } from "../lib/types";

interface Props {
  engine: FeedEngine;
  /** The source document; a filter narrows it rather than the result being read. */
  docId: string;
  recordName: string | null;
  /** The record's fields, offered in the picker. */
  fields: FieldInfo[];
  /** Conditions of the result in view, or null to count every record. */
  filter: Query | null;
  /** What the filter is, in words, for the scope line. */
  filterLabel: string | null;
  /** "tag", "key" or "column". */
  noun: string;
  onClose: () => void;
  /**
   * True while the records of a clicked value are on screen. The dialog stays
   * mounted, out of sight, so coming back finds it as it was left.
   */
  hidden?: boolean;
  /**
   * Filters to the records whose field is exactly this value, within the
   * filter the counts were made over (null: every record).
   */
  onShowValue: (tag: string, value: string, within: Query | null) => void;
}

/** How many of the most common values the list can show. */
const TOP_CHOICES = [20, 50, 100] as const;

function pct(part: number, whole: number): string {
  if (whole === 0) return "0%";
  const p = (part / whole) * 100;
  if (p > 0 && p < 0.1) return "<0.1%";
  return `${p >= 10 || p === 0 ? Math.round(p) : p.toFixed(1)}%`;
}

/**
 * One field, counted across every record in view.
 *
 * Opened from the top bar. The user picks a field and asks; the answer says
 * how many records hold it, how many leave it blank, how many different values
 * it takes and which repeat. A value can then be checked directly — "how many
 * say xyz?" — which is the question that usually comes next.
 */
export default function InspectField({
  engine,
  docId,
  recordName,
  fields,
  filter,
  filterLabel,
  noun,
  onClose,
  onShowValue,
  hidden = false,
}: Props) {
  const [tag, setTag] = useState("");
  const [stats, setStats] = useState<FieldStats | null>(null);
  const [topLimit, setTopLimit] = useState<number>(TOP_CHOICES[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** What the numbers on screen were counted over; the view may have moved since. */
  const [statsScope, setStatsScope] = useState("");
  /**
   * The filter those numbers were counted inside. A value clicked later opens
   * within it, not within whatever result is on screen by then — which, after
   * one value has been opened, is that value's own records.
   */
  const [statsFilter, setStatsFilter] = useState<Query | null>(null);
  const [probeOp, setProbeOp] = useState<InspectProbe["op"]>("contains");
  const [probeValue, setProbeValue] = useState("");
  /** Newest request; an answer to an older one is dropped. */
  const seq = useRef(0);
  const busyRef = useRef(false);

  const scope = filter
    ? `records the filter kept${filterLabel ? ` (${filterLabel})` : ""}`
    : `every ${recordName ? `<${recordName}>` : "record"}`;

  const run = useCallback(
    async (probe?: InspectProbe) => {
      if (!tag) return;
      const mine = ++seq.current;
      busyRef.current = true;
      setBusy(true);
      setError(null);
      try {
        const next = await engine.inspect(docId, {
          tag,
          recordName,
          filter,
          // Values are counted as written: "Dior" and "DIOR" are two values.
          caseSensitive: true,
          probe: probe && probe.value.trim() ? probe : undefined,
        });
        if (mine === seq.current) {
          setStats(next);
          setStatsScope(scope);
          setStatsFilter(filter);
        }
      } catch (err) {
        if (mine === seq.current) setError((err as Error).message);
      } finally {
        if (mine === seq.current) {
          busyRef.current = false;
          setBusy(false);
        }
      }
    },
    // `scope` is derived from `filter`, `filterLabel` and `recordName`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engine, docId, tag, recordName, filter, filterLabel],
  );

  const close = useCallback(() => {
    // A scan left running would hold the worker for nothing.
    if (busyRef.current) {
      seq.current++;
      engine.cancel();
    }
    onClose();
  }, [engine, onClose]);

  useEffect(() => {
    if (hidden) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, hidden]);

  // Numbers for another field would be read as this one's.
  useEffect(() => {
    setStats(null);
    setError(null);
  }, [tag]);

  const probe = (op: InspectProbe["op"], value: string) => {
    setProbeOp(op);
    setProbeValue(value);
    void run({ op, value });
  };

  const s = stats;
  const topMax = s?.top[0]?.count ?? 0;

  return (
    <div
      className="signin-scrim"
      role="presentation"
      onMouseDown={close}
      style={hidden ? { display: "none" } : undefined}
    >
      <div
        className="signin inspect"
        role="dialog"
        aria-modal="true"
        aria-labelledby="inspect-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="inspect-head">
          <div>
            <p className="eyebrow">Inspect field</p>
            <h2 id="inspect-title" className="signin-title">
              What does one {noun} hold across the records?
            </h2>
            <p className="inspect-scope">
              Counting {s ? statsScope : scope}.
              {s && statsScope !== scope && (
                <em> Press Inspect to count {scope} instead.</em>
              )}
            </p>
          </div>
          <button type="button" className="inspect-close" onClick={close} aria-label="Close">
            ×
          </button>
        </div>

        <div className="inspect-pick">
          <select
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            aria-label={`${noun} to inspect`}
            autoFocus
          >
            <option value="" disabled>
              choose a {noun}…
            </option>
            {fields.map((f) => (
              <option key={f.name} value={f.name}>
                {f.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn primary"
            disabled={!tag || busy}
            onClick={() => void run()}
          >
            {busy ? "Counting…" : "Inspect"}
          </button>
        </div>

        {busy && (
          <div className="bar indeterminate" style={{ flex: "0 0 3px" }}>
            <i />
          </div>
        )}
        {error && <p className="inspect-error">{error}</p>}

        {s && (
          <>
            <dl className="inspect-grid">
              <div>
                <dt>has the {noun}</dt>
                <dd>
                  {formatCount(s.present)} <em>{pct(s.present, s.records)}</em>
                </dd>
              </div>
              <div>
                <dt>missing</dt>
                <dd className={s.missing ? "warnish" : ""}>
                  {formatCount(s.missing)} <em>{pct(s.missing, s.records)}</em>
                </dd>
              </div>
              <div>
                <dt>filled</dt>
                <dd>
                  {formatCount(s.filled)} <em>{pct(s.filled, s.records)}</em>
                </dd>
              </div>
              <div>
                <dt>empty</dt>
                <dd className={s.empty ? "warnish" : ""}>
                  {formatCount(s.empty)} <em>{pct(s.empty, s.records)}</em>
                </dd>
              </div>
              <div>
                <dt>different values</dt>
                <dd className="accent">
                  {formatCount(s.distinct)}
                  {s.distinctCapped ? "+" : ""}
                </dd>
              </div>
              <div>
                <dt>in only one record</dt>
                <dd>{s.distinctCapped ? "—" : formatCount(s.unique)}</dd>
              </div>
              <div className="wide">
                <dt>shared by several records</dt>
                <dd>
                  {s.distinctCapped ? (
                    "—"
                  ) : s.repeated === 0 ? (
                    <>
                      0 <em>none repeat</em>
                    </>
                  ) : (
                    <>
                      {formatCount(s.repeated)}{" "}
                      <em>
                        value{s.repeated === 1 ? "" : "s"}, across{" "}
                        {formatCount(s.repeatedRecords)}{" "}
                        {s.multiple ? "record–value pairs" : "records"}
                      </em>
                    </>
                  )}
                </dd>
              </div>
              {s.multiple > 0 && (
                <div className="wide">
                  <dt>more than once in a record</dt>
                  <dd>
                    {formatCount(s.multiple)} <em>record{s.multiple === 1 ? "" : "s"}</em>
                  </dd>
                </div>
              )}
            </dl>
            <p className="inspect-note">
              {formatCount(s.records)} records · {formatMs(s.elapsedMs)}
              {s.distinctCapped &&
                ` · stopped counting different values at ${formatCount(s.distinct)}`}
            </p>

            <form
              className="inspect-probe"
              onSubmit={(e) => {
                e.preventDefault();
                probe(probeOp, probeValue);
              }}
            >
              <span className="opt-label">How many</span>
              <select
                value={probeOp}
                onChange={(e) => setProbeOp(e.target.value as InspectProbe["op"])}
                aria-label="Comparison"
              >
                <option value="contains">contain</option>
                <option value="exact">are exactly</option>
              </select>
              <input
                type="text"
                placeholder="value"
                value={probeValue}
                spellCheck={false}
                onChange={(e) => setProbeValue(e.target.value)}
                aria-label="Value to count"
              />
              <button type="submit" className="btn" disabled={busy || !probeValue.trim()}>
                Count
              </button>
            </form>

            {s.probe && (
              <div className="inspect-answer">
                <div className="inspect-split" aria-hidden="true">
                  <i style={{ flexGrow: s.probe.matching }} className="yes" />
                  <i style={{ flexGrow: s.probe.notMatching }} className="no" />
                </div>
                <p>
                  <b>{formatCount(s.probe.matching)}</b>{" "}
                  {s.probe.op === "exact" ? "are exactly" : "contain"} “{s.probe.value}” ·{" "}
                  <b className="no">{formatCount(s.probe.notMatching)}</b> do not
                  <em>
                    {" "}
                    — of {formatCount(s.filled)} with a value
                    {s.empty + s.missing > 0 &&
                      `; ${formatCount(s.empty + s.missing)} more are empty or missing`}
                  </em>
                </p>
              </div>
            )}

            {s.top.length > 0 && (
              <div className="inspect-top">
                <div className="inspect-top-head">
                  <span className="opt-label">Most common</span>
                  <select
                    value={topLimit}
                    onChange={(e) => setTopLimit(Number(e.target.value))}
                    aria-label="How many values to list"
                  >
                    {TOP_CHOICES.map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                  <span className="inspect-top-note">
                    {Math.min(topLimit, s.top.length)} of {formatCount(s.distinct)}
                    {s.distinctCapped ? "+" : ""} · click one to see its records
                  </span>
                </div>
                <ul>
                  {s.top.slice(0, topLimit).map((v) => (
                    <li key={v.value}>
                      <button
                        type="button"
                        onClick={() => onShowValue(s.tag, v.value, statsFilter)}
                        disabled={busy}
                        title={`Show the records whose ${noun} is exactly this`}
                      >
                        <span className="v">{v.value}</span>
                        <span className="n">{formatCount(v.count)}</span>
                        <span
                          className="b"
                          style={{ width: `${topMax ? (v.count / topMax) * 100 : 0}%` }}
                        />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
