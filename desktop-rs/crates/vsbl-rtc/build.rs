// The libwebrtc engine links Google's prebuilt webrtc.lib, compiled against a VS2022 17.14 MSVC STL; its
// vectorised `__std_find_trivial_N` & co. do not exist in older static STLs (VS2019). Plain-C replacements
// live in desktop-rs/native/ (shared with spikes/rtc-libwebrtc) and are built only when the toolchain's STL
// lacks them -- see native/stl_stubs_build.rs and native/README.md.
#[cfg(feature = "libwebrtc")]
include!("../../native/stl_stubs_build.rs");

fn main() {
    #[cfg(feature = "libwebrtc")]
    build_stl_stubs_if_needed("../../native/std_find_trivial.c");
}
