import type { FastifyPluginAsync } from "fastify";
import { store } from "../services/store.js";
import { listRegisteredProjects } from "../services/project-registry.js";

const routes: FastifyPluginAsync = async (app) => {
  app.get("/api/projects", async () => {
    // Preserve the legacy response shape while sourcing roots exclusively from
    // the installed runtime registry.
    const state = await store.getProjects();
    const registered = await listRegisteredProjects();
    const trusted = new Set(registered.map((project) => project.projectDir));
    return state.projects.filter((project) => trusted.has(project.project_dir));
  });

  app.get("/api/projects/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = await store.getProject(id);
    if (!project) {
      return reply.status(404).send({
        error: "Project not found",
        code: "NOT_FOUND",
        details: {},
      });
    }
    return project;
  });

  app.get("/api/projects/:id/kanban/:teamId", async (req) => {
    const { id, teamId } = req.params as { id: string; teamId: string };
    return store.getKanban(id, teamId);
  });

  app.get("/api/projects/:id/log/:teamId", async (req) => {
    const { id, teamId } = req.params as { id: string; teamId: string };
    return store.getTaskLog(id, teamId);
  });

  app.get("/api/projects/:id/blockers/:teamId", async (req) => {
    const { id, teamId } = req.params as { id: string; teamId: string };
    return store.getBlockers(id, teamId);
  });
};

export default routes;
