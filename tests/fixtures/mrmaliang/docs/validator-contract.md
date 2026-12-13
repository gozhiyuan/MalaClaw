# Validator contract

MrMaLiang owns this contract. MalaClaw, Orca skills and any other caller run MrMaLiang verbs and read their reports. They reference validators by name only.

## Where it lives

The contract is pure data in `src/mrmaliang/contract/`, shipped in the wheel as package data:

| File | What it is |
|---|---|
| `validators.json` | The manifest: every planned verb, its argv, inputs, required tools, timeout, network use and whether it is a gate. |
| `schemas/validators-manifest.schema.json` | Schema for `validators.json`. |
| `schemas/validator-report.schema.json` | Schema for the one JSON report every verb writes, on success and on failure. |
| `examples/*.json` | Example reports: pass, fail, blocked, producer partial. |

`tests/test_validator_contract.py` is the contract test. `mrmaliang.contract.manifest_path()` (also `report_schema_path()` and `manifest_schema_path()`) finds the files through `importlib.resources`, but that is only a convenience for Python callers. **A consumer never needs to import mrmaliang.** The directory works wherever it is: in an installed package, a checkout or a vendored copy. Every link between the files is relative. The manifest's `$schema` and each entry's `report_schema` are paths **relative to the manifest file**. Schemas have no `$id`, and every `$ref` is internal (`#/...`).

**Pinning.** Pin a MrMaLiang commit together with the sha256 of each contract file. Do not resolve anything by URL, since no URL is versioned.

## Names and commands

Names are dotted, `mrmaliang.<verb>` (pattern `^mrmaliang\.[a-z][a-z0-9-]*$`). They are stable within a major version; a rename is a major bump.

`command` is an argv template. `command[0]` is the executable and `command[1]` is the verb. A caller replaces each placeholder with a path: `{<input name>}` for each declared input, `{out_dir}` for producers that write files, and `{report}` for the report, which every verb takes. Callers pass **absolute paths**. A `directory` input is read **recursively**. Verbs read only their inputs. Gates write only `{report}`, creating its missing parent directories. Producers write only in these places:

- `{out_dir}` and `{report}`, with missing parent directories of both created.
- A private staging directory, `.<out_dir name>.mrmaliang-staging-<random>` with mode 0700, made next to `{out_dir}` in its parent. On a `pass` it is renamed to `{out_dir}`; otherwise it is removed (see the publish rule below).
- `render` only: Tectonic format files inside the pre-provisioned Tectonic cache (see `render` below).

Every entry is `implemented: false` until the CLI ships that verb, and **consumers must not plan or run an unimplemented entry**. `mrmaliang` is installed with the base package and accepts the five validation verbs, `doctor` and the producers `prepare-sources` and `render`. `package` stays declared but not implemented: it reports `invalid` (exit 2) saying so. The native `maliang` command uses the `native` extra.

## Exit code and status

The manifest has one top-level `exit_codes` table. The exit code and the report's `status` match one to one, so the report alone is enough:

| Exit | `status` | Meaning | Consumer disposition |
|---|---|---|---|
| 0 | `pass` | Every check ran and passed. | accept |
| 1 | `fail` | A gate failed, including missing evidence. | reject |
| 2 | `invalid` | Input or schema problem. | reject |
| 3 | `blocked` | A required check or tool was unavailable. An environment problem, not a verdict on the manuscript. | blocked |
| 4 | `error` | Operational failure. | error |

**Anything outside `exit_codes` is `error`.** That covers an unknown exit code or status, a status that disagrees with the exit code, a missing or malformed report, a report that does not validate, a timeout (`timeout_seconds`) and a signal. No nonzero code is ever a pass. A `pass` carries no `error` finding; every other status carries at least one `error` finding saying why.

The core records missing or unusable Pandoc as a structured `blocked` check. The CLI can map that status directly to exit 3.

## Gates and producers

Only entries with `gate: true` (`mrmaliang.validate-bundle`, `-manuscript`, `-claims`, `-assets`, `-readiness`) may be used as deliverable gates. Producers (`mrmaliang.prepare-sources`, `.render`, `.package`, `.doctor`) have `gate: false`, and their success is never a validation pass.

`delivery` is **required on producer reports and absent on gate reports**. The report schema enforces this only for the operations known at that schema version (it lists them by name), so a producer or gate added in a later minor version is not covered by an older schema; the contract test enforces the rule for every manifest entry.

| Producer report | Meaning |
|---|---|
| `pass` + `complete` | Every planned output was written; the job is complete. |
| `pass` + `partial` | The listed outputs are published as partial; the job is not complete. |
| `fail`, `invalid`, `blocked`, `error` (always `partial`) | The artifact was not produced. This is not a validation verdict. |

**Publish rule for producers that write files.**

- `{out_dir}` must be absent or an empty directory. It must not equal, contain or sit inside an input. Anything else is `invalid` (exit 2). Nothing in or at `{out_dir}` is touched, but the `invalid` report is still written at an external `{report}` path that passes the checks below.
- `{report}` must be outside `{out_dir}` and must not be an input or lie inside a directory input. These checks compare filesystem identity (device and inode), not spelling. So a case variant on a case-insensitive filesystem, a symlink, or a hardlink to a file in `{out_dir}` or an input counts as the same place. An absent `{out_dir}` is created empty for the check and removed again, so a name that would alias it is caught too. A refused report path makes the verb exit 2 and write nothing at all: the reason goes to stderr only. So a producer never writes into its output once that output is frozen, and an existing artifact or input can never be overwritten. A report path is also refused when its directory cannot be created or opened as a directory (for example mode 0300, which gives `EACCES`): there is no fallback to writing by path. Error reports for malformed arguments, an unimplemented verb or a startup failure (such as a missing command manifest) go through the same identity checks, against every supplied path and the planned `{out_dir}`. If those checks fail or cannot run, nothing is written and the reason goes to stderr. This no-write rule applies only to refused report paths.
- The report describes the latest run at that path: the last writer wins. Running twice with the same report path, one after another or concurrently, is allowed, and the second run's report replaces the first. That holds even when the second run fails, say because the first already published `{out_dir}`. Callers who need to keep a result use distinct report paths.
- The verb stages its outputs in a private directory that it makes with `mkdtemp` next to `{out_dir}`. That directory is named `.<out_dir name>.mrmaliang-staging-<random>`, has mode 0700 and is on the same filesystem as `{out_dir}`. The run's writable caches and temporary files also live inside it, in `.mrmaliang-work`, which is removed before publishing: `MPLCONFIGDIR`, `XDG_CACHE_HOME` and `TMPDIR` point there for the verb and every tool it launches.
- Only a `pass` publishes, by a single `rename(2)` of the staged directory onto `{out_dir}`. POSIX replaces only an absent or empty directory there. If another run published first, the rename fails, and this run reports `error` (exit 4), removes only its own staging directory and leaves the other output untouched. There is no backup of prior content and no rollback.
- Output at a mount root is not supported. If `{out_dir}` is a mount point or on another filesystem than its parent, the rename fails with `EXDEV` or `EBUSY`, and the verb reports `invalid` with a message naming that case. Give a directory inside the mounted filesystem instead.
- The report is written only after the publish result is known. It is written atomically, as a temporary `.mrmaliang-*` file in the report's directory that is then renamed into place, with mode 0600. The report's directory is opened once, during validation and before any report is written, rejections included. Every report write, the temporary file and the rename, goes through that open directory, so replacing the directory's path later (with a symlink, say) cannot redirect the report. A previous report at that path is either kept or atomically replaced by the new report, never deleted.
- Report-write failure: if the report cannot be written, the verb records a `run.report` error and tries once more to write that `error` report. If that also fails, the reason goes to stderr. Either way the exit code is 4. When this happens after a successful publish, the published `{out_dir}` stays: it is the one case where an `error` run leaves a published output. After exit 4, consumers must not use {out_dir}; retry with a new {out_dir}.
- Permissions: the published `{out_dir}` keeps the staging mode, 0700. Files inside it follow the native defaults (the process umask).
- Signals and crashes:
  - A SIGINT before the rename removes the run's own staging directory, and nothing is published.
  - A SIGKILL before the rename leaves an orphaned `.<out_dir name>.mrmaliang-staging-*` directory with mode 0700. Later runs ignore it and publish alongside it. No run cleans it up; remove it by hand.
  - A SIGKILL after the rename leaves a valid, published `{out_dir}` together with the previous report at the report path, or no report if there was none. The report is a separate, later step, so in this window it does not describe the published output. A `.mrmaliang-*` temporary report file may also remain if the kill lands while the report is being written.
  - Nothing else is touched. Apart from a report-write failure after publishing (above), a run whose status is not `pass` publishes nothing and reports empty `outputs`.

## Reports

- **Paths.** Each `inputs[]` and `outputs[]` item has a `name` matching the manifest input name or `out_dir` for outputs. The `path` is **relative to the path passed for that argument**, with `/` separators. Use `.` for a file argument itself and a path without `.` or `..` segments for each file under a directory argument. File digests are SHA-256 of the raw bytes.
- **Directory digests.** Since 1.1, `directory_digests[]` can record a `{name, path, sha256}` entry for each declared directory input and for a producer's `out_dir`, with `path` set to `.`. The `out_dir` digest covers the same files as `outputs[]`, recursively under `out_dir`. The current invocation's `report` path is excluded both from the file lists and from every directory digest that would otherwise cover it. This also excludes an earlier report at the same destination. Other report files are ordinary files in their respective directory. Write relative file paths with forward slashes (`/`), encode them in UTF-8, and sort by those bytes in ascending order. For each file, concatenate the path length as an unsigned 8-byte big-endian integer, the UTF-8 path bytes, and the file's raw 32-byte SHA-256. Hash the combined sequence with SHA-256. An empty directory hashes the empty byte sequence.
- **Golden example.** `examples/directory-digest.json` gives the expected `outputs[]` file digests and `out_dir` aggregate for the exact checkout bytes under `examples/fixtures/directory-digest/out_dir/`.
- **Tools.** `tools` is an open map from each tool the run used or probed to its version. Each manifest entry declares its `required_tools`, and the report lists at least those. A `null` version means the probe found nothing. It does not by itself mean blocked; only `status` says that.
- **Coverage.** `check_ids` lists every check that ran, and every finding's `id` appears in it.

## Standalone inputs

- `validate-bundle` accepts the frozen directory from source preparation. `validate-manuscript` checks the Markdown and resolves its citations against that bundle. Both accept the argument names in the manifest.
- `validate-claims` accepts the raw review ledger in JSON Lines format. Rows use `finding_id`, `obligation` and `classification` or `verdict`. Supported verdicts use `explanation` and `evidence` with `source_key` and `locator`. The reviewer and validator derive obligation IDs from the manuscript.
- `validate-assets` accepts the `assets` directory containing `figures/<id>/` and `tables/<id>/`. The validators use each asset's existing `spec.json` and data files. A supplied `render.json` binds the rendered figure to the same spec, data and output digests.
- `validate-readiness` expects `manuscript.md`, `claims.jsonl`, `bundle/` and `assets/` at the project root. Supply the four preceding gate reports in `reports/validate-bundle.json`, `reports/validate-manuscript.json`, `reports/validate-claims.json` and `reports/validate-assets.json`. The readiness gate probes Pandoc on each run before accepting a prior manuscript pass. It compares each report's input digests with the current files and checks the review and citation identity. It reads recorded source attestations or resolutions from the project root when present. A readiness report placed inside the project is excluded from the project digest.
- `prepare-sources` freezes every `.md`, `.markdown`, `.txt` and `.pdf` file under `sources` (recursively, in path order, keyed `src01`, `src02`, ...) into the bundle layout that `validate-bundle` accepts. Each source records `original_path` relative to `sources`, so the same files give the same bundle bytes wherever they live. A directory with no supported file is `invalid`. If no source yields usable text the result is `fail`. If only some sources fail extraction, the result is `pass` with `delivery: partial` and a `warning` per source. A repository checkout is read as plain files: there is no commit pinning here.
- `render` expands the manuscript against `assets` (figures are drawn with matplotlib, tables come from their CSV and spec) and writes `manuscript.md`, `manuscript.html`, `manuscript.pdf` when a PDF engine is available, and the rendered `assets/figures/<id>/figure.{png,svg}`. It takes no bundle, so citations stay as their keys (no citeproc) and data figures and tables are captioned `[unaudited data]`. Content removed by the content policy makes the delivery `partial`. So does a missing or unavailable figure or table (check `render.assets`, apart from routine `render.cross-references` warnings) or a figure that failed to render. Captions follow the asset kind: conceptual figures and qualitative tables carry no data, and every other asset is a data asset. A missing PDF engine also makes it `partial` (`pass`, HTML only), and that is not `blocked`. An engine that is present but unusable is `blocked` (exit 3), with a message naming the path. That covers an unreadable or malformed `tools.json` or engine entry, a missing or non-executable file, a removed wrapper target, a changed hash, and a failed or timed-out `--version`. It also covers a `--version` that does not start with the engine's own banner (`XeTeX <version>` or `Tectonic <version>`) and a version that differs from the frozen one. The engine is probed afresh on each run. With `MRMALIANG_HOME`, render uses the engine frozen in `tools.json`. That record must hold `pdf_engine` either as an explicit `null`, meaning none, or as a valid entry. A record without it is `blocked`. `network: false` means that MrMaLiang itself makes no network calls and launches its known tools (Pandoc, Tectonic, XeTeX) with egress pointed at a dead proxy. This is verified for the pinned versions below. It is not an OS-level sandbox: a proxy-unaware or replaced tool on `PATH` could still open sockets or resolve names. Hard egress enforcement belongs to the execution environment (the Orca or MalaClaw runner), not the CLI. In standalone producers, every proxy variable (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `FTP_PROXY` and their lowercase forms) points at a loopback port where nothing listens (`127.0.0.1:9`), and `NO_PROXY` is cleared. This applies to every tool the producer launches. Tectonic runs with `--only-cached` against its existing bundle cache. That cache is `TECTONIC_CACHE_DIR`, made absolute, or the platform cache directory. Tectonic 0.17 still checks the remote bundle digest when its cached digest is absent or stale. That request goes to the dead proxy and fails, and the network is never reached. With a stale but populated cache, Tectonic then renders from the cache and the PDF is produced. With an empty cache it cannot render, and the run is `blocked`. CI checks this with real Pandoc 3.14 and Tectonic 0.17 for an empty, a stale and a fresh cache (`scripts/offline_render_check.py`). A recording loopback proxy stands in as the caller's proxy and receives no request in any case. A fourth run points the offline proxy at a recorder and shows that the stale-digest `CONNECT` lands there. Give render a pre-provisioned, writable Tectonic cache: Tectonic may complete format files inside it. With no cache at all, the run is `blocked`, naming the cache path. Without it, render looks for `xelatex`, then `tectonic`, on `PATH`. `tools` lists the engine with its version, or both engine names as `null` when none was found. Pandoc failing mid-run is `blocked`, and Pandoc exiting cleanly without writing the HTML is `fail`. Figures are drawn reproducibly (fixed SVG ids, no SVG date), and TeX runs with `SOURCE_DATE_EPOCH=0`.
- `doctor` probes the tools required by the implemented gates. Standalone Pandoc uses `PATH` by default. To use a frozen `tools.json`, set `MRMALIANG_HOME` to the directory holding it. The record and executable are checked afresh on each invocation.

## Determinism

The same input digests, tool versions and `schema_version` give the same `status` and `findings`. The report has no run-specific fields such as timestamps or IDs. Validators make no model calls. All current manifest entries declare `network: false`.

## Versioning

`validators.json` and each report carry `schema_version` as `MAJOR.MINOR`, starting at `1.0`.

- **Consumers ignore unknown fields within a known major version, and reject an unknown major version.** Objects are open to unknown properties at the top level of the manifest, its entries and inputs, and the report with its findings, inputs and outputs. So a 1.1 report validates against the 1.0 schema (the test checks this).
- A minor bump may only add: an optional field, a manifest entry, a check id or a finding id.
- A major bump is needed to remove or rename a field or a validator name, make a field required, change a type, change an enum (including `status`), or change `exit_codes`.
- Setting `implemented: true` on an entry, or changing its `timeout_seconds` or `required_tools`, is a manifest change. Consumers pick it up when they move their pin.

## Consumer notes: deltas from MalaClaw PR #9

MalaClaw PR #9 was written against an earlier draft. To consume this contract, it needs these changes:

1. **Dotted names** `mrmaliang.<verb>` (for example `mrmaliang.validate-manuscript`) replace the provisional `mrmaliang.sources.check`, `mrmaliang.citations.validate`, `mrmaliang.manuscript.render` and `mrmaliang.readiness.validate`.
2. **Structured `inputs`** (`[{name, kind}]`) replace `input_paths`. MalaClaw maps its artifact ids to input names.
3. **Placeholder substitution in `command`** (`{name}`, `{out_dir}`, `{report}`) replaces a fixed `--json --out <report>` convention.
4. **Honour `implemented: false`**: refuse to plan or run such an entry, and say so in `plan`.
5. Read `exit_codes` from the top level of the pinned manifest instead of defining it in MalaClaw. Read the contract as data from a directory, and never import mrmaliang to do so.
