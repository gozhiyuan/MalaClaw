import type { ReactNode } from "react";

export type ExtensionRoute = {
  path: string;
  element: ReactNode;
};

export type NavigationContribution = {
  to: string;
  label: string;
};

/** Trusted, build-time client extension contract. Extensions contribute only
 * declarative routes/navigation; they are never fetched or executed remotely. */
export type DashboardClientExtension = {
  id: string;
  routes: ExtensionRoute[];
  navigation: NavigationContribution[];
  projectKinds?: string[];
};
