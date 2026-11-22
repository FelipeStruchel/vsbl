// See crates/vsbl-rtc/build.rs: the STL replacements are built only when the toolchain needs them.
include!("../../native/stl_stubs_build.rs");

fn main() {
    build_stl_stubs_if_needed("../../native/std_find_trivial.c");
}
