// One short-lived PipeWire source for one explicitly shared browser device.
// All callbacks run on this process's main loop. No files or host inputs.
#include <arpa/inet.h>
#include <fcntl.h>
#include <libswscale/swscale.h>
#include <opus/opus.h>
#include <pipewire/pipewire.h>
#include <spa/param/audio/format-utils.h>
#include <spa/param/video/format-utils.h>
#include <stdio.h>
#include <turbojpeg.h>
#include <unistd.h>

enum { WIDTH = 640, HEIGHT = 480,
       RATE = 48000, AUDIO_SAMPLES = RATE / 5, MAX_PACKET = 256 * 1024 };

static struct pw_main_loop *loop;
static struct pw_stream *stream;
static bool camera, ready, streaming;
static OpusDecoder *opus;
static int16_t samples[AUDIO_SAMPLES];
static size_t available;
static tjhandle jpeg;
static struct SwsContext *convert;
static uint8_t bgra[WIDTH * HEIGHT * 4], yuy2[WIDTH * HEIGHT * 2];
static int stride;

static void state_changed(void *data, enum pw_stream_state old, enum pw_stream_state state,
                          const char *error) {
    (void)data;
    (void)old;
    (void)error;
    streaming = state == PW_STREAM_STATE_STREAMING;
    if (!streaming)
        available = 0;
    if (state == PW_STREAM_STATE_ERROR || state == PW_STREAM_STATE_UNCONNECTED) {
        pw_main_loop_quit(loop);
    } else if (!ready && state >= PW_STREAM_STATE_PAUSED) {
        ready = true;
        puts("ready");
        fflush(stdout);
    }
}

static void format_changed(void *data, uint32_t id, const struct spa_pod *param) {
    (void)data;
    if (!camera || id != SPA_PARAM_Format || !param)
        return;
    struct spa_video_info_raw info = {0};
    if (spa_format_video_raw_parse(param, &info) < 0 ||
        (info.format != SPA_VIDEO_FORMAT_YUY2 && info.format != SPA_VIDEO_FORMAT_BGRA)) {
        pw_main_loop_quit(loop);
        return;
    }
    stride = WIDTH * (info.format == SPA_VIDEO_FORMAT_BGRA ? 4 : 2);
    uint8_t buf[512];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    const struct spa_pod *buffers = spa_pod_builder_add_object(&b,
        SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers,
        SPA_PARAM_BUFFERS_buffers, SPA_POD_CHOICE_RANGE_Int(4, 2, 16),
        SPA_PARAM_BUFFERS_blocks, SPA_POD_Int(1),
        SPA_PARAM_BUFFERS_size, SPA_POD_Int(stride * HEIGHT),
        SPA_PARAM_BUFFERS_stride, SPA_POD_Int(stride));
    pw_stream_update_params(stream, &buffers, 1);
}

static void process(void *data) {
    (void)data;
    struct pw_buffer *out = pw_stream_dequeue_buffer(stream);
    if (!out)
        return;
    struct spa_data *dst = &out->buffer->datas[0];
    if (!dst->data || (camera && dst->maxsize < (size_t)stride * HEIGHT)) {
        pw_main_loop_quit(loop);
        return;
    }
    dst->chunk->offset = 0;
    if (camera) {
        memcpy(dst->data, stride == WIDTH * 4 ? bgra : yuy2, stride * HEIGHT);
        dst->chunk->stride = stride;
        dst->chunk->size = stride * HEIGHT;
        out->size = 1;
    } else {
        size_t count = dst->maxsize / sizeof(int16_t);
#if PW_CHECK_VERSION(0, 3, 50)
        if (out->requested && count > out->requested)
            count = out->requested;
#else
        if (count > 1024)
            count = 1024;
#endif
        size_t n = count < available ? count : available;
        memcpy(dst->data, samples, n * sizeof(int16_t));
        memset((int16_t *)dst->data + n, 0, (count - n) * sizeof(int16_t));
        available -= n;
        memmove(samples, samples + n, available * sizeof(int16_t));
        dst->chunk->stride = sizeof(int16_t);
        dst->chunk->size = count * sizeof(int16_t);
        out->size = count;
    }
    pw_stream_queue_buffer(stream, out);
}

static bool packet(const unsigned char *bytes, size_t size) {
    if (!streaming)
        return true;
    if (!camera) {
        int16_t pcm[5760]; // Opus packets can contain up to 120 ms.
        int n = opus_decode(opus, bytes, size, pcm, 5760, 0);
        if (n < 0)
            return false;
        // Bound latency when the network delivers a burst.
        if (available + n > AUDIO_SAMPLES)
            available = 0;
        memcpy(samples + available, pcm, n * sizeof(int16_t));
        available += n;
        return true;
    }
    int w, h, sub, color;
    if (tjDecompressHeader3(jpeg, bytes, size, &w, &h, &sub, &color) ||
        w != WIDTH || h != HEIGHT ||
        tjDecompress2(jpeg, bytes, size, bgra, WIDTH, 0, HEIGHT, TJPF_BGRA, TJFLAG_FASTDCT))
        return false;
    if (stride == WIDTH * 2) {
        const uint8_t *src[] = {bgra};
        uint8_t *dst[] = {yuy2};
        int src_stride[] = {WIDTH * 4}, dst_stride[] = {stride};
        if (sws_scale(convert, src, src_stride, 0, HEIGHT, dst, dst_stride) != HEIGHT)
            return false;
    }
    pw_stream_trigger_process(stream);
    return true;
}

// Four-byte big-endian size followed by exactly one Opus packet or JPEG.
// Consume one read per event so a busy writer cannot starve the audio clock.
static void input(void *data, int fd, uint32_t mask) {
    (void)data;
    (void)mask;
    static uint32_t header;
    static unsigned char payload[MAX_PACKET];
    static size_t size, filled;
    uint8_t *dst = size ? payload : (uint8_t *)&header;
    ssize_t n = read(fd, dst + filled, (size ? size : sizeof(header)) - filled);
    if (n < 0 && (errno == EAGAIN || errno == EINTR))
        return;
    if (n <= 0) {
        pw_main_loop_quit(loop);
        return;
    }
    filled += n;
    if (!size && filled == sizeof(header)) {
        size = ntohl(header);
        filled = 0;
        if (!size || size > (camera ? MAX_PACKET : 4096))
            pw_main_loop_quit(loop);
    } else if (size && filled == size) {
        if (!packet(payload, size))
            pw_main_loop_quit(loop);
        filled = size = 0;
    }
}

int main(int argc, char **argv) {
    if (argc != 2 || (strcmp(argv[1], "microphone") && strcmp(argv[1], "camera")))
        return 2;
    camera = !strcmp(argv[1], "camera");
    pw_init(NULL, NULL);
    loop = pw_main_loop_new(NULL);
    if (!loop)
        return 1;
    struct pw_loop *events = pw_main_loop_get_loop(loop);
    const char *name = camera ? "Xshare Camera" : "Xshare Microphone";
    const struct pw_stream_events callbacks = {
        PW_VERSION_STREAM_EVENTS, .state_changed = state_changed,
        .param_changed = format_changed, .process = process};
    stream = pw_stream_new_simple(events, name, pw_properties_new(
        PW_KEY_MEDIA_TYPE, camera ? "Video" : "Audio",
        PW_KEY_MEDIA_CLASS, camera ? "Video/Source" : "Audio/Source",
        PW_KEY_MEDIA_ROLE, camera ? "Camera" : "Communication",
        PW_KEY_NODE_NAME, camera ? "xshare.camera" : "xshare.microphone",
        PW_KEY_NODE_DESCRIPTION, name, PW_KEY_NODE_VIRTUAL, "true",
        PW_KEY_PRIORITY_SESSION, "1", NULL), &callbacks, NULL);
    if (!stream)
        return 1;
    uint8_t buf[1024];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    const struct spa_pod *formats[2];
    unsigned n_formats = 0;
    enum pw_stream_flags flags = PW_STREAM_FLAG_MAP_BUFFERS;
    if (camera) {
        jpeg = tjInitDecompress();
        convert = sws_getContext(WIDTH, HEIGHT, AV_PIX_FMT_BGRA, WIDTH, HEIGHT,
                                 AV_PIX_FMT_YUYV422, SWS_FAST_BILINEAR, NULL, NULL, NULL);
        if (!jpeg || !convert)
            return 1;
        flags |= PW_STREAM_FLAG_DRIVER;
        // Chrome requests YUY2. OBS's PipeWire Video plugin needs RGB.
        const enum spa_video_format video[] = {SPA_VIDEO_FORMAT_YUY2, SPA_VIDEO_FORMAT_BGRA};
        for (size_t i = 0; i < 2; i++)
            formats[n_formats++] = spa_format_video_raw_build(&b, SPA_PARAM_EnumFormat,
                &SPA_VIDEO_INFO_RAW_INIT(.format = video[i], .size = {WIDTH, HEIGHT}, .framerate = {15, 1}));
    } else {
        opus = opus_decoder_create(RATE, 1, NULL);
        if (!opus)
            return 1;
        formats[n_formats++] = spa_format_audio_raw_build(&b, SPA_PARAM_EnumFormat, &SPA_AUDIO_INFO_RAW_INIT(
            .format = SPA_AUDIO_FORMAT_S16, .rate = RATE, .channels = 1,
            .position = {SPA_AUDIO_CHANNEL_MONO}));
    }
    if (fcntl(STDIN_FILENO, F_SETFL, O_NONBLOCK) < 0 ||
        !pw_loop_add_io(events, STDIN_FILENO, SPA_IO_IN | SPA_IO_HUP | SPA_IO_ERR, false, input, NULL) ||
        pw_stream_connect(stream, PW_DIRECTION_OUTPUT, PW_ID_ANY, flags, formats, n_formats) < 0)
        return 1;
    pw_main_loop_run(loop);
    pw_stream_destroy(stream);
    pw_main_loop_destroy(loop);
    if (jpeg)
        tjDestroy(jpeg);
    sws_freeContext(convert);
    if (opus)
        opus_decoder_destroy(opus);
    pw_deinit();
    return ready ? 0 : 1;
}
