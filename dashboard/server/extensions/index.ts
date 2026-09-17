import {
  resolveDashboardExtensionSpecs,
  toImportSpecifier,
} from "../../../dist/lib/dashboard-extensions.js";
import type {
  DashboardServerExtension,
  DashboardServerExtensionFactory,
  DashboardServerExtensionHost,
} from "./types.js";

type ExtensionModule = {
  createDashboardServerExtension?: DashboardServerExtensionFactory;
  default?: DashboardServerExtensionFactory | DashboardServerExtension;
};

function isExtension(value: unknown): value is DashboardServerExtension {
  return typeof value === "object" && value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { routes?: unknown }).routes === "function";
}

async function instantiateExtension(
  spec: string,
  host: DashboardServerExtensionHost,
): Promise<DashboardServerExtension> {
  const mod = await import(/* @vite-ignore */ await toImportSpecifier(spec)) as ExtensionModule;
  const exported = mod.createDashboardServerExtension ?? mod.default;
  if (typeof exported === "function") {
    const extension = await exported(host);
    if (!isExtension(extension)) throw new Error(`Dashboard extension "${spec}" returned an invalid extension`);
    return extension;
  }
  if (isExtension(exported)) return exported;
  throw new Error(`Dashboard extension "${spec}" must export createDashboardServerExtension(host) or default`);
}

/** Load product-specific server extensions from installed packages or local
 *  filesystem modules (env var + ~/.malaclaw/dashboard.yaml). Extensions are
 *  trusted local code running inside the dashboard process. This keeps the
 *  core dashboard independent of downstream apps such as LongWrite. */
export async function loadDashboardServerExtensions(
  host: DashboardServerExtensionHost,
): Promise<DashboardServerExtension[]> {
  const loaded: DashboardServerExtension[] = [];
  for (const { spec } of await resolveDashboardExtensionSpecs()) {
    try {
      loaded.push(await instantiateExtension(spec, host));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Extensions are optional and live in other repositories, so the usual
      // cause is simply that the owning package has not been built in this
      // checkout. Say that, rather than leaving a bare module-not-found for
      // someone to interpret as a dashboard fault.
      const unbuilt = /Cannot find module|ERR_MODULE_NOT_FOUND/.test(message);
      console.warn(
        `Dashboard extension not loaded: ${spec}\n  ${message}`
        + (unbuilt ? "\n  The extension is optional. Build its owning package, or remove it with `malaclaw dashboard-extensions list`." : "")
        + "\n  The dashboard continues without it.",
      );
    }
  }
  return loaded;
}
