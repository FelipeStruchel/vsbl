/// AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE requires Windows build 20348+.
pub const MIN_WINDOWS_BUILD: u32 = 20348;

pub fn check_platform_supported(build: u32) -> Result<(), String> {
    if build < MIN_WINDOWS_BUILD {
        return Err(format!(
            "A versão do Windows (build {build}) não suporta captura de áudio com exclusão de processo (requer build {MIN_WINDOWS_BUILD}+)."
        ));
    }
    Ok(())
}

/// Windows build number (`RtlGetVersion`, unaffected by manifest compatibility shims), `None` elsewhere.
#[cfg(windows)]
pub fn windows_build() -> Option<u32> {
    #[repr(C)]
    struct OsVersionInfoW {
        size: u32,
        major: u32,
        minor: u32,
        build: u32,
        platform: u32,
        csd: [u16; 128],
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(info: *mut OsVersionInfoW) -> i32;
    }
    let mut info = OsVersionInfoW { size: std::mem::size_of::<OsVersionInfoW>() as u32, major: 0, minor: 0, build: 0, platform: 0, csd: [0; 128] };
    // SAFETY: documented ntdll export; `info` is a correctly sized, initialised OSVERSIONINFOW.
    (unsafe { RtlGetVersion(&mut info) } >= 0).then_some(info.build)
}

/// `check_platform_supported` against the running system (always `Ok` where the build is unknown).
pub fn ensure_platform_supported() -> Result<(), String> {
    #[cfg(windows)]
    if let Some(b) = windows_build() {
        return check_platform_supported(b);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_old_build() {
        let e = check_platform_supported(20347).unwrap_err();
        assert!(e.contains("build 20347") && e.contains("20348+"));
    }

    #[test]
    fn accepts_min_build() {
        assert!(check_platform_supported(20348).is_ok());
        assert!(check_platform_supported(22631).is_ok());
    }
}
