// Shared by the `build.rs` of vsbl-rtc and spikes/rtc-libwebrtc (`include!`d, needs the `cc` build-dependency).
//
// Google's prebuilt webrtc.lib was compiled against the MSVC STL of VS2022 17.14 and references vectorised
// helpers (`__std_find_trivial_N`, `__std_search_N`, ...) that older static STLs (VS2019 14.29, early 17.x)
// do not export. `std_find_trivial.c` provides scalar replacements. On a toolchain whose STL already exports
// them the replacements must NOT be built: duplicate definitions risk LNK2005 or silently shadow the
// vectorised originals.
//
// Decision (first match wins):
//   1. env `VSBL_STL_STUBS=1|0` forces the stubs on / off;
//   2. probe: compile a tiny C++ file that only builds when `_MSVC_STL_UPDATE >= 202503L` (the STL shipped
//      with VS2022 17.14, the one webrtc.lib was built against; VS2019 16.11 reports 202105L);
//   3. probe fails (old STL, or no usable C++ compiler) -> build the stubs.
// Verified on VS2019 14.29 only (stubs ON). NOT verified on VS2022 17.14: the 202503 threshold is taken from
// microsoft/STL's yvals_core.h from memory; if a 17.14 box still links without the stubs but this picks them
// (or vice versa), force it with VSBL_STL_STUBS.
const STL_UPDATE_WITH_HELPERS: &str = "202503L";

fn stl_has_helpers() -> bool {
    println!("cargo:rerun-if-env-changed=VSBL_STL_STUBS");
    match std::env::var("VSBL_STL_STUBS").as_deref() {
        Ok("1") => return false,
        Ok("0") => return true,
        _ => {}
    }
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR"));
    let probe = out.join("vsbl_stl_probe.cpp");
    let src = format!(
        "#include <yvals_core.h>\n\
         #if !defined(_MSVC_STL_UPDATE) || _MSVC_STL_UPDATE < {STL_UPDATE_WITH_HELPERS}\n\
         #error MSVC STL older than VS2022 17.14: __std_* helpers missing\n\
         #endif\n\
         int vsbl_stl_probe(void) {{ return 0; }}\n"
    );
    if std::fs::write(&probe, src).is_err() {
        return false;
    }
    // `cargo_metadata(false)`: probing must not add link directives. The result is also not needed as a lib.
    cc::Build::new().cpp(true).file(&probe).cargo_metadata(false).try_compile("vsbl_stl_probe").is_ok()
}

fn build_stl_stubs_if_needed(c_file: &str) {
    println!("cargo:rerun-if-changed={c_file}");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    if stl_has_helpers() {
        println!("cargo:warning=vsbl: MSVC STL >= 17.14 detected, not building native/std_find_trivial.c");
        return;
    }
    cc::Build::new().file(c_file).compile("std_find_trivial");
}
