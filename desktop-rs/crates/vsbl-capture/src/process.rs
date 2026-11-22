#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessInfo {
    pub pid: u32,
    pub parent_pid: u32,
    /// lowercase, filename only (no path)
    pub exe_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommsAppMatch {
    pub exe_name: String,
    /// root of the app's process tree
    pub pid: u32,
}

/// Priority order: first match is the pre-selected default (Discord).
const COMMS_APP_ORDER: [&str; 4] = ["discord.exe", "teams.exe", "zoom.exe", "slack.exe"];

/// Matches processes against known comms apps in priority order. For multi-process apps
/// returns the root of the tree (first process whose parent is not the same app).
pub fn find_comms_apps(procs: &[ProcessInfo]) -> Vec<CommsAppMatch> {
    let mut out = Vec::new();
    for target in COMMS_APP_ORDER {
        let pids: Vec<&ProcessInfo> = procs.iter().filter(|p| p.exe_name == target).collect();
        let Some(first) = pids.first() else { continue };
        let root = pids
            .iter()
            .find(|p| !pids.iter().any(|q| q.pid == p.parent_pid))
            .unwrap_or(first);
        out.push(CommsAppMatch { exe_name: target.to_string(), pid: root.pid });
    }
    out
}

#[cfg(windows)]
pub fn enumerate_processes() -> Vec<ProcessInfo> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let mut result = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return result;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                result.push(ProcessInfo {
                    pid: entry.th32ProcessID,
                    parent_pid: entry.th32ParentProcessID,
                    exe_name: String::from_utf16_lossy(&entry.szExeFile[..len]).to_lowercase(),
                });
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    result
}

/// True if `pid` is a currently running (not exited/zombie) process.
#[cfg(windows)]
pub fn process_exists(pid: u32) -> bool {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    const STILL_ACTIVE: u32 = 259;

    if pid == 0 {
        return false;
    }
    unsafe {
        let h = match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(h) => h,
            // An elevated / protected process (e.g. an admin Discord) refuses the handle but is very much
            // alive: reporting it dead would abort exclude-mode audio with a false DeadPid.
            Err(e) => return e.code() == windows::core::HRESULT::from_win32(5), // ERROR_ACCESS_DENIED
        };
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code).is_ok();
        let _ = CloseHandle(h);
        ok && code == STILL_ACTIVE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, parent_pid: u32, exe: &str) -> ProcessInfo {
        ProcessInfo { pid, parent_pid, exe_name: exe.to_string() }
    }

    #[test]
    fn returns_only_root_of_discord_tree() {
        let procs = vec![
            p(4, 0, "system"),
            p(10, 4, "explorer.exe"),
            p(21, 20, "discord.exe"),
            p(22, 20, "discord.exe"),
            p(20, 10, "discord.exe"),
            p(23, 20, "discord.exe"),
            p(24, 21, "discord.exe"),
        ];
        let m = find_comms_apps(&procs);
        assert_eq!(m, vec![CommsAppMatch { exe_name: "discord.exe".into(), pid: 20 }]);
    }

    #[test]
    fn discord_has_priority() {
        let procs = vec![p(1, 0, "slack.exe"), p(2, 0, "zoom.exe"), p(3, 0, "discord.exe")];
        let m = find_comms_apps(&procs);
        let names: Vec<_> = m.iter().map(|x| x.exe_name.as_str()).collect();
        assert_eq!(names, ["discord.exe", "zoom.exe", "slack.exe"]);
    }

    #[test]
    fn empty_yields_empty() {
        assert!(find_comms_apps(&[]).is_empty());
        assert!(find_comms_apps(&[p(1, 0, "notepad.exe")]).is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn process_exists_windows() {
        assert!(process_exists(std::process::id()));
        assert!(!process_exists(u32::MAX - 3));
        // "System" (pid 4) refuses OpenProcess to a normal user (access denied) but is alive.
        assert!(process_exists(4));
        assert!(enumerate_processes().iter().any(|x| x.pid == std::process::id()));
    }
}
