import { useState } from "react";
import type { Project, Team } from "../lib/types";
import { useProjects, useProject, useTeams } from "../hooks/useApi";
import { AgentList } from "../components/AgentList";
import { KanbanBoard } from "../components/KanbanBoard";
import { TeamGraph } from "../components/TeamGraph";
import { TaskTimeline } from "../components/TaskTimeline";
import { BlockersList } from "../components/BlockersList";
import { ErrorBoundary } from "../components/ErrorBoundary";

function ProjectDetail({ project }: { project: Project }) {
  const { data: detail, isLoading } = useProject(project.id);
  const { data: allTeams } = useTeams();

  if (isLoading) return <div className="muted">Loading project detail...</div>;

  const projectTeams: Team[] = (allTeams ?? []).filter((t) =>
    project.packs.some((p) => t.id.includes(p)) || t.id === project.entry_team
  );

  return (
    <div className="project-detail">
      {detail?.description && (
        <p>{detail.description}</p>
      )}
      <div className="muted">
        <span>Dir: {project.project_dir}</span>
        {" | "}
        <span>Entry team: {project.entry_team}</span>
      </div>

      {projectTeams.length > 0 && (
        <div>
          <h4>Team Members</h4>
          <ErrorBoundary name="AgentList">
            <AgentList teams={projectTeams} />
          </ErrorBoundary>
        </div>
      )}

      <div>
        <h4>Kanban</h4>
        <ErrorBoundary name="KanbanBoard">
          <KanbanBoard projectId={project.id} teamId={project.entry_team} />
        </ErrorBoundary>
      </div>

      <div>
        <h4>Blockers</h4>
        <ErrorBoundary name="BlockersList">
          <BlockersList projectId={project.id} teamId={project.entry_team} />
        </ErrorBoundary>
      </div>

      <div>
        <h4>Task Timeline</h4>
        <ErrorBoundary name="TaskTimeline">
          <TaskTimeline projectId={project.id} teamId={project.entry_team} />
        </ErrorBoundary>
      </div>

      {projectTeams.map((team) => (
        <div key={team.id}>
          <h4>Graph: {team.name}</h4>
          <ErrorBoundary name={`TeamGraph-${team.id}`}>
            <TeamGraph team={team} />
          </ErrorBoundary>
        </div>
      ))}
    </div>
  );
}

export function Projects() {
  const { data: projects, isLoading, error } = useProjects();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  if (isLoading) return <div className="muted">Loading projects...</div>;
  if (error) return <div className="danger">Error: {(error as Error).message}</div>;
  if (!projects || projects.length === 0) {
    return (
      <div className="muted">
        No projects installed. Browse starters to get started.
      </div>
    );
  }

  const toggle = (id: string) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));

  return (
    <div>
      <h2 className="page-title">Projects</h2>
      <div className="project-list">
      {projects.map((p) => (
        <div key={p.id} className="project-card">
          <button type="button" className="project-row-button" onClick={() => toggle(p.id)} aria-expanded={Boolean(expanded[p.id])}>
            <span className="project-chevron" aria-hidden="true">
              {expanded[p.id] ? "\u25BC" : "\u25B6"}
            </span>
            <span>{p.name}</span>
            <span className="project-id">{p.id}</span>
            {p.packs.map((pk) => (
              <span key={pk} className="project-pack">
                {pk}
              </span>
            ))}
          </button>
          {expanded[p.id] && <ProjectDetail project={p} />}
        </div>
      ))}
      </div>
    </div>
  );
}
