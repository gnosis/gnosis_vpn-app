# Dependencies

How the npm (deno) and Rust dependencies resolve, how Renovate updates them, and
how to fix a security advisory without dragging unrelated changes along.

## Resolvers

- **deno re-resolves.** A `deno install` after any manifest edit re-resolves the
  npm graph and moves untouched caret-ranged deps to their newest in-range
  version. That is why `package.json` pins exact versions, and why a lock diff
  must be read, not trusted.
- **cargo does not.** `Cargo.lock` is authoritative; nothing moves unless asked.
- **deno ignores `package.json` `"overrides"`.** It records the block in
  `deno.lock` but never applies it. There is no in-repo way to force a
  transitive version outside its parent's range.
- The client git deps (`gnosis_vpn-lib`, `gnosis_vpn-ipc`) stay
  `branch = "main"`; `Cargo.lock` pins the commit. Bumping them is covered by
  `.claude/skills/bump-client-ref`.

## npm advisory: targeted `deno.lock` rekey

When the patched version is in range of every parent:

1. Rename the lock key `"<pkg>@<old>"` to `"<pkg>@<new>"` (peer-suffixed keys
   too). Dependency arrays reference the bare name and need no edit.
2. Swap `integrity` for the value at `registry.npmjs.org/<pkg>/<new>` →
   `.dist.integrity`.
3. Check the new version's own dependency ranges are still satisfied by the
   lock.
4. `deno install --frozen` must not want to rewrite the lock; then
   `deno audit --lock=deno.lock --level=high`.

Expect a two-line diff per package. Never use
`deno outdated --update --lockfile-only`: it floats every in-range direct dep.
Never delete an `npm` entry: deno calls the lock corrupt.

Out of range, the options are waiting for the parent to loosen its range or
`deno audit --ignore <id>`, which takes CVE ids, not GHSA ids. Before
suppressing, check whether the vulnerable code is reachable in this client-only
build.

## Renovate

Config: `renovate.json`.

- The manager for `package.json` is `deno`, not `npm` (there is no npm
  lockfile). A rule with `matchManagers: ["npm"]` alone matches nothing; use
  `["npm", "deno"]`.
- `minimumReleaseAge` gates only the version Renovate targets, never what the
  resolver picks inside a range. Exact pins are what make it hold.
- Renovate only updates declared deps. Transitive advisories in `deno.lock` are
  a manual fix (recipe above).
- `gnosis_vpn-lib` bumps are disabled; they are done by hand.
- Validate a config change in a scratch dir, never in the repo:

  ```
  cp renovate.json "$scratch" && cd "$scratch" &&
    deno run -A --node-modules-dir=false npm:renovate/renovate-config-validator
  ```

  Run in the repo, it writes Renovate's whole npm tree into `deno.lock`.

## Rust advisory (`cargo audit`)

- **Hand-edit the one `Cargo.lock` entry.** `cargo update -p <crate> --precise`
  also re-resolves unrelated wide-range edges (e.g. `syn`, `getrandom`) that a
  security fix must not touch. Run it only to learn the new version and
  checksum, restore the lock, then edit that `[[package]]`'s `version` and
  `checksum`. Expect a two-line diff.
- Verify with `cargo metadata --locked`, `nix run ..#audit` (from `src-tauri`)
  and `cargo build --locked`.
- **Semver-blocked** (the fix needs a major bump the parents don't allow): leave
  the lock alone and copy the matching ignore from `gnosis_vpn-client`'s
  `.cargo/audit.toml` into `src-tauri/.cargo/audit.toml`, with its one-line
  rationale. The app's ignore list is a subset of the client's.
- A git-pinned dep (`gnosis_vpn-lib`, edgli, hoprnet) is never
  `cargo update -p`'d; hand-edit its lock line.
