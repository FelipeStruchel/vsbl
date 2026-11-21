# desktop-rs

Native Rust rewrite of the vsbl desktop host (no Chromium). See
`docs/superpowers/specs/2026-11-19-native-rust-desktop-design.md`.

Crates: `vsbl-capture`, `vsbl-signaling`, `vsbl-rtc`, `vsbl-core` (under `crates/`).
Windows-only code is gated with `#[cfg(windows)]`, so everything builds and tests on Linux/WSL too.

## Build

- WSL: `cargo test --workspace`
- Windows (from WSL): `scripts/win-build.sh test --workspace` — copies the tree (without
  `target/`) to `/mnt/c/Users/<user>/vsbl-build/desktop-rs/` (never UNC) and runs cargo via `cmd.exe`.
  Requires rustup (MSVC host) and VS Build Tools on Windows.
