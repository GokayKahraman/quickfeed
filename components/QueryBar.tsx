"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { Condition, DocSummary, FeedFormat, FieldInfo, Query, QueryOp } from "../lib/types";
import { OP_LABELS, VALUELESS_OPS } from "../lib/types";
import { fieldWord, formatCount, formatMs, recordLabel } from "../lib/engine";
import { isRunnable, showOnlyTags } from "../lib/xml/match";
import TagPicker from "./TagPicker";

interface Props {
  query: Query;
  onChange: (q: Query) => void;
  onApply: () => void;
  onClear: () => void;
  fields: FieldInfo[];
  result: DocSummary | null;
  busy: boolean;
  /** Record tag in use; the picker for it lives in the top bar. */
  recordName: string | null;
  /** Fields directly inside the record in use, for "show only". */
  recordFields: FieldInfo[];
  format: FeedFormat;
  /** Field of the inspector the result was opened from, when it can be returned to. */
  inspectTag: string | null;
  onBackToInspect: () => void;
}

let seq = 0;
export function newCondition(): Condition {
  return { id: `c${++seq}`, tag: "", op: "contains", value: "" };
}

/**
 * "Show only" as a button that opens the field picker.
 *
 * Picking nothing means keeping everything, so the switch the model carries
 * follows the picks: on with at least one, off with none. The button says how
 * many are kept, so a narrowed result is never a surprise.
 */
function FieldsMenu({
  query,
  onChange,
  recordFields,
  recordName,
  format,
}: Pick<Props, "query" | "onChange" | "recordFields" | "recordName" | "format">) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const noun = fieldWord(format);
  const kept = showOnlyTags(query);

  useEffect(() => {
    if (!open) return;
    // The picker's own input takes focus, which opens its list straight away.
    wrap.current?.querySelector<HTMLInputElement>(".fields-pop input")?.focus();
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      // The picker closes its own list first; a second Escape closes this.
      if (e.key === "Escape" && !wrap.current?.querySelector(".tagpick.open")) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="fields-menu" ref={wrap}>
      <button
        type="button"
        className={`btn ghost${kept ? " on" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        title={`Keep only the chosen ${noun}s inside each record of the result`}
      >
        {kept ? `Fields · ${kept.size}` : "Fields"} ▾
      </button>
      {open && (
        <div className="fields-pop" role="dialog" aria-label="Fields to keep">
          <p className="fields-note">
            Keep only these {noun}s in each record of the result. Pick none to keep them all.
          </p>
          <TagPicker
            options={recordFields}
            selected={query.showOnly.tags}
            onChange={(tags) =>
              onChange({ ...query, showOnly: { enabled: tags.length > 0, tags } })
            }
            noun={noun}
            emptyNote={
              recordName
                ? `no ${noun}s found inside ${format === "csv" ? "a row" : recordName}`
                : "pick a record first"
            }
          />
        </div>
      )}
    </div>
  );
}

export default function QueryBar({
  query,
  onChange,
  onApply,
  onClear,
  fields,
  result,
  busy,
  recordName,
  recordFields,
  format,
  inspectTag,
  onBackToInspect,
}: Props) {
  const listId = useId();
  const noun = fieldWord(format);
  const usable = isRunnable(query);
  const last = query.conditions.length - 1;

  const update = (id: string, patch: Partial<Condition>) =>
    onChange({
      ...query,
      conditions: query.conditions.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    });

  const remove = (id: string) =>
    onChange({ ...query, conditions: query.conditions.filter((c) => c.id !== id) });

  const submitOnEnter = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && usable && !busy) onApply();
  };

  return (
    <div className="query">
      <datalist id={listId}>
        {fields.map((f) => (
          <option key={f.name} value={f.name}>
            {formatCount(f.count)}×
          </option>
        ))}
      </datalist>

      {query.conditions.map((c, i) => (
        <div className="cond" key={c.id}>
          <span className="cond-join">
            {i === 0 ? (
              "where"
            ) : (
              <button
                type="button"
                onClick={() =>
                  onChange({ ...query, combinator: query.combinator === "AND" ? "OR" : "AND" })
                }
                title="Switch how the conditions combine"
                style={{ font: "inherit", color: "var(--signal)" }}
              >
                {query.combinator === "AND" ? "AND" : "OR"}
              </button>
            )}
          </span>

          <input
            className="tag"
            type="text"
            list={listId}
            placeholder={`${noun} name`}
            value={c.tag}
            spellCheck={false}
            onChange={(e) => update(c.id, { tag: e.target.value })}
            onKeyDown={submitOnEnter}
            aria-label={`${noun} name`}
          />

          <select
            className="op"
            value={c.op}
            onChange={(e) => update(c.id, { op: e.target.value as QueryOp })}
            aria-label="Comparison"
          >
            {(Object.keys(OP_LABELS) as QueryOp[]).map((op) => (
              <option key={op} value={op}>
                {OP_LABELS[op]}
              </option>
            ))}
          </select>

          {VALUELESS_OPS.has(c.op) ? (
            // Keeps the remove button lined up with the rows that have a value.
            <span className="val-none" aria-hidden="true" />
          ) : (
            <span className="val-wrap">
              <input
                className="val"
                type="text"
                placeholder="value"
                value={c.value}
                spellCheck={false}
                onChange={(e) => update(c.id, { value: e.target.value })}
                onKeyDown={submitOnEnter}
                aria-label="Value"
              />
              {/* One switch for the whole query, shown where it acts. */}
              <button
                type="button"
                className="aa"
                aria-pressed={query.caseSensitive}
                onClick={() => onChange({ ...query, caseSensitive: !query.caseSensitive })}
                title={
                  query.caseSensitive
                    ? "Match case: on. “Dior” does not find “DIOR”."
                    : "Match case: off. “dior” finds “DIOR”, “kirmizi” finds “Kırmızı”."
                }
                aria-label="Match case"
              >
                Aa
              </button>
            </span>
          )}

          <button
            type="button"
            className="x"
            onClick={() => remove(c.id)}
            disabled={query.conditions.length === 1}
            aria-label="Remove condition"
            title="Remove condition"
          >
            ×
          </button>

          {i === last && (
            <span className="cond-tail">
              <button
                type="button"
                className="btn ghost"
                onClick={() =>
                  onChange({ ...query, conditions: [...query.conditions, newCondition()] })
                }
              >
                + condition
              </button>
              <FieldsMenu
                query={query}
                onChange={onChange}
                recordFields={recordFields}
                recordName={recordName}
                format={format}
              />
              <button
                type="button"
                className="btn primary"
                onClick={onApply}
                disabled={!usable || busy}
              >
                {busy ? "Running…" : "Apply"}
              </button>
            </span>
          )}
        </div>
      ))}

      {result && (
        <div className="query-result">
          <span className="query-hint">
            <b>{formatCount(result.recordCount)}</b> of {formatCount(result.scannedRecords ?? 0)}{" "}
            records matched · {formatMs(result.elapsedMs)}
          </span>
          {result.recordCount === 0 && format !== "csv" && (
            <span className="query-hint">
              — is {recordLabel(format, recordName)} the right record? Change it in the top bar.
            </span>
          )}
          <button type="button" className="btn ghost" onClick={onClear}>
            Clear
          </button>
          {inspectTag && (
            <button
              type="button"
              className="btn ghost back-to-inspect"
              onClick={onBackToInspect}
              title="Open the inspector again, with the counts it showed"
            >
              ← Back to {inspectTag} overview
            </button>
          )}
        </div>
      )}
    </div>
  );
}
