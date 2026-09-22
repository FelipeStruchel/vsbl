import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// @testing-library/react's own auto-cleanup only registers when it finds a
// global `afterEach` (see its dist/index.js); this project doesn't turn on
// vitest's `test.globals`, so wire it up explicitly -- otherwise each
// render() in a later test leaks the previous test's DOM into the
// document, breaking any query that expects a single match (e.g. a role
// that appears in more than one of this file's components).
afterEach(() => {
  cleanup();
});
