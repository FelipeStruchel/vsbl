// desktop/renderer/state/useAppState.ts
import { useSyncExternalStore } from "react";
import type { Store, AppState } from "./store.js";

export function useAppState(store: Store): AppState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
