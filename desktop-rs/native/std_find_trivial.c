/* Replacements for the vectorised MSVC STL helpers (`__std_*`) that libwebrtc's prebuilt webrtc.lib
 * (compiled against VS2022 17.14 headers) references but VS2019 14.29's static STL does not export.
 * Signatures copied from microsoft/STL tag vs-2022-17.14 (xutility, xmemory, algorithm, bitset,
 * __msvc_string_view.hpp, __msvc_minmax.hpp). Plain scalar loops, same semantics. Only the symbols the
 * linker reported missing are defined (defining ones libcpmt already has would clash). */
#include <stdint.h>
#include <stddef.h>
#include <string.h>

#define FINDS(N, T) \
  const void* __stdcall __std_find_trivial_##N(const void* first, const void* last, T v) { \
    const T* p = (const T*)first; const T* e = (const T*)last; \
    for (; p != e; ++p) if (*p == v) return p; return p; } \
  const void* __stdcall __std_find_last_trivial_##N(const void* first, const void* last, T v) { \
    const T* b = (const T*)first; const T* p = (const T*)last; \
    while (p != b) { --p; if (*p == v) return p; } return last; } \
  size_t __stdcall __std_count_trivial_##N(const void* first, const void* last, T v) { \
    const T* p = (const T*)first; const T* e = (const T*)last; size_t c = 0; \
    for (; p != e; ++p) c += (*p == v); return c; } \
  void* __stdcall __std_remove_##N(void* first, void* last, T v) { \
    T* r = (T*)first; T* e = (T*)last; T* w = r; \
    for (; r != e; ++r) if (*r != v) *w++ = *r; return w; } \
  const void* __stdcall __std_search_##N(const void* f1, const void* l1, const void* f2, size_t n2) { \
    const T* a = (const T*)f1; const T* e = (const T*)l1; const T* b = (const T*)f2; \
    if (n2 == 0) return f1; \
    for (; (size_t)(e - a) >= n2; ++a) { size_t i = 0; while (i < n2 && a[i] == b[i]) ++i; if (i == n2) return a; } \
    return l1; } \
  const void* __stdcall __std_find_end_##N(const void* f1, const void* l1, const void* f2, size_t n2) { \
    const T* b = (const T*)f1; const T* e = (const T*)l1; const T* n = (const T*)f2; \
    if (n2 == 0 || (size_t)(e - b) < n2) return l1; \
    for (const T* a = e - n2;; --a) { size_t i = 0; while (i < n2 && a[i] == n[i]) ++i; if (i == n2) return a; if (a == b) break; } \
    return l1; } \
  size_t __stdcall __std_find_first_of_trivial_pos_##N(const void* h, size_t hl, const void* nd, size_t nl) { \
    const T* a = (const T*)h; const T* b = (const T*)nd; \
    for (size_t i = 0; i < hl; ++i) for (size_t j = 0; j < nl; ++j) if (a[i] == b[j]) return i; \
    return (size_t)-1; }
FINDS(1, uint8_t)
FINDS(2, uint16_t)
FINDS(4, uint32_t)
FINDS(8, uint64_t)

/* min/max element: (first, last, bool is_signed) -> pointer to first smallest/largest */
#define ELEM(N, ST, UT) \
  const void* __stdcall __std_min_element_##N(const void* first, const void* last, uint8_t sg) { \
    const char* p = (const char*)first; const char* best = p; const char* e = (const char*)last; \
    for (; p != e; p += N) { int lt = sg ? (*(const ST*)p < *(const ST*)best) : (*(const UT*)p < *(const UT*)best); if (lt) best = p; } \
    return best; } \
  const void* __stdcall __std_max_element_##N(const void* first, const void* last, uint8_t sg) { \
    const char* p = (const char*)first; const char* best = p; const char* e = (const char*)last; \
    for (; p != e; p += N) { int gt = sg ? (*(const ST*)p > *(const ST*)best) : (*(const UT*)p > *(const UT*)best); if (gt) best = p; } \
    return best; }
ELEM(4, int32_t, uint32_t)
ELEM(8, int64_t, uint64_t)

const void* __stdcall __std_min_element_f(const void* first, const void* last, uint8_t unused) {
  const float* p = (const float*)first; const float* e = (const float*)last; const float* best = p; (void)unused;
  for (; p != e; ++p) if (*p < *best) best = p;
  return best; }
const void* __stdcall __std_max_element_f(const void* first, const void* last, uint8_t unused) {
  const float* p = (const float*)first; const float* e = (const float*)last; const float* best = p; (void)unused;
  for (; p != e; ++p) if (*p > *best) best = p;
  return best; }

typedef struct { const void* _Min; const void* _Max; } min_max_t;
min_max_t __stdcall __std_minmax_element_f(const void* first, const void* last, uint8_t unused) {
  const float* p = (const float*)first; const float* e = (const float*)last; const float* mn = p; const float* mx = p; (void)unused;
  for (; p != e; ++p) { if (*p < *mn) mn = p; if (*p >= *mx) mx = p; } /* max = last largest */
  min_max_t r = { mn, mx }; return r; }

uint64_t __stdcall __std_min_8u(const void* first, const void* last) {
  const uint64_t* p = (const uint64_t*)first; const uint64_t* e = (const uint64_t*)last; uint64_t m = *p;
  for (; p != e; ++p) if (*p < m) m = *p;
  return m; }
uint64_t __stdcall __std_max_8u(const void* first, const void* last) {
  const uint64_t* p = (const uint64_t*)first; const uint64_t* e = (const uint64_t*)last; uint64_t m = *p;
  for (; p != e; ++p) if (*p > m) m = *p;
  return m; }
int64_t __stdcall __std_max_8i(const void* first, const void* last) {
  const int64_t* p = (const int64_t*)first; const int64_t* e = (const int64_t*)last; int64_t m = *p;
  for (; p != e; ++p) if (*p > m) m = *p;
  return m; }

void __stdcall __std_bitset_to_string_1(char* dest, const void* src, size_t bits, char e0, char e1) {
  const unsigned char* s = (const unsigned char*)src;
  for (size_t i = 0; i < bits; ++i) dest[bits - 1 - i] = ((s[i / 8] >> (i % 8)) & 1) ? e1 : e0; }
