import { validateProjectManifest } from "../lib/manifest-validate.js";

export async function runValidate(): Promise<void> {
  const manifest = await validateProjectManifest();
  if (!manifest.found) {
    console.log("No malaclaw.yaml found; nothing to validate.");
    return;
  }
  if (manifest.ok) console.log("✓ malaclaw.yaml");
  else {
    console.log("✗ malaclaw.yaml");
    for (const error of manifest.errors) console.log(`    ${error}`);
  }

  for (const w of manifest.warnings) {
    console.log(`⚠ malaclaw.yaml: ${w}`);
  }

  if (!manifest.ok) {
    console.log("\nValidation failed. Fix the errors above.");
    process.exit(1);
  } else {
    console.log("\n✓ Workflow manifest valid.");
  }
}
