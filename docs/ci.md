# CI

What gates a PR into `main`, how to read a red check, and why the binary job is
shaped the way it is. Workflows live in `.github/workflows/`.

## Merge rules on `main`

Required status checks (branch must be up to date with `main`):

| check                                  | what it is                                      |
| -------------------------------------- | ----------------------------------------------- |
| `CI OK`                                | aggregate of the `Build` workflow (below)       |
| `Deno dependency audit (deno.lock)`    | `deno audit --level=high`, `security-audit.yml` |
| `Socket Security: Project Report`      | Socket app, dependency risk                     |
| `Socket Security: Pull Request Alerts` | Socket app, new-dependency alerts               |

Plus:

- A code-scanning rule: CodeQL errors or high-or-higher security alerts block
  the merge.
- Squash only, linear history, one code-owner approval after the last push, all
  review threads resolved. Copilot reviews every push, drafts included.
- A new advisory against a locked package turns the deno audit red on every open
  PR at once.

## `CI OK`

`CI OK` needs `build-binaries`, `checks` and `test`, and fails if any of them
failed or was cancelled. Its own log is a bare `exit 1`: read the red job next
to it.

- **Checks / Lint**: `nix flake check` (deno lint, treefmt).
- **Checks / Audit**: `cargo audit` via `nix run ..#audit`. Not a required check
  by name, but it gates through `CI OK`.
- **Checks / Conflict markers.**
- **TypeScript Tests**: `deno task test`, plus a drift check on the vendored
  modern-web-guidance skill.
- **Binary <arch>**: the build, see below.

False reds:

- A second `Build` run on the same ref cancels the first (`cancel-in-progress`).
  The cancelled run's `CI OK` reports failure until the new run posts. Check
  `gh run list --branch <branch>` for an in-progress run before treating it as
  real.
- A job that never gets a runner ends `cancelled` with zero steps and fails
  `CI OK` with no second run coming. `gh run rerun <id> --failed` clears it.

## Binary builds and labels

- x86_64-linux builds on every PR. `binary:aarch64-linux` and
  `binary:aarch64-darwin` add those architectures; `binary:all` builds all
  three.
- `Build` also triggers on `labeled`, so adding a label starts a new run and
  cancels the running one (see false reds above).
- `#[cfg(target_os = "macos")]` code only compiles in the aarch64-darwin job.
  Label the PR when it touches macOS code.
- A merge into `main` builds all three architectures. The `installer-build`
  label additionally triggers an installer snapshot build.

## Rust tests in CI

Every binary job runs only two integration tests:

```
cargo test --release --test serialize_fixtures --test bundled_icons
```

then fails if `src/services/fixtures/` changed. Unit tests in `src-tauri/src`
and clippy do not run in CI; run them locally.

## Disk on Depot runners

- **`--release` is deliberate.** A dev-profile test before the release bundle
  built the dependency tree twice; the restored Rust cache reached ~60 GB and
  ran x86 runners out of disk. One profile keeps it near 16 GB, at the cost of a
  slower job.
- **Bump `prefix-key` when the target tree shrinks.** `Swatinem/rust-cache`'s
  key only hashes lockfiles, manifests and rustc, so an old, larger cache entry
  is restored forever otherwise. The first run after a bump builds cold.
- **The x86 pool mixes disk sizes** (128 GB and 146 GB under one label). An
  intermittent ENOSPC that matches nothing in the diff is usually the runner
  draw: capture `df -h /` before suspecting the change, and never size a build
  to the roomy class. ARM images start with more headroom.
- Depot intercepts the Actions cache API, so `gh cache list` shows none of the
  Rust cache entries.
