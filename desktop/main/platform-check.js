// Pure function so it can be unit-tested with mocked platform/release
// strings, per tasks.md 5.5 ("run the check function against a
// mocked/lowered version string") without needing an actual older Windows
// machine. AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
// requires Windows 10 build 20348 or later (design.md).
const MIN_WINDOWS_BUILD = 20348;

function checkPlatformSupported(platform, release) {
  if (platform !== 'win32') {
    return { supported: false, reason: `sistema operacional não suportado: ${platform}` };
  }

  const build = Number(String(release).split('.')[2]);
  if (!Number.isFinite(build) || build < MIN_WINDOWS_BUILD) {
    return {
      supported: false,
      reason: `A versão do Windows (build ${release}) não suporta captura de áudio com exclusão de processo (requer build ${MIN_WINDOWS_BUILD}+).`,
    };
  }

  return { supported: true, reason: null };
}

module.exports = { checkPlatformSupported, MIN_WINDOWS_BUILD };
