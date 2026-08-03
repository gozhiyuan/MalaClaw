import { useState } from "react";
import { useArtifactPreview, useRunArtifacts, useRuns } from "../hooks/useApi";
import { ArtifactPreview, DataTable, EmptyState, ErrorState, Skeleton, SplitPane, TextDiff, type ArtifactKind, type Column } from "../components/ui";

type ArtifactRow = { id: string; path: string; kind: ArtifactKind; bytes: number };

/**
 * Artifact explorer (plan section 13). Artifacts are always reached through a
 * run and an opaque id — the browser never names a filesystem path — and
 * comparison is between two declared artifacts of the same run.
 */
export function Artifacts() {
  const runs = useRuns();
  const [runId, setRunId] = useState("");
  const activeRun = runId || runs.data?.[0]?.id || "";
  const artifacts = useRunArtifacts(activeRun);
  const [selected, setSelected] = useState<string>();
  const [compareWith, setCompareWith] = useState<string>();
  const selectedArtifact = (artifacts.data ?? []).find((artifact) => artifact.id === selected);
  const selectedIsBinary = selectedArtifact?.kind === "pdf" || selectedArtifact?.kind === "image";
  // The preview API correctly refuses binary data.  Do not make that request
  // for a selected PDF/image, otherwise the dashboard renders its safety guard
  // as a misleading preview failure.
  const preview = useArtifactPreview(activeRun, selectedIsBinary ? undefined : selected);
  const comparison = useArtifactPreview(activeRun, compareWith);

  if (runs.isLoading) return <Skeleton rows={5} label="Loading runs" />;
  if (runs.isError) return <ErrorState title="Could not load runs" error={runs.error} onRetry={() => runs.refetch()} />;
  if ((runs.data ?? []).length === 0) return <EmptyState title="No local runs" hint="Artifacts are grouped by the durable flow in this workspace." />;

  const columns: Column<ArtifactRow>[] = [
    { key: "path", header: "Artifact", render: (row) => row.path, mono: true },
    { key: "kind", header: "Kind", render: (row) => row.kind },
    { key: "bytes", header: "Size", render: (row) => `${row.bytes.toLocaleString()} B` },
  ];
  const downloadHref = (id: string) => `/api/runs/${encodeURIComponent(activeRun)}/artifacts/${encodeURIComponent(id)}/download`;
  const viewHref = (id: string) => `/api/runs/${encodeURIComponent(activeRun)}/artifacts/${encodeURIComponent(id)}/view`;

  return (
    <div>
      <div className="page-intro">
        <div>
          <h1 className="page-title">Artifacts</h1>
          <p>Declared workspace outputs only. Previews are size-bounded and binary files require an explicit download.</p>
        </div>
        <label>
          <span className="sr-only">Run</span>
          <select value={activeRun} onChange={(event) => { setRunId(event.target.value); setSelected(undefined); setCompareWith(undefined); }}>
            {runs.data?.map((run) => <option key={run.id} value={run.id}>{run.projectName}</option>)}
          </select>
        </label>
      </div>
      <SplitPane
        main={artifacts.isLoading
          ? <Skeleton rows={5} label="Loading artifacts" />
          : (
            <DataTable
              caption="Declared artifacts"
              columns={columns}
              rows={(artifacts.data ?? []) as ArtifactRow[]}
              rowKey={(row) => row.id}
              onActivate={(row) => setSelected(row.id)}
              empty={<EmptyState title="No declared output has been produced yet" />}
            />
          )}
        aside={selected ? (
          <section className="overview-section" aria-label="Artifact preview">
            <h2>{preview.data?.artifact.path ?? "Preview"}</h2>
            <label>
              <span className="sr-only">Compare with</span>
              <select value={compareWith ?? ""} onChange={(event) => setCompareWith(event.target.value || undefined)}>
                <option value="">No comparison</option>
                {(artifacts.data ?? []).filter((row) => row.id !== selected).map((row) => <option key={row.id} value={row.id}>Compare with {row.path}</option>)}
              </select>
            </label>
            {selectedIsBinary && selectedArtifact
              ? <ArtifactPreview
                  name={selectedArtifact.path}
                  kind={selectedArtifact.kind as ArtifactKind}
                  viewHref={viewHref(selectedArtifact.id)}
                />
              : preview.isError
              ? <ErrorState title="This artifact cannot be previewed" error={preview.error} />
              : compareWith && comparison.data && preview.data
                ? <TextDiff before={preview.data.content} after={comparison.data.content} labels={[preview.data.artifact.path, comparison.data.artifact.path]} />
                : (
                  <ArtifactPreview
                    name={preview.data?.artifact.path ?? "artifact"}
                    kind={(preview.data?.artifact.kind ?? "text") as ArtifactKind}
                    content={preview.data?.content}
                    truncated={preview.data?.truncated}
                    downloadHref={downloadHref(selected)}
                  />
                )}
            <a className="shell-button" href={downloadHref(selected)}>Download original</a>
          </section>
        ) : undefined}
      />
    </div>
  );
}
