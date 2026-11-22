// libwebrtc's prebuilt webrtc.lib was compiled against a VS2022 (17.x) MSVC STL; its vectorised
// std::find/std::ranges::find helpers (`__std_find_trivial_N`) live in the STL's static support lib,
// which VS2019 14.29 does not have. Provide plain-C replacements (semantically identical, unvectorised).
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        cc::Build::new().file("../../native/std_find_trivial.c").compile("std_find_trivial");
        println!("cargo:rerun-if-changed=../../native/std_find_trivial.c");
    }
}
