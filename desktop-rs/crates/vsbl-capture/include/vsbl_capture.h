/* vsbl_capture.h - C ABI of vsbl_capture.dll (screen + system-audio capture and encoding).
 *
 * Threading: callbacks run on internal capture threads (video and audio may be concurrent) and
 * must be fast and thread-safe. They never run after vsbl_capture_stop() returns. Pointers passed
 * to callbacks are valid only during the call (copy what you need).
 * Strings: every `char*` returned through an `error_out`/out parameter is owned by the caller and
 * must be released with vsbl_capture_free_string(). The `const char*` given to on_error and
 * returned by vsbl_capture_version() are NOT to be freed.
 */
#ifndef VSBL_CAPTURE_H
#define VSBL_CAPTURE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define VSBL_CAPTURE_ABI_VERSION 1u

typedef struct vsbl_capture vsbl_capture; /* opaque session */

/* One H.264 access unit, Annex B (SPS/PPS in front of every keyframe). pts_us is the capture
 * instant in microseconds on the Windows QueryPerformanceCounter timebase. */
typedef void (*vsbl_video_cb)(void *user, const uint8_t *data, size_t len, int32_t keyframe, uint64_t pts_us);

/* One Opus packet: 20 ms, 48 kHz stereo, 128 kbps. pts_us is on the same timebase as video. */
typedef void (*vsbl_audio_cb)(void *user, const uint8_t *data, size_t len, uint64_t pts_us);

/* Asynchronous error (UTF-8, pt-BR). Capture keeps running unless the message says otherwise. */
typedef void (*vsbl_error_cb)(void *user, const char *message);

enum { VSBL_SOURCE_MONITOR = 0, VSBL_SOURCE_WINDOW = 1 };
enum { VSBL_AUDIO_NONE = 0, VSBL_AUDIO_ONLY_PROCESS = 1, VSBL_AUDIO_EXCLUDE_PROCESS = 2 };

typedef struct vsbl_capture_config {
    uint32_t struct_size;   /* set to sizeof(vsbl_capture_config) */
    int32_t source_kind;    /* VSBL_SOURCE_* */
    int64_t source_id;      /* monitor index (0 = primary) or HWND value */
    uint32_t fps;           /* 1..240 */
    uint32_t bitrate_bps;   /* video bitrate, > 0 */
    int32_t audio_mode;     /* VSBL_AUDIO_* */
    uint32_t audio_pid;     /* target process for audio_mode 1/2 (process tree) */
    vsbl_video_cb on_video; /* required */
    vsbl_audio_cb on_audio; /* required when audio_mode != VSBL_AUDIO_NONE */
    vsbl_error_cb on_error; /* optional */
    void *user;             /* passed back to every callback */
} vsbl_capture_config;

/* Starts capture. Returns NULL on failure and, if error_out is non-NULL, stores an error string
 * there (free with vsbl_capture_free_string). On success *error_out is set to NULL. */
vsbl_capture *vsbl_capture_start(const vsbl_capture_config *cfg, char **error_out);

/* Stops, joins every internal thread and frees the session. NULL is accepted. */
void vsbl_capture_stop(vsbl_capture *session);

void vsbl_capture_request_keyframe(vsbl_capture *session);
void vsbl_capture_set_bitrate(vsbl_capture *session, uint32_t bitrate_bps);

/* Library version ("0.1.0"), static string. */
const char *vsbl_capture_version(void);
uint32_t vsbl_capture_abi_version(void);

/* Frees a string returned through an out parameter. NULL is accepted. */
void vsbl_capture_free_string(char *s);

#ifdef __cplusplus
}
#endif

#endif /* VSBL_CAPTURE_H */
