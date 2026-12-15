---
name: bump-client-ref
description: Bump the pinned gnosis_vpn-client rev in src-tauri/Cargo.toml and fix everything that breaks — Rust call sites, serialize_fixtures.rs, TypeScript Zod schemas, and (occasionally) the nix toolchain. Use when asked to update/bump the gnosis_vpn-client dependency, ref, or rev, or when gnosis_vpn-client gets new commits that gnosis_vpn-app should pick up.
---

# Bump the gnosis_vpn-client ref

`src-tauri/Cargo.toml` names the client line to follow for `gnosis_vpn-ipc` (the
socket protocol crate) and the macOS-only `gnosis_vpn-lib` (for `app_nap`)
(`{ git = …, branch = "main" }`, see `docs/branch-strategy.md`); the exact
commit is pinned by `src-tauri/Cargo.lock`. There is no automation for doing
this locally (`renovate.json` explicitly disables auto-bumping this dependency —
manual bumps are expected); `.github/workflows/bump-version.yaml` does the
equivalent in CI, and is the ground truth for the exact commands below. This
skill is the manual/local walkthrough, plus the failure modes that workflow
doesn't have to handle interactively.

## 1. Find the target rev and diff the API

Find the sibling client checkout (usually `../gnosis_vpn-client` next to this
repo) and the current pinned rev:

```bash
grep -A2 'name = "gnosis_vpn-ipc"' src-tauri/Cargo.lock   # current rev (after the #)
cd ../gnosis_vpn-client && git rev-parse HEAD   # target rev (or whatever ref you were asked to bump to)
```

Diff the protocol crate between the two revs — this tells you exactly what needs
fixing before you touch anything:

```bash
git log --oneline <old-rev>..<new-rev> -- gnosis_vpn-ipc
git diff <old-rev>..<new-rev> -- gnosis_vpn-ipc
```

`gnosis_vpn-ipc/tests/wire.rs` holds golden JSON for the wire format; a change
there is a change the Zod schemas must follow.

Read every hunk that touches a `pub struct`/`pub enum`/`pub fn` signature.

**No-op check first.** Client PRs are squash-merged, so the merged sha differs
from the branch sha you pinned while the tree is often identical. Compare tree
shas, not GitHub's compare view (it diffs from the merge base and lists files
that did not change):

```bash
gh api repos/gnosis/gnosis_vpn-client/commits/<sha> -q .commit.tree.sha   # for both revs
```

Identical trees → only rewrite the `#<sha>` of the `source = "git+…"` lines in
`Cargo.lock` (ipc and lib share one source), skip steps 2–5 and `--recursive`,
and go to step 8.

**Missing UI data? Check the pin first.** Status passes through the
`gnosis_vpn-ipc` Rust types, so a pinned rev without a new field drops it
silently: no error, the UI just never shows it.

## 2. Find every place the app touches the changed types

```bash
grep -rn "gnosis_vpn_ipc\|gnosis_vpn_lib" src-tauri/src
```

As of writing this touches: `commands.rs` (Tauri commands), `types.rs` (the few
responses the app reshapes, e.g. `BalanceResponse`), `icons.rs`, `lib.rs`, and
`platform/macos.rs` (`gnosis_vpn-lib`). Also check:

- `src-tauri/tests/serialize_fixtures.rs` — hand-constructs ipc types (may build
  the _same_ type more than once — e.g. once for a `RunMode` fixture, again for
  a `BalanceResponse` fixture; fix every literal, not just the first).
- `src/services/vpnService.ts` and `src/stores/settingsStore.ts` — Zod schemas
  that hand-mirror the ipc crate's serde output.
- `src/utils/*.test.ts` — hand-built fixture objects typed against the
  `vpnService.ts` schemas (TypeScript will flag these with a clear "missing
  properties" error once the schema changes).

## 3. Move the lockfile pin

`Cargo.toml` stays as it is (`branch = "main"`); only `Cargo.lock` moves. The
rev must be reachable from that branch — for a client PR that is not merged yet,
cargo still resolves it as long as the commit is pushed.

```bash
cd src-tauri
nix develop ..# --command cargo update -p gnosis_vpn-ipc --precise <new-rev>   # moves gnosis_vpn-lib too: one git source
```

`cargo update -p gnosis_vpn-ipc` without `--precise` floats every `branch` git
dependency the macOS lib pulls in, and so does `--precise` for the hoprnet
crates (`branch = "master"`): compare the hoprnet and edge-client revs against
the client's own lock at that commit and pin them back when they differ,
otherwise the app builds against a different hoprnet than the daemon it talks
to:

```bash
git -C ../../gnosis_vpn-client show <new-rev>:Cargo.lock | grep -o 'hoprnet?branch=master#[0-9a-f]*' | sort -u
grep -o 'hoprnet?branch=master#[0-9a-f]*' Cargo.lock | sort -u
nix develop ..# --command cargo update -p hopr-lib --precise <client's hoprnet sha>   # one --precise moves every crate of that git source
```

When the resolution fails because the new rev transitively needs a newer version
of something shared (e.g. `tokio`), add `--recursive` — a bare
`cargo update -p gnosis_vpn-ipc` leaves every other already-locked dependency
alone, so it can fail instead of bumping it:

```
error: failed to select a version for `tokio`.
    ... required by package `edgli ... which satisfies git dependency `edgli` of gnosis_vpn-lib ...
versions that meet the requirements `^1.53.1` are: 1.53.1
previously selected package `tokio v1.52.3` ... locked to 1.52.3
```

`--recursive` avoids this by letting cargo freely re-resolve the whole subtree,
which also prunes any now-orphaned entries (e.g. a stale `base64` version)
instead of leaving them behind. Re-check the hoprnet pin afterwards.

Expect a _large_ lockfile diff when the client pulls in hoprnet/edge-client
bumps (dozens of transitive crates) — that's normal, not a mistake. Don't try to
hand-minimize it.

## 4. Fix compile breaks

`nix develop --command cargo build --manifest-path src-tauri/Cargo.toml` and
work through the errors. Recurring pattern: when a lib struct grows past
clippy's `large_enum_variant` threshold, the lib boxes the field (`Option<T>` →
`Option<Box<T>>`). Fixes needed at every call site:

```rust
// old: field.map(Into::into)
// new: field.map(|b| (*b).into())          // deref before converting
```

If the app's own sanitized type in `types.rs` mirrors that field 1:1 (or you're
adding the lib's new fields to the sanitized type — see below), it will likely
trip the _same_ lint once it grows, since `cargo clippy` runs the same check on
this crate. Mirror the lib's fix: box the sanitized field too (`Option<T>` →
`Option<Box<T>>`), not just the lib-facing one.

If an ipc struct gained fields that `types.rs` re-exposes, keep the ipc value
types: `ipc::Balance` already serializes as a wei decimal string that JS
`BigInt()` parses, and counts stay plain integers.

## 5. Regenerate fixtures and fix the TS side

```bash
nix develop --command cargo test --test serialize_fixtures --manifest-path src-tauri/Cargo.toml
```

This overwrites `src/services/fixtures/*.json` from real Rust serde output —
`git diff --stat src/services/fixtures/` should show changes _only_ for fixtures
touching the type(s) you changed. Then:

```bash
nix develop --command deno task test   # tsc --noEmit && vitest run
```

`tsc` will point at every Zod schema and hand-built TS fixture that needs the
new/changed fields. Mirror the same convention as step 4: wei amounts as
`BigIntStringSchema`, counts as `z.number()` (see `CapacitySchema` in
`vpnService.ts` for precedent).

After a wire change, `.claude/skills/run-gnosis-vpn-app/fixture.json` must still
parse (`src/services/skillFixture.test.ts` checks it against the Zod schemas).
Update it and the `shim.js` invoke stubs in the same commit.

## 6. Check the protocol version

The app no longer gates on the service's version: every request carries
`ipc::PROTOCOL_VERSION`, and a service on another protocol answers
`protocol_mismatch`, which restarts initialization. A bump that raises
`PROTOCOL_VERSION` only works against services that speak the new protocol.

## 7. Toolchain: watch for an MSRV bump

If `cargo build` instead fails with:

```
error: rustc 1.94.1 is not supported by the following packages:
  hopr-... requires rustc 1.97
```

the new dependency tree needs a newer compiler than this repo's `flake.lock`
provides (the devShell gets `rustc`/`cargo` from nixpkgs directly — there's no
`rust-toolchain.toml` here, unlike `gnosis_vpn-client`). This is a
whole-devShell change (every package pulled from nixpkgs moves, not just rustc)
— **check with the user before doing it**, then:

```bash
nix flake lock --update-input nixpkgs
nix develop --command rustc --version   # confirm it's high enough now
```

Watch `nix fmt` afterwards for unrelated formatter-version churn (a newer
nixpkgs can ship a newer `deno`, which may reflow files nothing here touched,
e.g. `index.html`'s inline `<style>` indentation). Check `git diff --stat` after
formatting and `git checkout -- <file>` anything unrelated to this bump.

## 8. Final verification

Every bump, the lock-line-only one included, passes
`cargo test --locked --test serialize_fixtures`: `cargo build` never compiles
`tests/`, so a field the new rev dropped only breaks there.

```bash
nix develop --command cargo test --locked --manifest-path src-tauri/Cargo.toml   # full suite, serialize_fixtures included
nix develop --command cargo clippy --manifest-path src-tauri/Cargo.toml
nix develop --command deno task test
nix fmt
git diff --stat   # sanity-check the file list matches what you touched
```

Manual smoke test (optional but recommended for anything touching the
Tauri↔client socket protocol): build and install the `.deb` per `README.md`'s
"Install the locally-built `.deb` (Linux)" section, and drive the code path your
change actually touches (e.g. the PreparingSafe/onboarding flow for a
`BalanceRecommendation` change) against a real client daemon.

## 9. Commit

One commit is usually right:
`chore(deps): bump gnosis_vpn-client to <short-sha> (<version>)`, body noting
what broke and how it was fixed (see `git log --grep "bump gnosis_vpn-client"`
for precedent). If you fix an unrelated pre-existing bug you tripped over while
running the full test suite (it happens — stale tests don't always get updated
when a hardcoded constant changes elsewhere), call it out explicitly in the
commit body as a separate concern from the rev bump itself.

After merging `main` into a stacked PR, re-check
`grep -A2 'name = "gnosis_vpn-ipc"' src-tauri/Cargo.lock`: a merge without
conflict can keep the stack's older pin.
