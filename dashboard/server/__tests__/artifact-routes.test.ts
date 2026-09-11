import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createServer } from "../index.js";

let app: FastifyInstance;
let ws: string;
const RUN_ID = "artifact-route-fixture";
const idFor = (rel: string) => Buffer.from(rel, "utf8").toString("base64url");
const view = (rel: string) => `/api/runs/${RUN_ID}/artifacts/${encodeURIComponent(idFor(rel))}/view`;

beforeAll(async () => {
  ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-artifact-routes-"));
  await fs.mkdir(path.join(ws, "build"), { recursive: true });
  await fs.mkdir(path.join(ws, "figures"), { recursive: true });
  await fs.writeFile(path.join(ws, "malaclaw.yaml"), [
    "version: 1",
    "project:",
    `  id: ${RUN_ID}`,
    "workflow:",
    "  ir_version: 2",
    "  stages:",
    "    - id: build",
    "      owner: pm",
    "      outputs: [build/manuscript.pdf, figures/plot.png, figures/diagram.svg, reports/notes.md]",
    "",
  ].join("\n"), "utf-8");
  await fs.mkdir(path.join(ws, "reports"), { recursive: true });
  await fs.writeFile(path.join(ws, "build", "manuscript.pdf"), "%PDF-1.7\n%fixture\n", "utf-8");
  await fs.writeFile(path.join(ws, "figures", "plot.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  await fs.writeFile(path.join(ws, "figures", "diagram.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>", "utf-8");
  await fs.writeFile(path.join(ws, "reports", "notes.md"), "# notes\n", "utf-8");
  app = await createServer({ port: 0, projectDir: ws });
});

afterAll(async () => {
  await app.close();
  await fs.rm(ws, { recursive: true, force: true });
});

describe("inline artifact view", () => {
  it("serves a PDF with a concrete media type the browser can render", async () => {
    const res = await app.inject({ method: "GET", url: view("build/manuscript.pdf") });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toBe('inline; filename="manuscript.pdf"');
    expect(res.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
  });

  // `image/*` is an Accept wildcard, not a response type. Declaring it
  // alongside nosniff makes the browser refuse to render the image at all.
  it("resolves an image to its own media type rather than a wildcard", async () => {
    const res = await app.inject({ method: "GET", url: view("figures/plot.png") });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
  });

  // An artifact is worker output. A script inside it must never execute on the
  // dashboard origin, which is where the flow control APIs live.
  it("sandboxes an untrusted scriptable SVG instead of running it on the dashboard origin", async () => {
    const res = await app.inject({ method: "GET", url: view("figures/diagram.svg") });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/svg+xml");
    expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("sandboxes a PDF without the subresource policy its viewer may need", async () => {
    const res = await app.inject({ method: "GET", url: view("build/manuscript.pdf") });
    expect(res.headers["content-security-policy"]).toBe("sandbox");
  });

  it("refuses a text artifact, which belongs to the bounded preview API", async () => {
    const res = await app.inject({ method: "GET", url: view("reports/notes.md") });
    expect(res.statusCode).toBe(415);
  });

  it("refuses an undeclared file, so /view cannot widen the allowlist", async () => {
    await fs.writeFile(path.join(ws, "figures", "secret.png"), "not declared", "utf-8");
    const res = await app.inject({ method: "GET", url: view("figures/secret.png") });
    expect(res.statusCode).toBe(404);
  });
});
