import { useCallback, useEffect, useMemo, useState } from "react";
import { Routes, Route, Navigate, NavLink, useLocation, useNavigate } from "react-router-dom";
import { Overview } from "./pages/Overview";
import { Projects } from "./pages/Projects";
import { Starters } from "./pages/Starters";
import { Config } from "./pages/Config";
import { RunDetail } from "./pages/RunDetail";
import { Runs } from "./pages/Runs";
import { ReviewInbox } from "./pages/ReviewInbox";
import { Artifacts } from "./pages/Artifacts";
import { Experiments } from "./pages/Experiments";
import { Runtimes } from "./pages/Runtimes";
import { Studio } from "./pages/Studio";
import { dashboardClientExtensions } from "./extensions";
import { useWs } from "./hooks/useWs";
import { AppShell, CommandPalette, ContextHeader, NavLinkProvider, Sidebar, type Command, type NavItem } from "./components/ui";

/** Theme is a user preference, persisted, defaulting to the host setting. */
function useTheme(): [string, () => void] {
  const [theme, setTheme] = useState(() => localStorage.getItem("malaclaw.dashboard.theme") ?? "system");
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme"); else root.setAttribute("data-theme", theme);
    localStorage.setItem("malaclaw.dashboard.theme", theme);
  }, [theme]);
  const toggle = useCallback(() => setTheme((value) => (value === "dark" ? "light" : value === "light" ? "system" : "dark")), []);
  return [theme, toggle];
}

export function App() {
  useWs();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const navigate = useNavigate();
  const location = useLocation();

  const navigation: NavItem[] = [
    { to: "/", label: "Overview" },
    { to: "/runs", label: "Active runs" },
    { to: "/reviews", label: "Review inbox" },
    { to: "/projects", label: "Projects" },
    { to: "/experiments", label: "Experiments" },
    { to: "/artifacts", label: "Artifacts" },
    ...dashboardClientExtensions.flatMap((extension) => extension.navigation),
    { to: "/studio", label: "Workflow studio" },
    { to: "/runtimes", label: "Runtimes" },
    { to: "/starters", label: "Legacy starters" },
    { to: "/config", label: "Settings" },
  ];

  const commands: Command[] = useMemo(() => [
    { id: "overview", label: "Go to overview", run: () => navigate("/") },
    { id: "runs", label: "Go to active runs", run: () => navigate("/runs") },
    { id: "reviews", label: "Open review inbox", run: () => navigate("/reviews") },
    { id: "projects", label: "Open projects", run: () => navigate("/projects") },
    { id: "experiments", label: "Open experiment lineage", run: () => navigate("/experiments") },
    { id: "artifacts", label: "Open artifact explorer", run: () => navigate("/artifacts") },
    { id: "studio", label: "Open workflow studio", run: () => navigate("/studio") },
    { id: "runtimes", label: "View runtime status", run: () => navigate("/runtimes") },
    { id: "starters", label: "Browse legacy OpenClaw starters", run: () => navigate("/starters") },
    { id: "theme", label: `Toggle theme (currently ${theme})`, run: toggleTheme },
  ], [navigate, theme, toggleTheme]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setPaletteOpen((open) => !open); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const current = navigation.find((item) => item.to !== "/" && location.pathname.startsWith(item.to));
  return (
    <NavLinkProvider value={(item) => <NavLink key={item.to} to={item.to} end={item.to === "/"}>{item.label}</NavLink>}>
      <AppShell
        sidebar={<Sidebar brand="malaclaw" items={navigation} />}
        header={(
          <ContextHeader
            breadcrumb={<>Local-first control plane · {current?.label ?? "Overview"}</>}
            right={(
              <>
                <button type="button" className="shell-button" onClick={toggleTheme} aria-label={`Theme: ${theme}. Activate to change.`}>{theme}</button>
                <button type="button" className="shell-button" onClick={() => setPaletteOpen(true)} aria-label="Open command palette">⌘ K</button>
              </>
            )}
          />
        )}
      >
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/runs" element={<Runs />} />
          <Route path="/runs/:runId" element={<RunDetail />} />
          <Route path="/reviews" element={<ReviewInbox />} />
          <Route path="/artifacts" element={<Artifacts />} />
          <Route path="/experiments" element={<Experiments />} />
          <Route path="/runtimes" element={<Runtimes />} />
          <Route path="/studio" element={<Studio />} />
          {dashboardClientExtensions.flatMap((extension) => extension.routes.map((route) => (
            <Route key={extension.id + ":" + route.path} path={route.path} element={route.element} />
          )))}
          {/* The absolute-path Flow page is retired: run detail now covers the
              graph, timeline, inspector, artifacts, and operator actions, and
              approvals moved to the review inbox. The redirect keeps old links
              and bookmarks working (plan task UI-3.6). */}
          <Route path="/flow" element={<Navigate to="/runs" replace />} />
          <Route path="/projects" element={<Projects />} />
          <Route path="/starters" element={<Starters />} />
          <Route path="/config" element={<Config />} />
        </Routes>
      </AppShell>
      <CommandPalette open={paletteOpen} commands={commands} onClose={() => setPaletteOpen(false)} />
    </NavLinkProvider>
  );
}
