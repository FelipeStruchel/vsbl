#include "process_enum.h"

#include <tlhelp32.h>

#include <algorithm>
#include <cctype>
#include <unordered_map>

namespace {

std::string ToLowerUtf8(const wchar_t* wide) {
  const int len = WideCharToMultiByte(CP_UTF8, 0, wide, -1, nullptr, 0, nullptr, nullptr);
  std::string out;
  if (len <= 0) {
    return out;
  }
  out.resize(static_cast<size_t>(len) - 1);  // exclude the null terminator
  WideCharToMultiByte(CP_UTF8, 0, wide, -1, out.empty() ? nullptr : &out[0], len, nullptr, nullptr);
  std::transform(out.begin(), out.end(), out.begin(),
                 [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  return out;
}

// Priority order: first match wins as the pre-selected default (Discord).
const std::vector<std::string>& CommsAppOrder() {
  static const std::vector<std::string> kOrder = {"discord.exe", "teams.exe", "zoom.exe", "slack.exe"};
  return kOrder;
}

}  // namespace

std::vector<ProcessInfo> EnumerateProcesses() {
  std::vector<ProcessInfo> result;

  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE) {
    return result;
  }

  PROCESSENTRY32W entry;
  entry.dwSize = sizeof(entry);
  if (Process32FirstW(snapshot, &entry)) {
    do {
      ProcessInfo info;
      info.pid = entry.th32ProcessID;
      info.parentPid = entry.th32ParentProcessID;
      info.exeName = ToLowerUtf8(entry.szExeFile);
      result.push_back(std::move(info));
    } while (Process32NextW(snapshot, &entry));
  }

  CloseHandle(snapshot);
  return result;
}

bool ProcessExists(DWORD pid) {
  if (pid == 0) {
    return false;
  }
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (process == nullptr) {
    return false;
  }
  DWORD exitCode = 0;
  const bool gotExitCode = GetExitCodeProcess(process, &exitCode) != 0;
  CloseHandle(process);
  return gotExitCode && exitCode == STILL_ACTIVE;
}

std::vector<CommsAppMatch> FindCommsApps() {
  const std::vector<ProcessInfo> processes = EnumerateProcesses();

  std::unordered_map<DWORD, DWORD> parentByPid;
  for (const auto& p : processes) {
    parentByPid[p.pid] = p.parentPid;
  }

  std::vector<CommsAppMatch> matches;
  for (const std::string& target : CommsAppOrder()) {
    std::vector<DWORD> pidsForApp;
    for (const auto& p : processes) {
      if (p.exeName == target) {
        pidsForApp.push_back(p.pid);
      }
    }
    if (pidsForApp.empty()) {
      continue;
    }

    DWORD rootPid = pidsForApp.front();
    for (DWORD pid : pidsForApp) {
      const DWORD parentPid = parentByPid.count(pid) ? parentByPid[pid] : 0;
      const bool parentIsSameApp =
          std::find(pidsForApp.begin(), pidsForApp.end(), parentPid) != pidsForApp.end();
      if (!parentIsSameApp) {
        rootPid = pid;
        break;
      }
    }

    matches.push_back(CommsAppMatch{target, rootPid});
  }

  return matches;
}
