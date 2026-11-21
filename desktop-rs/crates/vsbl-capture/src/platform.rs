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
