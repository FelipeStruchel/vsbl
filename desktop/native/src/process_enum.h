#pragma once

#include <windows.h>

#include <cstdint>
#include <string>
#include <vector>

struct ProcessInfo {
  DWORD pid;
  DWORD parentPid;
  std::string exeName;  // lowercase, filename only (no path)
};

struct CommsAppMatch {
  std::string exeName;
  DWORD pid;  // root of the process tree for this app (see FindCommsApps)
};

// Snapshots currently running processes via CreateToolhelp32Snapshot.
// Returns an empty vector on failure.
std::vector<ProcessInfo> EnumerateProcesses();

// True if `pid` names a currently running (not exited/zombie) process.
// AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE does not
// validate this itself -- activating against a dead or never-existed PID
// still succeeds and silently captures *everything*, unexcluded, rather
// than failing. Callers must check liveness themselves before activating.
bool ProcessExists(DWORD pid);

// Matches running processes against the known communication-app executable
// names, in priority order (Discord first). For an app with multiple
// processes (e.g. an Electron app's renderer/GPU/utility helpers), returns
// the root of that app's process tree -- the one whose parent process is not
// itself an instance of the same app -- since that is the PID
// AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE must target
// to exclude the whole app's audio, helpers included.
std::vector<CommsAppMatch> FindCommsApps();
