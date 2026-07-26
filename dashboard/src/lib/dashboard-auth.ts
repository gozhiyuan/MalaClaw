const STORAGE_KEY = "malaclaw.dashboard.auth-token";

/**
 * A dashboard opened with `?token=…` keeps the credential only for this tab
 * and immediately removes it from the visible URL. This is deliberately an
 * opt-in bootstrap path for local dashboards with bearer auth enabled.
 */
export function dashboardAuthToken(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const url = new URL(window.location.href);
  const bootstrap = url.searchParams.get("token");
  if (bootstrap) {
    window.sessionStorage.setItem(STORAGE_KEY, bootstrap);
    url.searchParams.delete("token");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    return bootstrap;
  }
  return window.sessionStorage.getItem(STORAGE_KEY) ?? undefined;
}

export function dashboardAuthHeaders(): HeadersInit {
  const token = dashboardAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function dashboardWebSocketUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(`${protocol}//${window.location.host}/ws`);
  const token = dashboardAuthToken();
  if (token) url.searchParams.set("token", token);
  return url.toString();
}
