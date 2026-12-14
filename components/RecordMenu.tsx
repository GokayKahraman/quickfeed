"use client";

import { useEffect, useRef, useState } from "react";
import type { FeedFormat, FieldInfo } from "../lib/types";
import { formatCount, recordLabel } from "../lib/engine";

interface Props {
  format: FeedFormat;
  /** Record tag in use — the detected one unless overridden. */
  recordName: string | null;
  /** What detection guessed; marked in the list. */
  recordAuto: string | null;
  candidates: FieldInfo[];
  /** Count shown under the label: every record, or the result's. */
  count: number;
  onChange: (name: string) => void;
}

/**
 * The record count in the rail, which is also where the record is picked.
 *
 * Detection is a guess, so changing it has to stay one click away — but it is
 * set once per file, not per query, so it lives with the file's facts rather
 * than taking a row of the query bar. A table's record is always the row, so
 * there it is only a fact.
 */
export default function RecordMenu({
  format,
  recordName,
  recordAuto,
  candidates,
  count,
  onChange,
}: Props) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const label = recordLabel(format, recordName);

  if (format === "csv") {
    return (
      <span className="fact record-fact">
        <span className="fact-k">{label}</span>
        <span className="fact-v accent">{formatCount(count)}</span>
      </span>
    );
  }

  // The tag in use is always offered, even when it did not make the list.
  const options =
    recordName && !candidates.some((c) => c.name === recordName)
      ? [{ name: recordName, count: 0, depth: 0, container: true }, ...candidates]
      : candidates;
  const overridden = !!recordName && !!recordAuto && recordName !== recordAuto;

  return (
    <div className="fact record-fact record-menu" ref={wrap}>
      <button
        type="button"
        className="record-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        title="The tag that wraps one record. Change it if the wrong one was detected."
      >
        <span className="fact-k">
          {label}
          {overridden && <em> · picked</em>} ▾
        </span>
        <span className="fact-v accent">{formatCount(count)}</span>
      </button>

      {open && (
        <ul className="record-pop" role="listbox" aria-label="Record tag">
          {options.length === 0 && <li className="record-empty">no repeating tag found</li>}
          {options.map((c) => (
            <li key={c.name} role="option" aria-selected={c.name === recordName}>
              <button
                type="button"
                className={c.name === recordName ? "on" : ""}
                onClick={() => {
                  setOpen(false);
                  if (c.name !== recordName) onChange(c.name);
                }}
              >
                <span className="check" aria-hidden="true">
                  {c.name === recordName ? "✓" : ""}
                </span>
                <span className="name">{format === "xml" ? `<${c.name}>` : c.name}</span>
                {c.name === recordAuto && <span className="auto">detected</span>}
                <span className="n">{c.count ? formatCount(c.count) : ""}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
