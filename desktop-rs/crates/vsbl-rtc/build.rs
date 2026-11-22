// The libwebrtc engine links Google's prebuilt webrtc.lib, compiled against a VS2022 17.x MSVC STL; its
// vectorised `__std_find_trivial_N` & co. do not exist in VS2019's static STL. The ONE copy of the plain-C
// replacements lives in desktop-rs/native/ and is shared with spikes/rtc-libwebrtc.
fn main() {
    #[cfg(feature = "libwebrtc")]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        cc::Build::new().file("../../native/std_find_trivial.c").compile("std_find_trivial");
        println!("cargo:rerun-if-changed=../../native/std_find_trivial.c");
    }
}
