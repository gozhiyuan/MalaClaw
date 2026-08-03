import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

/**
 * Shared UI primitives (plan section 7.2).
 *
 * Rules these encode so pages cannot re-litigate them:
 *  - No page-level hardcoded colors. Everything reads design tokens.
 *  - A status is never conveyed by color alone; every badge carries text.
 *  - Cards name entities. Plain sections do not get card chrome.
 *  - Tables stay keyboard navigable.
 *  - Raw structured data always offers copy and download.
 */

export type Status = "running" | "success" | "warning" | "danger" | "paused" | "idle";

/** Map arbitrary backend status strings onto the semantic token set once, here,
 * so a new engine status cannot silently render as an unstyled badge. */
export function toStatus(raw: string | undefined): Status {
  const value = (raw ?? "").toLowerCase();
  if (["running", "in_progress", "submitted", "materialized", "active"].includes(value)) return "running";
  if (["completed", "succeeded", "success", "promoted", "passed"].includes(value)) return "success";
  if (["blocked", "waiting", "pending", "needs_review", "warning"].includes(value)) return "warning";
  if (["failed", "crashed", "cancelled", "error", "danger"].includes(value)) return "danger";
  if (["paused", "held", "discarded", "dead_end"].includes(value)) return "paused";
  return "idle";
}

export function StatusBadge({ status, children }: { status: Status | string; children?: ReactNode }) {
  const resolved = typeof status === "string" && !["running", "success", "warning", "danger", "paused", "idle"].includes(status)
    ? toStatus(status) : (status as Status);
  const label = children ?? status;
  return (
    <span className={`ui-badge ui-badge-${resolved}`}>
      {/* Decorative dot only; the text beside it is the accessible signal. */}
      <span className="ui-badge-dot" aria-hidden="true" />
      {label}
    </span>
  );
}

export function MetricCard({ label, value, source, precision }: { label: string; value: ReactNode; source?: string; precision?: "exact" | "observed" | "estimated" }) {
  return (
    <article className="ui-metric-card">
      <h3>{label}</h3>
      <p className="ui-metric-value">{value}</p>
      {/* Plan section 10.2: a metric must state where it came from and how
          precise it is, so an estimate is never read as a measurement. */}
      {(source || precision) && <p className="ui-metric-source">{[precision, source].filter(Boolean).join(" · ")}</p>}
    </article>
  );
}

export function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="ui-state" role="status">
      <p className="ui-state-title">{title}</p>
      {hint && <p className="ui-state-hint">{hint}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ title, error, onRetry }: { title: string; error?: unknown; onRetry?: () => void }) {
  const detail = error instanceof Error ? error.message : error ? String(error) : undefined;
  return (
    <div className="ui-state ui-state-error" role="alert">
      <p className="ui-state-title">{title}</p>
      {detail && <p className="ui-state-hint ui-mono">{detail}</p>}
      {onRetry && <button type="button" className="shell-button" onClick={onRetry}>Retry</button>}
    </div>
  );
}

export function Skeleton({ rows = 3, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div className="ui-skeleton" role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => <span key={index} className="ui-skeleton-row" aria-hidden="true" />)}
    </div>
  );
}

export function Disclosure({ summary, children, defaultOpen = false, tone }: { summary: ReactNode; children: ReactNode; defaultOpen?: boolean; tone?: "sensitive" }) {
  return (
    <details className={`ui-disclosure${tone === "sensitive" ? " ui-disclosure-sensitive" : ""}`} open={defaultOpen}>
      <summary>{summary}{tone === "sensitive" && <span className="ui-disclosure-tag">sensitive</span>}</summary>
      <div className="ui-disclosure-body">{children}</div>
    </details>
  );
}

/** Split pane with a docked inspector. The dock side is a caller decision so a
 * narrow viewport can move the inspector to the bottom (plan section 7.2). */
export function SplitPane({ dock = "right", main, aside }: { dock?: "right" | "bottom"; main: ReactNode; aside?: ReactNode }) {
  return (
    <div className={`ui-split ui-split-${aside ? dock : "none"}`}>
      <div className="ui-split-main">{main}</div>
      {aside && <div className="ui-split-aside">{aside}</div>}
    </div>
  );
}

export function Inspector({ title, tabs, footer }: { title: ReactNode; tabs: Array<{ id: string; label: string; content: ReactNode }>; footer?: ReactNode }) {
  const [active, setActive] = useState(tabs[0]?.id);
  const baseId = useId();
  const current = tabs.find((tab) => tab.id === active) ?? tabs[0];
  return (
    <section className="ui-inspector" aria-label="Inspector">
      <header className="ui-inspector-header">{title}</header>
      <div className="ui-tablist" role="tablist" aria-label="Inspector sections">
        {tabs.map((tab) => (
          <button
            key={tab.id} type="button" role="tab" id={`${baseId}-${tab.id}-tab`}
            aria-selected={tab.id === current?.id} aria-controls={`${baseId}-${tab.id}-panel`}
            className={tab.id === current?.id ? "ui-tab ui-tab-active" : "ui-tab"}
            onClick={() => setActive(tab.id)}
          >{tab.label}</button>
        ))}
      </div>
      {current && (
        <div className="ui-inspector-body" role="tabpanel" id={`${baseId}-${current.id}-panel`} aria-labelledby={`${baseId}-${current.id}-tab`} tabIndex={0}>
          {current.content}
        </div>
      )}
      {footer && <footer className="ui-inspector-footer">{footer}</footer>}
    </section>
  );
}

export type Column<Row> = { key: string; header: string; render: (row: Row) => ReactNode; mono?: boolean };

/**
 * Keyboard-navigable table. Arrow keys move the focused row and Enter activates
 * it, so an operator never has to reach for the mouse to open a run.
 */
export function DataTable<Row>({ caption, columns, rows, rowKey, onActivate, empty }: {
  caption: string;
  columns: Array<Column<Row>>;
  rows: Row[];
  rowKey: (row: Row) => string;
  onActivate?: (row: Row) => void;
  empty?: ReactNode;
}) {
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  if (rows.length === 0) return <>{empty ?? <EmptyState title={`No ${caption.toLowerCase()}`} />}</>;

  function onKeyDown(event: React.KeyboardEvent<HTMLTableRowElement>, row: Row) {
    const cells = Array.from(bodyRef.current?.querySelectorAll<HTMLTableRowElement>("tr[tabindex]") ?? []);
    const index = cells.indexOf(event.currentTarget);
    if (event.key === "ArrowDown" && index < cells.length - 1) { event.preventDefault(); cells[index + 1].focus(); }
    if (event.key === "ArrowUp" && index > 0) { event.preventDefault(); cells[index - 1].focus(); }
    if ((event.key === "Enter" || event.key === " ") && onActivate) { event.preventDefault(); onActivate(row); }
  }

  return (
    <div className="ui-table-scroll">
      <table className="ui-table">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>{columns.map((column) => <th key={column.key} scope="col">{column.header}</th>)}</tr>
        </thead>
        <tbody ref={bodyRef}>
          {rows.map((row) => (
            <tr
              key={rowKey(row)}
              {...(onActivate ? { tabIndex: 0, onKeyDown: (event) => onKeyDown(event, row), onClick: () => onActivate(row), "aria-label": `Open ${rowKey(row)}` } : {})}
            >
              {columns.map((column) => <td key={column.key} className={column.mono ? "ui-mono" : undefined}>{column.render(row)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Copy/download controls for any raw payload (plan section 7.2). */
export function RawData({ name, text }: { name: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="ui-raw">
      <div className="ui-raw-actions">
        <button type="button" className="shell-button" onClick={async () => {
          try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard is best-effort */ }
        }}>{copied ? "Copied" : "Copy"}</button>
        <a className="shell-button" download={name} href={`data:application/octet-stream,${encodeURIComponent(text)}`}>Download</a>
      </div>
      <pre className="ui-mono ui-raw-body">{text}</pre>
    </div>
  );
}

export type ArtifactKind = "markdown" | "json" | "jsonl" | "image" | "pdf" | "csv" | "text";

/**
 * Render a bounded artifact preview. Binary kinds are never sent through the
 * text-preview endpoint; PDFs/images use a separately allowlisted view URL.
 */
export function ArtifactPreview({ name, kind, content, truncated, downloadHref, viewHref }: {
  name: string; kind: ArtifactKind; content?: string; truncated?: boolean; downloadHref?: string; viewHref?: string;
}) {
  if (kind === "image" || kind === "pdf") {
    return (
      <div className="ui-artifact">
        <p className="ui-state-hint">{kind === "pdf" ? "PDF" : "Image"} artifacts open on demand in a separate tab.</p>
        {viewHref && <a className="shell-button" href={viewHref} target="_blank" rel="noreferrer">View {name}</a>}
        {downloadHref && <a className="shell-button" href={downloadHref}>Open {name}</a>}
      </div>
    );
  }
  if (content === undefined) return <Skeleton rows={4} label={`Loading ${name}`} />;
  if (kind === "csv" || kind === "jsonl") {
    const lines = content.split("\n").filter((line) => line.trim().length > 0).slice(0, 200);
    const rows = lines.map((line) => kind === "csv" ? line.split(",") : [line]);
    return (
      <div className="ui-artifact">
        {truncated && <p className="ui-state-hint">Preview truncated to the first bytes of {name}.</p>}
        <div className="ui-table-scroll">
          <table className="ui-table">
            <caption className="sr-only">{name}</caption>
            <tbody>{rows.map((cells, index) => (
              <tr key={index}>{cells.map((cell, cellIndex) => <td key={cellIndex} className="ui-mono">{cell}</td>)}</tr>
            ))}</tbody>
          </table>
        </div>
      </div>
    );
  }
  return (
    <div className={kind === "markdown" ? "ui-artifact ui-prose" : "ui-artifact"}>
      {truncated && <p className="ui-state-hint">Preview truncated to the first bytes of {name}.</p>}
      <RawData name={name} text={content} />
    </div>
  );
}

/** Unified text diff. Kept dependency-free: a line-level diff is enough to
 * compare two attempts, and a diff library is not worth the bundle here. */
export function TextDiff({ before, after, labels }: { before: string; after: string; labels?: [string, string] }) {
  const rows = useMemo(() => diffLines(before.split("\n"), after.split("\n")), [before, after]);
  return (
    <div className="ui-diff">
      <div className="ui-diff-head"><span>{labels?.[0] ?? "Before"}</span><span>{labels?.[1] ?? "After"}</span></div>
      <ol className="ui-diff-body">
        {rows.map((row, index) => (
          <li key={index} className={`ui-diff-line ui-diff-${row.kind}`}>
            <span className="ui-diff-marker" aria-hidden="true">{row.kind === "added" ? "+" : row.kind === "removed" ? "−" : " "}</span>
            <span className="sr-only">{row.kind === "added" ? "added" : row.kind === "removed" ? "removed" : "unchanged"}</span>
            <code>{row.text || " "}</code>
          </li>
        ))}
      </ol>
    </div>
  );
}

type DiffRow = { kind: "same" | "added" | "removed"; text: string };
/** Longest-common-subsequence line diff. */
export function diffLines(before: string[], after: string[]): DiffRow[] {
  const table: number[][] = Array.from({ length: before.length + 1 }, () => new Array(after.length + 1).fill(0));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      table[i][j] = before[i] === after[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0; let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) { rows.push({ kind: "same", text: before[i] }); i += 1; j += 1; }
    else if (table[i + 1][j] >= table[i][j + 1]) { rows.push({ kind: "removed", text: before[i] }); i += 1; }
    else { rows.push({ kind: "added", text: after[j] }); j += 1; }
  }
  while (i < before.length) { rows.push({ kind: "removed", text: before[i] }); i += 1; }
  while (j < after.length) { rows.push({ kind: "added", text: after[j] }); j += 1; }
  return rows;
}

/* ---- Application shell ---------------------------------------------------- */

export type NavItem = { to: string; label: string };

export function Sidebar({ items, brand }: { items: NavItem[]; brand: ReactNode }) {
  return (
    <aside className="app-sidebar" aria-label="Primary navigation">
      <nav className="app-nav">
        <div className="app-brand"><span className="app-brand-mark" aria-hidden="true">M</span>{brand}</div>
        {items.map((item) => <NavLinkSlot key={item.to} {...item} />)}
      </nav>
    </aside>
  );
}

/** Indirection so this module stays router-agnostic and unit-testable; App
 * injects the real NavLink through context. */
const NavLinkContext = createContext<(item: NavItem) => ReactNode>((item) => <a key={item.to} href={item.to}>{item.label}</a>);
export const NavLinkProvider = NavLinkContext.Provider;
function NavLinkSlot(item: NavItem) { return <>{useContext(NavLinkContext)(item)}</>; }

export function ContextHeader({ breadcrumb, right }: { breadcrumb: ReactNode; right?: ReactNode }) {
  return (
    <header className="app-header">
      <span className="app-header-context">{breadcrumb}</span>
      <div className="app-header-actions">{right}</div>
    </header>
  );
}

export function AppShell({ sidebar, header, children }: { sidebar: ReactNode; header: ReactNode; children: ReactNode }) {
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">Skip to main content</a>
      {sidebar}
      <div className="app-main">
        {header}
        <main id="main-content" className="app-content">{children}</main>
      </div>
    </div>
  );
}

export type Command = { id: string; label: string; hint?: string; destructive?: boolean; run: () => void };

/**
 * Command palette. Destructive commands never fire on the first Enter: they
 * require a second explicit confirmation, so a fast keyboard operator cannot
 * cancel a run by muscle memory (plan task UI-1.3).
 */
export function CommandPalette({ open, commands, onClose }: { open: boolean; commands: Command[]; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [confirming, setConfirming] = useState<Command | null>(null);
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? commands.filter((command) => command.label.toLowerCase().includes(needle)) : commands;
  }, [commands, query]);

  useEffect(() => { if (open) { setQuery(""); setIndex(0); setConfirming(null); } }, [open]);
  useEffect(() => { setIndex(0); }, [query]);
  if (!open) return null;

  function activate(command: Command) {
    if (command.destructive && confirming?.id !== command.id) { setConfirming(command); return; }
    command.run(); onClose();
  }

  return (
    <div className="command-palette-backdrop" role="presentation" onMouseDown={onClose}>
      <div className="command-palette" role="dialog" aria-modal="true" aria-label="Command palette" onMouseDown={(event) => event.stopPropagation()}>
        <input
          autoFocus value={query} placeholder="Type a command…" aria-label="Command search"
          aria-activedescendant={matches[index] ? `command-${matches[index].id}` : undefined}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") { event.preventDefault(); setIndex((value) => Math.min(value + 1, matches.length - 1)); }
            if (event.key === "ArrowUp") { event.preventDefault(); setIndex((value) => Math.max(value - 1, 0)); }
            if (event.key === "Enter" && matches[index]) { event.preventDefault(); activate(matches[index]); }
            if (event.key === "Escape") onClose();
          }}
        />
        <ul className="command-list" role="listbox" aria-label="Commands">
          {matches.map((command, position) => (
            <li
              key={command.id} id={`command-${command.id}`} role="option" aria-selected={position === index}
              className={position === index ? "command-item command-item-active" : "command-item"}
              onMouseDown={(event) => { event.preventDefault(); activate(command); }}
            >
              <span>{command.label}</span>
              {command.destructive && <span className="ui-badge ui-badge-danger"><span className="ui-badge-dot" aria-hidden="true" />destructive</span>}
              {command.hint && <span className="ui-state-hint">{command.hint}</span>}
            </li>
          ))}
          {matches.length === 0 && <li className="command-item ui-state-hint">No matching command</li>}
        </ul>
        <p role={confirming ? "alert" : undefined}>
          {confirming
            ? `${confirming.label} is destructive. Press Enter again to confirm, or Esc to cancel.`
            : "↑↓ to move · Enter to run · Esc to close · destructive commands confirm first."}
        </p>
      </div>
    </div>
  );
}
