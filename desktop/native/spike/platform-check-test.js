// Task 5.5 verification: exercises checkPlatformSupported() against
// mocked/lowered platform+release strings. Pure JS, no Electron/Windows
// needed -- runs anywhere with plain `node`.
const { checkPlatformSupported, MIN_WINDOWS_BUILD } = require('../../main/platform-check');

const cases = [
  ['win32', '10.0.19041', false], // below MIN_WINDOWS_BUILD
  ['win32', '10.0.20347', false], // one below the boundary
  ['win32', '10.0.20348', true], // exact boundary
  ['win32', '10.0.26200', true], // this dev machine's actual build
  ['darwin', '23.1.0', false], // right platform check must also fail non-Windows
  ['linux', '6.6.87.2', false],
  ['win32', 'not-a-version', false], // malformed release string must not crash or false-positive
];

let failures = 0;
for (const [platform, release, expectedSupported] of cases) {
  const result = checkPlatformSupported(platform, release);
  const pass = result.supported === expectedSupported;
  console.log(
    `${pass ? 'PASS' : 'FAIL'} platform=${platform} release=${release} -> supported=${result.supported}` +
      (result.reason ? ` reason="${result.reason}"` : '')
  );
  if (!pass) failures += 1;
}

console.log(`MIN_WINDOWS_BUILD=${MIN_WINDOWS_BUILD}`);
if (failures > 0) {
  console.error(`${failures} case(s) failed`);
  process.exit(1);
}
console.log('ALL_OK');
