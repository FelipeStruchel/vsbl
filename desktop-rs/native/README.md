# desktop-rs/native

## `std_find_trivial.c` (MSVC STL helper stubs)

Google's prebuilt `webrtc.lib` (LiveKit's `libwebrtc` crate) is compiled against the MSVC STL of
VS2022 17.14 and references the vectorised helpers `__std_find_trivial_N`, `__std_find_last_trivial_N`,
`__std_count_trivial_N`, `__std_remove_N`, `__std_search_N`, `__std_find_end_N`, `__std_min/max_element_*`,
`__std_minmax_*`, `__std_bitset_to_string_1`, ... A static STL older than that (VS2019 14.29 build tools,
early VS2022 17.x) does not export them, so the link fails. `std_find_trivial.c` provides plain scalar
replacements with the same semantics.

On a toolchain that already exports them the stubs must not be linked (duplicate definitions risk
`LNK2005` or shadow the vectorised originals). `build.rs` (`crates/vsbl-rtc`, `spikes/rtc-libwebrtc`, shared
code in `stl_stubs_build.rs`) therefore decides at build time:

1. `VSBL_STL_STUBS=1` forces the stubs on, `VSBL_STL_STUBS=0` forces them off;
2. otherwise it compiles a one-line probe that only builds when `_MSVC_STL_UPDATE >= 202503L` (VS2022 17.14);
3. probe fails (older STL, or no usable C++ compiler) -> stubs are built.

Status of verification:

* VS2019 14.29 (`_MSVC_STL_UPDATE` 202105L): stubs ON, links and runs (`scripts/win-build-lw.sh`).
* VS2022 17.14: **not verified** (no VS2022 on the dev box). The `202503L` threshold is from memory of
  microsoft/STL's `yvals_core.h`. When first building there, check the build log for
  "MSVC STL >= 17.14 detected" and that the link succeeds; if not, set `VSBL_STL_STUBS` explicitly and fix
  the threshold in `stl_stubs_build.rs`. Also still unverified (from the stubs' own review): the
  `__std_find_first_of_trivial_pos_N` size-based variant and the unused `bool` parameter of the
  `__std_min/max_element_f` helpers; test with `std::string::find_first_of` / `std::min_element(float*)`
  linked against `webrtc.lib` on the first VS2022 build.
