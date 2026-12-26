// One short-lived helper for one explicitly shared browser device.
// All callbacks run on this process's main loop. No recording or host inputs.
#include <arpa/inet.h>
#include <fcntl.h>
#include <glob.h>
#include <libswscale/swscale.h>
#include <linux/videodev2.h>
#include <opus/opus.h>
#include <pipewire/pipewire.h>
#include <signal.h>
#include <spa/param/audio/format-utils.h>
#include <spa/param/video/format-utils.h>
#include <stdio.h>
#include <sys/ioctl.h>
#include <turbojpeg.h>
#include <unistd.h>

enum { WIDTH = 640, HEIGHT = 480, FPS = 15,
       RATE = 48000, AUDIO_SAMPLES = RATE / 5, MAX_PACKET = 256 * 1024 };

struct output {
    struct pw_stream *stream;
    enum pw_stream_state state;
    int stride;
};

static struct pw_main_loop *loop;
static struct output primary, production;
static bool camera, ready;
static OpusDecoder *opus;
static int16_t samples[AUDIO_SAMPLES];
static size_t available;
static tjhandle jpeg;
static struct SwsContext *convert;
static uint8_t bgra[WIDTH * HEIGHT * 4], yuy2[WIDTH * HEIGHT * 2];

// v4l2loopback can grant exclusive capture to a single reader per card.
enum { MAX_LOOPBACKS = 2 };
static int loopbacks[MAX_LOOPBACKS], n_loopbacks;

static int open_loopback(unsigned number, const char *label) {
    char path[32];
    snprintf(path, sizeof(path), "/dev/video%u", number);
    int fd = open(path, O_WRONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0)
        return -1;

    struct v4l2_capability cap = {0};
    struct v4l2_format fmt = {.type = V4L2_BUF_TYPE_VIDEO_OUTPUT, .fmt.pix = {
        .width = WIDTH, .height = HEIGHT, .pixelformat = V4L2_PIX_FMT_YUYV,
        .field = V4L2_FIELD_NONE, .bytesperline = WIDTH * 2, .sizeimage = sizeof(yuy2),
        .colorspace = V4L2_COLORSPACE_SMPTE170M}};
    struct v4l2_streamparm rate = {.type = V4L2_BUF_TYPE_VIDEO_OUTPUT,
        .parm.output.timeperframe = {1, FPS}};
    if (ioctl(fd, VIDIOC_QUERYCAP, &cap) < 0 ||
        strcmp((char *)cap.driver, "v4l2 loopback") || strcmp((char *)cap.card, label) ||
        !(cap.device_caps & V4L2_CAP_VIDEO_OUTPUT) ||
        ioctl(fd, VIDIOC_S_FMT, &fmt) < 0 || fmt.fmt.pix.pixelformat != V4L2_PIX_FMT_YUYV ||
        fmt.fmt.pix.width != WIDTH || fmt.fmt.pix.height != HEIGHT ||
        fmt.fmt.pix.bytesperline != WIDTH * 2 || fmt.fmt.pix.sizeimage != sizeof(yuy2) ||
        ioctl(fd, VIDIOC_S_PARM, &rate) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

// Only open dedicated virtual cards. Device numbers can change at boot.
#define VIRTUAL_VIDEO "/sys/devices/virtual/video4linux/video"
static void find_loopbacks(void) {
    const char *enabled = getenv("XSHARE_V4L2");
    if (enabled && !strcmp(enabled, "0"))
        return;
    glob_t names = {0};
    if (glob(VIRTUAL_VIDEO "[0-9]*/name", 0, NULL, &names)) {
        globfree(&names);
        return;
    }
    for (size_t i = 0; i < names.gl_pathc && n_loopbacks < MAX_LOOPBACKS; ++i) {
        char label[64] = {0};
        unsigned number;
        FILE *file = fopen(names.gl_pathv[i], "r");
        if (!file)
            continue;
        if (fgets(label, sizeof(label), file))
            label[strcspn(label, "\n")] = 0;
        fclose(file);
        if ((strcmp(label, "Xshare V4L2") && strcmp(label, "Xshare V4L2 (2)")) ||
            sscanf(names.gl_pathv[i], VIRTUAL_VIDEO "%u", &number) != 1)
            continue;
        int fd = open_loopback(number, label);
        if (fd >= 0)
            loopbacks[n_loopbacks++] = fd;
    }
    globfree(&names);
}

static void write_loopbacks(void) {
    for (int i = n_loopbacks - 1; i >= 0; --i) {
        ssize_t n = write(loopbacks[i], yuy2, sizeof(yuy2));
        if (n == sizeof(yuy2) || (n < 0 && (errno == EAGAIN || errno == EINTR)))
            continue;
        // A failed output must not interrupt any of the other streams.
        close(loopbacks[i]);
        loopbacks[i] = loopbacks[--n_loopbacks];
    }
}

static void blank_loopbacks(void) {
    // Limited-range black in YUYV. Also starts capture before announcing readiness.
    for (size_t i = 0; i < sizeof(yuy2); i += 2) {
        yuy2[i] = 16;
        yuy2[i + 1] = 128;
    }
    write_loopbacks();
}

static void stop(void *data, int signal) {
    (void)data;
    (void)signal;
    pw_main_loop_quit(loop);
}

static void state_changed(void *data, enum pw_stream_state old, enum pw_stream_state state,
                          const char *error) {
    struct output *output = data;
    (void)old;
    (void)error;
    output->state = state;
    if (!camera && state != PW_STREAM_STATE_STREAMING)
        available = 0;
    if (state == PW_STREAM_STATE_ERROR || state == PW_STREAM_STATE_UNCONNECTED) {
        pw_main_loop_quit(loop);
    } else if (!ready && primary.state >= PW_STREAM_STATE_PAUSED &&
               (!camera || production.state >= PW_STREAM_STATE_PAUSED)) {
        ready = true;
        puts(n_loopbacks ? "ready-v4l2" : "ready");
        fflush(stdout);
    }
}

static void format_changed(void *data, uint32_t id, const struct spa_pod *param) {
    struct output *output = data;
    if (!camera || id != SPA_PARAM_Format || !param)
        return;
    struct spa_video_info_raw info = {0};
    if (spa_format_video_raw_parse(param, &info) < 0 ||
        (info.format != SPA_VIDEO_FORMAT_YUY2 && info.format != SPA_VIDEO_FORMAT_BGRA)) {
        pw_main_loop_quit(loop);
        return;
    }
    int stride = WIDTH * (info.format == SPA_VIDEO_FORMAT_BGRA ? 4 : 2);
    output->stride = stride;
    uint8_t buf[512];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    const struct spa_pod *buffers = spa_pod_builder_add_object(&b,
        SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers,
        SPA_PARAM_BUFFERS_buffers, SPA_POD_CHOICE_RANGE_Int(4, 2, 16),
        SPA_PARAM_BUFFERS_blocks, SPA_POD_Int(1),
        SPA_PARAM_BUFFERS_size, SPA_POD_Int(stride * HEIGHT),
        SPA_PARAM_BUFFERS_stride, SPA_POD_Int(stride));
    pw_stream_update_params(output->stream, &buffers, 1);
}

static void process(void *data) {
    struct output *output = data;
    int stride = output->stride;
    struct pw_buffer *out = pw_stream_dequeue_buffer(output->stream);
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
    pw_stream_queue_buffer(output->stream, out);
}

static bool packet(const unsigned char *bytes, size_t size) {
    bool active = primary.state == PW_STREAM_STATE_STREAMING;
    bool video = production.state == PW_STREAM_STATE_STREAMING;
    if (!active && !video && !n_loopbacks)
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
    // All outputs share one JPEG decode and at most one YUY2 conversion.
    if (n_loopbacks || (active && primary.stride == WIDTH * 2)) {
        const uint8_t *src[] = {bgra};
        uint8_t *dst[] = {yuy2};
        int src_stride[] = {WIDTH * 4}, dst_stride[] = {WIDTH * 2};
        if (sws_scale(convert, src, src_stride, 0, HEIGHT, dst, dst_stride) != HEIGHT)
            return false;
    }
    if (n_loopbacks)
        write_loopbacks();
    if (active)
        pw_stream_trigger_process(primary.stream);
    if (video)
        pw_stream_trigger_process(production.stream);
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

static bool publish(struct output *output, const char *node, const char *name,
                    const char *class, const char *role,
                    const struct spa_pod **formats, unsigned n_formats) {
    static const struct pw_stream_events callbacks = {
        PW_VERSION_STREAM_EVENTS, .state_changed = state_changed,
        .param_changed = format_changed, .process = process};
    struct pw_properties *props = pw_properties_new(
        PW_KEY_MEDIA_TYPE, camera ? "Video" : "Audio", PW_KEY_MEDIA_CLASS, class,
        PW_KEY_MEDIA_ROLE, role, PW_KEY_NODE_NAME, node, PW_KEY_NODE_DESCRIPTION, name,
        PW_KEY_NODE_VIRTUAL, "true", PW_KEY_PRIORITY_SESSION, "1", NULL);
    // Leave connection policy to receivers that explicitly target this output.
    enum pw_stream_flags flags = PW_STREAM_FLAG_MAP_BUFFERS;
    if (camera)
        flags |= PW_STREAM_FLAG_DRIVER;
    output->stream = pw_stream_new_simple(pw_main_loop_get_loop(loop), name, props, &callbacks, output);
    return output->stream &&
        pw_stream_connect(output->stream, PW_DIRECTION_OUTPUT, PW_ID_ANY, flags, formats, n_formats) >= 0;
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
    uint8_t buf[1024];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    if (camera) {
        jpeg = tjInitDecompress();
        convert = sws_getContext(WIDTH, HEIGHT, AV_PIX_FMT_BGRA, WIDTH, HEIGHT,
                                 AV_PIX_FMT_YUYV422, SWS_FAST_BILINEAR, NULL, NULL, NULL);
        if (!jpeg || !convert || !pw_loop_add_signal(events, SIGTERM, stop, NULL))
            return 1;
        struct spa_video_info_raw info = SPA_VIDEO_INFO_RAW_INIT(
            .format = SPA_VIDEO_FORMAT_YUY2, .size = {WIDTH, HEIGHT}, .framerate = {FPS, 1});
        const struct spa_pod *webcam[2];
        webcam[0] = spa_format_video_raw_build(&b, SPA_PARAM_EnumFormat, &info);
        info.format = SPA_VIDEO_FORMAT_BGRA;
        webcam[1] = spa_format_video_raw_build(&b, SPA_PARAM_EnumFormat, &info);
        // obs-pwvideo enumerates production streams, excluding webcams.
        if (!publish(&primary, "xshare.camera", "Xshare Camera", "Video/Source", "Camera", webcam, 2) ||
            !publish(&production, "xshare.video", "Xshare Video", "Stream/Output/Video",
                     "Production", &webcam[1], 1))
            return 1;
    } else {
        opus = opus_decoder_create(RATE, 1, NULL);
        if (!opus)
            return 1;
        const struct spa_pod *audio = spa_format_audio_raw_build(&b, SPA_PARAM_EnumFormat, &SPA_AUDIO_INFO_RAW_INIT(
            .format = SPA_AUDIO_FORMAT_S16, .rate = RATE, .channels = 1,
            .position = {SPA_AUDIO_CHANNEL_MONO}));
        if (!publish(&primary, "xshare.microphone", "Xshare Microphone", "Audio/Source",
                     "Communication", &audio, 1))
            return 1;
    }
    if (fcntl(STDIN_FILENO, F_SETFL, O_NONBLOCK) < 0 ||
        !pw_loop_add_io(events, STDIN_FILENO, SPA_IO_IN | SPA_IO_HUP | SPA_IO_ERR, false, input, NULL))
        return 1;
    if (camera)
        find_loopbacks();
    if (n_loopbacks)
        blank_loopbacks();
    pw_main_loop_run(loop);
    if (n_loopbacks) {
        // Leave connected readers with black instead of the last camera image.
        blank_loopbacks();
        while (n_loopbacks)
            close(loopbacks[--n_loopbacks]);
    }
    if (production.stream)
        pw_stream_destroy(production.stream);
    pw_stream_destroy(primary.stream);
    pw_main_loop_destroy(loop);
    if (jpeg)
        tjDestroy(jpeg);
    sws_freeContext(convert);
    if (opus)
        opus_decoder_destroy(opus);
    pw_deinit();
    return ready ? 0 : 1;
}
