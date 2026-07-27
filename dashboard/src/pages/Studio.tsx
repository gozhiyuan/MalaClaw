import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { dashboardAuthHeaders } from "../lib/dashboard-auth";
import { Disclosure, EmptyState, ErrorState, RawData, Skeleton, SplitPane, StatusBadge } from "../components/ui";

/**
 * Workflow studio (plan section 16).
 *
 * `malaclaw.yaml` is the only source of truth. The visual tree, the palette,
 * and the text editor all operate on the same document string, and every save
 * goes through the server preflight that runs the engine's own schema,
 * semantic, and capability checks. There is no second graph representation to
 * fall out of sync.
 */
type StageLike = {
  id?: string; title?: string; type?: string; owner?: string; runtime?: string;
  requires_human_approval?: boolean; max_rounds?: number; max_parallel?: number;
  outputs?: unknown[]; inputs?: unknown[]; stages?: StageLike[]; steps?: StageLike[];
};
type Diagnostic = { severity: "error" | "warning"; message: string; path?: string };
type Preflight = {
  valid: boolean; diagnostics: Diagnostic[]; normalized?: string;
  diff: Array<{ kind: "same" | "added" | "removed"; text: string }>;
  activeState?: { status: string; requiresChoice: boolean; reason: string };
};
type PaletteEntry = { id: string; label: string; description: string; snippet: Record<string, unknown> };

async function post<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...dashboardAuthHeaders() }, body: JSON.stringify(body) });
  const payload = await response.json().catch(() => ({ error: response.statusText }));
  if (!response.ok) throw new Error(payload.error ?? response.statusText);
  return payload as T;
}

function StageNode({ stage, depth, onSelect, selected }: { stage: StageLike; depth: number; onSelect: (id: string) => void; selected?: string }) {
  const children = [...(stage.stages ?? []), ...(stage.steps ?? [])];
  const kind = stage.type ?? "stage";
  return (
    <li>
      <button
        type="button" className="studio-node" style={{ marginInlineStart: `${depth * 16}px` }}
        aria-pressed={stage.id === selected} onClick={() => stage.id && onSelect(stage.id)}
      >
        <span className="ui-mono">{stage.id ?? "unnamed"}</span>
        <StatusBadge status={kind === "loop" ? "paused" : kind === "foreach" ? "running" : "idle"}>{kind}</StatusBadge>
        {stage.requires_human_approval && <StatusBadge status="warning">approval</StatusBadge>}
        <small>{[stage.owner && `owner ${stage.owner}`, stage.runtime && `runtime ${stage.runtime}`, (stage.outputs?.length ?? 0) > 0 && `${stage.outputs!.length} output(s)`].filter(Boolean).join(" · ")}</small>
      </button>
      {children.length > 0 && <ul>{children.map((child, index) => <StageNode key={child.id ?? index} stage={child} depth={depth + 1} onSelect={onSelect} selected={selected} />)}</ul>}
    </li>
  );
}

export function Studio() {
  const source = useQuery<{ yaml: string; palette: PaletteEntry[] }>({
    queryKey: ["studio"],
    queryFn: async () => {
      const response = await fetch("/api/studio", { headers: dashboardAuthHeaders() });
      if (!response.ok) throw new Error((await response.json().catch(() => ({ error: response.statusText }))).error ?? response.statusText);
      return response.json();
    },
  });

  const [draft, setDraft] = useState<string>();
  const [preflight, setPreflight] = useState<Preflight>();
  const [strategy, setStrategy] = useState<"migrate" | "reopen" | "reset">("migrate");
  const [selected, setSelected] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const [saved, setSaved] = useState<string>();
  const editorRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { if (source.data && draft === undefined) setDraft(source.data.yaml); }, [source.data, draft]);

  const dirty = source.data !== undefined && draft !== undefined && draft !== source.data.yaml;

  // Parsing for the tree is best-effort and local: the authoritative verdict
  // always comes from the server preflight, never from this preview.
  const stages = useMemo(() => {
    if (!draft) return [] as StageLike[];
    const match = draft.match(/^\s*-\s+id:/m);
    if (!match) return [] as StageLike[];
    try {
      const ids = [...draft.matchAll(/^\s*-?\s*(?:type:\s*(\w+)\s*\n\s*)?id:\s*([A-Za-z0-9_.-]+)/gm)];
      return ids.map(([, type, id]) => ({ id, ...(type ? { type } : {}) })) as StageLike[];
    } catch { return [] as StageLike[]; }
  }, [draft]);

  async function runPreflight() {
    setSaveError(undefined); setSaved(undefined);
    try { setPreflight(await post<Preflight>("/api/studio/preflight", { yaml: draft ?? "" })); }
    catch (error) { setSaveError(error instanceof Error ? error.message : String(error)); }
  }

  async function save() {
    setSaveError(undefined);
    try {
      const result = await post<{ path: string }>("/api/studio/save", {
        yaml: draft ?? "", confirmed: true,
        ...(preflight?.activeState?.requiresChoice ? { strategy } : {}),
      });
      setSaved(result.path);
      await source.refetch();
      setDraft(undefined); setPreflight(undefined);
    } catch (error) { setSaveError(error instanceof Error ? error.message : String(error)); }
  }

  function insert(entry: PaletteEntry) {
    const yaml = `\n  # ${entry.label}\n${JSON.stringify(entry.snippet, null, 2).split("\n").map((line) => `  # ${line}`).join("\n")}\n`;
    const editor = editorRef.current;
    const at = editor?.selectionStart ?? (draft?.length ?? 0);
    setDraft((current) => `${(current ?? "").slice(0, at)}${yaml}${(current ?? "").slice(at)}`);
    // Inserted as a commented block: the operator adapts ids and paths, and an
    // unedited snippet can never silently become a runnable stage.
  }

  if (source.isLoading) return <Skeleton rows={6} label="Loading manifest" />;
  if (source.isError) return <ErrorState title="Could not load malaclaw.yaml" error={source.error} onRetry={() => source.refetch()} />;

  const errors = preflight?.diagnostics.filter((item) => item.severity === "error") ?? [];
  const warnings = preflight?.diagnostics.filter((item) => item.severity === "warning") ?? [];

  return (
    <div>
      <div className="page-intro">
        <div>
          <h1 className="page-title">Workflow studio</h1>
          <p><code className="ui-mono">malaclaw.yaml</code> stays authoritative. Nothing is written until preflight passes and you confirm.</p>
        </div>
        <StatusBadge status={dirty ? "warning" : "success"}>{dirty ? "unsaved changes" : "in sync"}</StatusBadge>
      </div>

      <SplitPane
        main={(
          <section className="overview-section" aria-labelledby="studio-editor">
            <h2 id="studio-editor">Manifest</h2>
            <label>
              <span className="sr-only">malaclaw.yaml source</span>
              <textarea
                ref={editorRef} className="studio-editor ui-mono" spellCheck={false} rows={24}
                value={draft ?? ""} onChange={(event) => { setDraft(event.target.value); setPreflight(undefined); }}
                aria-describedby="studio-diagnostics"
              />
            </label>
            <div className="run-actions">
              <button type="button" onClick={() => void runPreflight()}>Run preflight</button>
              <button type="button" onClick={() => { setDraft(source.data?.yaml); setPreflight(undefined); }} disabled={!dirty}>Discard changes</button>
              <button type="button" onClick={() => void save()} disabled={!preflight?.valid || !dirty}>Save workflow</button>
            </div>

            <div id="studio-diagnostics" aria-live="polite">
              {saved && <p className="ui-state-hint">Saved to <code className="ui-mono">{saved}</code>.</p>}
              {saveError && <ErrorState title="Save refused" error={saveError} />}
              {preflight && (
                <>
                  <p>
                    <StatusBadge status={preflight.valid ? "success" : "danger"}>{preflight.valid ? "preflight passed" : "preflight failed"}</StatusBadge>
                    {" "}{errors.length} error(s), {warnings.length} warning(s)
                  </p>
                  {errors.length > 0 && <ul className="event-list">{errors.map((item, index) => <li key={index} className="danger">{item.path ? `${item.path}: ` : ""}{item.message}</li>)}</ul>}
                  {warnings.length > 0 && <ul className="event-list">{warnings.map((item, index) => <li key={index}>{item.message}</li>)}</ul>}

                  {preflight.activeState?.requiresChoice && (
                    <fieldset className="overview-section">
                      <legend>Active run: {preflight.activeState.status}</legend>
                      <p className="ui-state-hint">{preflight.activeState.reason}</p>
                      {(["migrate", "reopen", "reset"] as const).map((option) => (
                        <label key={option} style={{ display: "block" }}>
                          <input type="radio" name="strategy" value={option} checked={strategy === option} onChange={() => setStrategy(option)} />{" "}
                          <strong>{option}</strong>{" "}
                          <span className="ui-state-hint">
                            {option === "migrate" ? "keep completed units, apply the new graph forward"
                              : option === "reopen" ? "reset affected units so they run again"
                              : "discard durable run state entirely"}
                          </span>
                        </label>
                      ))}
                    </fieldset>
                  )}

                  {preflight.diff.length > 0 && (
                    <Disclosure summary={`Normalized diff (${preflight.diff.filter((row) => row.kind !== "same").length} changed line(s))`} defaultOpen>
                      <ol className="ui-diff-body">
                        {preflight.diff.map((row, index) => (
                          <li key={index} className={`ui-diff-line ui-diff-${row.kind}`}>
                            <span className="ui-diff-marker" aria-hidden="true">{row.kind === "added" ? "+" : row.kind === "removed" ? "−" : " "}</span>
                            <span className="sr-only">{row.kind}</span>
                            <code>{row.text || " "}</code>
                          </li>
                        ))}
                      </ol>
                    </Disclosure>
                  )}
                </>
              )}
            </div>
          </section>
        )}
        aside={(
          <>
            <section className="overview-section" aria-labelledby="studio-graph">
              <h2 id="studio-graph">Stages</h2>
              {stages.length === 0
                ? <EmptyState title="No stages parsed" hint="Add a workflow: block, or insert one from the palette." />
                : <ul className="studio-graph">{stages.map((stage, index) => <StageNode key={stage.id ?? index} stage={stage} depth={0} onSelect={setSelected} selected={selected} />)}</ul>}
              {selected && <p className="ui-state-hint">Selected <code className="ui-mono">{selected}</code>. Edit it in the manifest above.</p>}
            </section>

            <section className="overview-section" aria-labelledby="studio-palette">
              <h2 id="studio-palette">Module palette</h2>
              <p className="ui-state-hint">Inserted as a commented template so an unedited snippet never becomes a live stage.</p>
              <ul className="artifact-list">
                {source.data?.palette.map((entry) => (
                  <li key={entry.id}>
                    <button type="button" onClick={() => insert(entry)}>{entry.label}</button>
                    <small>{entry.description}</small>
                  </li>
                ))}
              </ul>
            </section>
          </>
        )}
      />

      <Disclosure summary="Raw manifest on disk">
        <RawData name="malaclaw.yaml" text={source.data?.yaml ?? ""} />
      </Disclosure>
    </div>
  );
}
