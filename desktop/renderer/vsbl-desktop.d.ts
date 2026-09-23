// desktop/renderer/vsbl-desktop.d.ts
import type { JSX as ReactJSX } from "react";

export {};

declare global {
  // @types/react 19 moved the JSX namespace to React.JSX (module-scoped) to
  // fix declaration-merging issues -- this repo's components still use the
  // bare `JSX.Element` return-type convention, so restore a global `JSX`
  // namespace here rather than importing `JSX`/`React` into every component.
  namespace JSX {
    interface Element extends ReactJSX.Element {}
  }
  interface DesktopSource {
    id: string;
    name: string;
    thumbnailDataUrl: string | null;
  }
  interface CommsApp {
    pid: number;
    exeName: string;
  }
  interface PlatformCheckResult {
    supported: boolean;
    reason: string | null;
  }
  interface DesktopPrefs {
    qualityId?: string;
    fps?: number;
    excludePid?: number | null;
    alwaysOnTop?: boolean;
    username?: string;
  }
  interface Window {
    vsblDesktop: {
      listSources(): Promise<DesktopSource[]>;
      listCommsApps(): Promise<CommsApp[]>;
      checkPlatformSupported(): Promise<PlatformCheckResult>;
      getSessionToken(): Promise<string>;
      getPrefs(): Promise<DesktopPrefs>;
      setPrefs(patch: DesktopPrefs): Promise<DesktopPrefs>;
      notifyPhaseChanged(phase: string): void;
      onStopHotkey(cb: () => void): () => void;
      onDeepLinkRoom(cb: (slug: string) => void): () => void;
      onUpdateReady(cb: () => void): () => void;
      installUpdate(): void;
      setAlwaysOnTop(value: boolean): Promise<boolean>;
      startAudioCapture(pid: number, exclude: boolean): void;
      stopAudioCapture(): void;
      onAudioEvent(
        cb: (samples: Float32Array | null, frameCountOrError: number | string, sentAtMs: number) => void,
      ): () => void;
      saveFile(path: string, arrayBuffer: ArrayBuffer): Promise<boolean>;
      copyToClipboard(text: string): void;
      /** Added by Task 14. */
      setWindowMode(mode: "setup" | "compact" | "expanded"): Promise<{ width: number; height: number }>;
      /** Added by Task 14 -- fires on the main process's minimize/restore/hide/show. */
      onVisibilityChange(cb: (visible: boolean) => void): () => void;
      // Harness-only IPC -- unused by production code, kept here so
      // Task 21/22's harness shim typechecks too.
      onTestRun(cb: (params: unknown) => void): void;
      onLatencyRun(cb: (params: unknown) => void): void;
      onVerifyRun(cb: () => void): void;
      reportTestDone(info: unknown): void;
      reportTestError(message: string): void;
      reportPickerCancelled(): void;
      reportPickerConfirmed(selection: unknown): void;
      reportShareStarted(info: unknown): void;
      reportShareFailed(message: string): void;
    };
  }
}
