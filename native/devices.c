// One short-lived helper for one explicitly shared browser device.
// All callbacks run on this process's main loop. No recording or host inputs.
#include <arpa/inet.h>
#include <fcntl.h>
#include <glob.h>
#include <libavcodec/avcodec.h>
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

enum { MAX_WIDTH = 1920, MAX_HEIGHT = 1080, MAX_PACKET = 1024 * 1024,
       RATE = 48000, AUDIO_SAMPLES = RATE / 5 };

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
static AVCodecContext *decoder;
static AVFrame *decoded;
static struct SwsContext *to_bgra, *to_yuy2;
static int width = 640, height = 480, fps = 15;
static uint8_t bgra[MAX_WIDTH * MAX_HEIGHT * 4], yuy2[MAX_WIDTH * MAX_HEIGHT * 2];
static size_t yuy2_size;

// v4l2loopback can grant exclusive capture to a single reader per card.
enum { MAX_LOOPBACKS = 2 };
static const char *card_names[MAX_LOOPBACKS] = {"Xshare V4L2", "Xshare V4L2 (2)"};
static int loopbacks[MAX_LOOPBACKS] = {-1, -1}, n_loopbacks;
static bool retry_format;

static int open_loopback(unsigned number, const char *label) {
    char path[32];
    snprintf(path, sizeof(path), "/dev/video%u", number);
    int fd = open(path, O_WRONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0)
        return -1;

    struct v4l2_capability cap = {0};
    struct v4l2_format fmt = {.type = V4L2_BUF_TYPE_VIDEO_OUTPUT, .fmt.pix = {
        .width = width, .height = height, .pixelformat = V4L2_PIX_FMT_YUYV,
        .field = V4L2_FIELD_NONE, .bytesperline = width * 2, .sizeimage = yuy2_size,
        .colorspace = V4L2_COLORSPACE_SMPTE170M}};
    struct v4l2_streamparm rate = {.type = V4L2_BUF_TYPE_VIDEO_OUTPUT,
        .parm.output.timeperframe = {1, fps}};
    if (ioctl(fd, VIDIOC_QUERYCAP, &cap) < 0 ||
        strcmp((char *)cap.driver, "v4l2 loopback") || strcmp((char *)cap.card, label) ||
        !(cap.device_caps & V4L2_CAP_VIDEO_OUTPUT) ||
        ioctl(fd, VIDIOC_TRY_FMT, &fmt) < 0) {
        close(fd);
        return -1;
    }
    // A previous reader can pin its old format after the producer exits.
    // Retry once it releases the card. Never send new frames at the old size.
    if (fmt.fmt.pix.width != (unsigned)width || fmt.fmt.pix.height != (unsigned)height) {
        retry_format = true;
        close(fd);
        return -1;
    }
    if (ioctl(fd, VIDIOC_S_FMT, &fmt) < 0 || fmt.fmt.pix.pixelformat != V4L2_PIX_FMT_YUYV ||
        fmt.fmt.pix.width != (unsigned)width || fmt.fmt.pix.height != (unsigned)height ||
        fmt.fmt.pix.bytesperline != (unsigned)width * 2 || fmt.fmt.pix.sizeimage != yuy2_size ||
        ioctl(fd, VIDIOC_S_PARM, &rate) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

// Only open dedicated virtual cards. Device numbers can change at boot.
#define VIRTUAL_VIDEO "/sys/devices/virtual/video4linux/video"
static void find_loopbacks(void) {
    retry_format = false;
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
        if (sscanf(names.gl_pathv[i], VIRTUAL_VIDEO "%u", &number) != 1)
            continue;
        for (int j = 0; j < MAX_LOOPBACKS; ++j) {
            if (loopbacks[j] >= 0 || strcmp(label, card_names[j]))
                continue;
            loopbacks[j] = open_loopback(number, label);
            if (loopbacks[j] >= 0)
                ++n_loopbacks;
        }
    }
    globfree(&names);
}

static void write_loopbacks(void) {
    for (int i = 0; i < MAX_LOOPBACKS; ++i) {
        if (loopbacks[i] < 0)
            continue;
        ssize_t n = write(loopbacks[i], yuy2, yuy2_size);
        if (n == (ssize_t)yuy2_size || (n < 0 && (errno == EAGAIN || errno == EINTR)))
            continue;
        // A failed output must not interrupt any of the other streams.
        close(loopbacks[i]);
        loopbacks[i] = -1;
        --n_loopbacks;
    }
}

static void blank_loopbacks(void) {
    // Limited-range black in YUYV. Also starts capture before announcing readiness.
    for (size_t i = 0; i < yuy2_size; i += 2) {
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
    // PipeWire also emits ERROR for a rejected link without changing the
    // stream's state. A reader requesting a stale format must not stop
    // existing readers, the other camera node or the V4L2 outputs.
    if (camera && state == PW_STREAM_STATE_ERROR && output->stream &&
        pw_stream_get_state(output->stream, NULL) >= PW_STREAM_STATE_PAUSED)
        return;
    output->state = state;
    if (!camera && state != PW_STREAM_STATE_STREAMING)
        available = 0;
    if (state == PW_STREAM_STATE_ERROR || state == PW_STREAM_STATE_UNCONNECTED) {
        pw_main_loop_quit(loop);
    } else if (!ready && primary.state >= PW_STREAM_STATE_PAUSED &&
               (!camera || production.state >= PW_STREAM_STATE_PAUSED)) {
        ready = true;
        puts(retry_format ? "ready-pending" : n_loopbacks ? "ready-v4l2" : "ready");
        fflush(stdout);
    }
}

static void format_changed(void *data, uint32_t id, const struct spa_pod *param) {
    struct output *output = data;
    if (!camera || id != SPA_PARAM_Format || !param)
        return;
    struct spa_video_info_raw info = {0};
    if (spa_format_video_raw_parse(param, &info) < 0 ||
        info.size.width != (unsigned)width || info.size.height != (unsigned)height ||
        (info.format != SPA_VIDEO_FORMAT_YUY2 && info.format != SPA_VIDEO_FORMAT_BGRA)) {
        pw_main_loop_quit(loop);
        return;
    }
    int stride = width * (info.format == SPA_VIDEO_FORMAT_BGRA ? 4 : 2);
    output->stride = stride;
    uint8_t buf[512];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    const struct spa_pod *buffers = spa_pod_builder_add_object(&b,
        SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers,
        SPA_PARAM_BUFFERS_buffers, SPA_POD_CHOICE_RANGE_Int(4, 2, 16),
        SPA_PARAM_BUFFERS_blocks, SPA_POD_Int(1),
        SPA_PARAM_BUFFERS_size, SPA_POD_Int(stride * height),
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
    if (!dst->data || (camera && dst->maxsize < (size_t)stride * height)) {
        pw_main_loop_quit(loop);
        return;
    }
    dst->chunk->offset = 0;
    if (camera) {
        memcpy(dst->data, stride == width * 4 ? bgra : yuy2, stride * height);
        dst->chunk->stride = stride;
        dst->chunk->size = stride * height;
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

static bool camera_frame(uint8_t *bytes, size_t size, bool rgb, bool yuv) {
    const uint8_t *planes[4] = {bgra};
    int strides[4] = {width * 4};
    if (decoder) {
        // Decode reference frames even with no readers. A new reader can
        // then join immediately, between keyframes.
        AVPacket packet = {.data = bytes, .size = (int)size};
        memset(bytes + size, 0, AV_INPUT_BUFFER_PADDING_SIZE);
        if (avcodec_send_packet(decoder, &packet) < 0 ||
            avcodec_receive_frame(decoder, decoded) < 0 ||
            decoded->format != AV_PIX_FMT_YUV420P || decoded->width != width || decoded->height != height)
            return false;
        for (int i = 0; i < 3; ++i) {
            planes[i] = decoded->data[i];
            strides[i] = decoded->linesize[i];
        }
        if (rgb) {
            uint8_t *dst[4] = {bgra};
            int stride[4] = {width * 4};
            if (sws_scale(to_bgra, planes, strides, 0, height, dst, stride) != height)
                return false;
        }
    } else {
        int w, h, sub, color;
        if (tjDecompressHeader3(jpeg, bytes, size, &w, &h, &sub, &color) ||
            w != width || h != height ||
            tjDecompress2(jpeg, bytes, size, bgra, width, 0, height, TJPF_BGRA, TJFLAG_FASTDCT))
            return false;
    }
    if (yuv) {
        uint8_t *dst[4] = {yuy2};
        int stride[4] = {width * 2};
        if (sws_scale(to_yuy2, planes, strides, 0, height, dst, stride) != height)
            return false;
    }
    return true;
}

static bool packet(uint8_t *bytes, size_t size) {
    static int retry_frames;
    if (retry_format && ++retry_frames >= fps) {
        retry_frames = 0;
        find_loopbacks();
    }
    bool active = primary.state == PW_STREAM_STATE_STREAMING;
    bool video = production.state == PW_STREAM_STATE_STREAMING;
    if (!active && !video && !n_loopbacks && !decoder)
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
    if (!camera_frame(bytes, size, video || (active && primary.stride == width * 4),
                      n_loopbacks || (active && primary.stride == width * 2)))
        return false;
    if (n_loopbacks)
        write_loopbacks();
    if (active)
        pw_stream_trigger_process(primary.stream);
    if (video)
        pw_stream_trigger_process(production.stream);
    return true;
}

// Four-byte big-endian size followed by exactly one Opus packet, VP8 frame or JPEG.
// Consume one read per event so a busy writer cannot starve the audio clock.
static void input(void *data, int fd, uint32_t mask) {
    (void)data;
    (void)mask;
    static uint32_t header;
    static unsigned char payload[MAX_PACKET + AV_INPUT_BUFFER_PADDING_SIZE];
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

static bool init_camera(bool vp8) {
    if (vp8) {
        const AVCodec *codec = avcodec_find_decoder(AV_CODEC_ID_VP8);
        if (!codec || !(decoder = avcodec_alloc_context3(codec)) || !(decoded = av_frame_alloc()))
            return false;
        decoder->max_pixels = MAX_WIDTH * 1088; // Align 1080p to macroblocks.
        decoder->thread_count = 1;
        if (avcodec_open2(decoder, codec, NULL) < 0)
            return false;
        to_bgra = sws_getContext(width, height, AV_PIX_FMT_YUV420P, width, height,
                                AV_PIX_FMT_BGRA, SWS_FAST_BILINEAR, NULL, NULL, NULL);
        if (!to_bgra)
            return false;
    } else if (!(jpeg = tjInitDecompress())) {
        return false;
    }
    yuy2_size = (size_t)width * height * 2;
    to_yuy2 = sws_getContext(width, height, vp8 ? AV_PIX_FMT_YUV420P : AV_PIX_FMT_BGRA,
                             width, height, AV_PIX_FMT_YUYV422, SWS_FAST_BILINEAR, NULL, NULL, NULL);
    return to_yuy2 != NULL;
}

int main(int argc, char **argv) {
    if (argc < 2 || (strcmp(argv[1], "microphone") && strcmp(argv[1], "camera")))
        return 2;
    camera = !strcmp(argv[1], "camera");
    // The original two-argument camera command accepts 640x480 JPEG.
    if (argc != 2) {
        char extra;
        if (!camera || argc != 5 || strcmp(argv[2], "vp8") ||
            sscanf(argv[3], "%4dx%4d%c", &width, &height, &extra) != 2 ||
            width < 320 || width > MAX_WIDTH || height < 240 || height > MAX_HEIGHT ||
            (width | height) & 1 || (strcmp(argv[4], "15") && strcmp(argv[4], "30")))
            return 2;
        fps = atoi(argv[4]);
    }
    pw_init(NULL, NULL);
    loop = pw_main_loop_new(NULL);
    if (!loop)
        return 1;
    struct pw_loop *events = pw_main_loop_get_loop(loop);
    uint8_t buf[1024];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    if (camera) {
        if (!init_camera(argc == 5) || !pw_loop_add_signal(events, SIGTERM, stop, NULL))
            return 1;
        struct spa_video_info_raw info = SPA_VIDEO_INFO_RAW_INIT(
            .format = SPA_VIDEO_FORMAT_YUY2, .size = {width, height}, .framerate = {fps, 1});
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
        for (int i = 0; i < MAX_LOOPBACKS; ++i)
            if (loopbacks[i] >= 0)
                close(loopbacks[i]);
    }
    if (production.stream)
        pw_stream_destroy(production.stream);
    pw_stream_destroy(primary.stream);
    pw_main_loop_destroy(loop);
    if (jpeg)
        tjDestroy(jpeg);
    av_frame_free(&decoded);
    avcodec_free_context(&decoder);
    sws_freeContext(to_bgra);
    sws_freeContext(to_yuy2);
    if (opus)
        opus_decoder_destroy(opus);
    pw_deinit();
    return ready ? 0 : 1;
}
