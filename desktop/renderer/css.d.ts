// desktop/renderer/css.d.ts
//
// Side-effect CSS imports (e.g. `import "./app.css";` in main.tsx) have no
// runtime meaning to tsc -- esbuild's `.css` loader handles them at bundle
// time -- but tsc still needs a module declaration to resolve the specifier.
//
// This has to live in its own file with no top-level import/export: a
// `declare module "*.css" { ... }` written inside a file that is itself a
// module (has top-level import/export, like vsbl-desktop.d.ts) is parsed as
// a *module augmentation* of an existing module named "*.css", not as a
// fresh ambient module declaration -- so it silently fails to match
// anything and tsc still reports TS2882 for the side-effect import.
declare module "*.css" {}
