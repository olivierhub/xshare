#include "video.h"
#include <arpa/inet.h>
#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
#include <libavutil/opt.h>
#include <libswscale/swscale.h>
#include <stdio.h>
#include <string.h>
#include <turbojpeg.h>

static struct SwsContext *scale;
static AVCodecContext *enc;
static AVBufferRef *cuda;
static AVFrame *frame;
static AVPacket *pkt;
static tjhandle jpeg;
static int format;
static int64_t pts;

bool record(unsigned char tag, const void *payload, int size) {
    uint32_t length = htonl(size + 1);
    return fwrite(&length, 4, 1, stdout) && fputc(tag, stdout) != EOF &&
           fwrite(payload, 1, size, stdout) == (size_t)size && fflush(stdout) == 0;
}

void close_video(bool resizing) {
    if (jpeg)
        tjDestroy(jpeg);
    jpeg = NULL;
    avcodec_free_context(&enc);
    if (!resizing)
        av_buffer_unref(&cuda);
    av_frame_free(&frame);
    av_packet_free(&pkt);
    sws_freeContext(scale);
    scale = NULL;
}

static bool open_h264(int kind, int w, int h, int fps) {
    const AVCodec *codec = avcodec_find_encoder_by_name(kind == NVENC ? "h264_nvenc" : "libx264");
    if (!codec)
        return false;
    enc = avcodec_alloc_context3(codec);
    if (!enc)
        return false;
    enc->width = w;
    enc->height = h;
    enc->time_base = (AVRational){1, fps};
    enc->framerate = (AVRational){fps, 1};
    enc->pix_fmt = AV_PIX_FMT_YUV420P;
    enc->colorspace = AVCOL_SPC_BT709;
    enc->color_primaries = AVCOL_PRI_BT709;
    enc->color_trc = AVCOL_TRC_IEC61966_2_1;
    enc->color_range = AVCOL_RANGE_MPEG;
    enc->gop_size = fps * 3;
    enc->max_b_frames = 0;
    enc->thread_count = 4;
    enc->bit_rate = FFMAX(1500000, (int64_t)w * h * (fps + 30) / 16);
    enc->rc_max_rate = enc->bit_rate * 2;
    enc->rc_buffer_size = enc->bit_rate / 2;
    AVDictionary *opts = NULL;
    av_dict_set(&opts, "profile", "high", 0);
    if (kind == NVENC) {
        if (cuda)
            enc->hw_device_ctx = av_buffer_ref(cuda);
        av_dict_set(&opts, "preset", "p2", 0);
        av_dict_set(&opts, "tune", "ull", 0);
        av_dict_set(&opts, "zerolatency", "1", 0);
        av_dict_set(&opts, "delay", "0", 0);
        av_dict_set(&opts, "rc", "vbr", 0);
        av_dict_set(&opts, "cq", "20", 0);
    } else {
        av_dict_set(&opts, "preset", "veryfast", 0);
        av_dict_set(&opts, "tune", "zerolatency", 0);
        av_dict_set(&opts, "crf", "19", 0);
    }
    int result = avcodec_open2(enc, codec, &opts);
    av_dict_free(&opts);
    if (result < 0) {
        avcodec_free_context(&enc);
        return false;
    }
    format = kind;
    return true;
}

static bool open_nvenc(int w, int h, int fps) {
    // The encoder is size-specific, but initializing a CUDA context for every
    // size can take longer than the interval between consecutive resizes.
    static enum { REUSE_DEVICE, AUTO_DEVICE, NO_DEVICE } mode;
    if (mode == NO_DEVICE || !avcodec_find_encoder_by_name("h264_nvenc"))
        return false;
    if (mode == AUTO_DEVICE)
        return open_h264(NVENC, w, h, fps);
    if (!cuda && av_hwdevice_ctx_create(&cuda, AV_HWDEVICE_TYPE_CUDA, NULL, NULL, 0) < 0) {
        // Avoid probing for an absent GPU on every resize of this stream.
        mode = open_h264(NVENC, w, h, fps) ? AUTO_DEVICE : NO_DEVICE;
        return mode == AUTO_DEVICE;
    }
    if (open_h264(NVENC, w, h, fps))
        return true;
    // Let FFmpeg try its own device selection, e.g. on multi-GPU hosts.
    av_buffer_unref(&cuda);
    mode = AUTO_DEVICE;
    return open_h264(NVENC, w, h, fps);
}

static bool init_video(int width, int height, int fps, int limit, const char *codec) {
    av_log_set_level(AV_LOG_ERROR);
    // Fit within a 16:9 bounding box. Keep the aspect of portrait and ultrawide windows.
    double ratio = FFMIN(1.0, FFMIN((double)limit / height, limit * 16.0 / (9 * width)));
    int w = FFMAX(2, (int)(width * ratio) & ~1);
    int h = FFMAX(2, (int)(height * ratio) & ~1);
    bool preview = !strcmp(codec, "preview");
    if (!preview && strcmp(codec, "jpeg") &&
        ((!strcmp(codec, "auto") && open_nvenc(w, h, fps)) || open_h264(X264, w, h, fps))) {
        pkt = av_packet_alloc();
        // The next keyframe starts a new H.264 sequence. Unlike periodic
        // keyframes it may have a different size, profile or level.
        if (!pkt || (pts && !record(STATUS, "video-reset", 11)))
            return false;
    } else {
        av_buffer_unref(&cuda);
        format = JPEG;
        jpeg = tjInitCompress();
        if (!jpeg)
            return false;
    }
    frame = av_frame_alloc();
    if (!frame)
        return false;
    frame->format = enc ? enc->pix_fmt : AV_PIX_FMT_BGRA;
    frame->width = w;
    frame->height = h;
    if (av_frame_get_buffer(frame, 32) < 0)
        return false;
    scale = sws_getContext(width, height, AV_PIX_FMT_BGRA, w, h, frame->format,
                           preview ? SWS_AREA : SWS_FAST_BILINEAR, NULL, NULL, NULL);
    if (scale && enc) {
        const int *matrix = sws_getCoefficients(SWS_CS_ITU709);
        if (sws_setColorspaceDetails(scale, matrix, 1, matrix, 0, 0, 1 << 16, 1 << 16) < 0)
            return false;
        frame->colorspace = enc->colorspace;
        frame->color_range = enc->color_range;
    }
    return scale != NULL;
}

bool video(XImage *img, int fps, int height, const char *codec) {
    if (!scale && !init_video(img->width, img->height, fps, height, codec))
        return false;
    const uint8_t *src[] = {(uint8_t *)img->data};
    int stride[] = {img->bytes_per_line};
    if (av_frame_make_writable(frame) < 0 ||
        sws_scale(scale, src, stride, 0, img->height, frame->data, frame->linesize) < 0)
        return false;
    if (format == JPEG) {
        unsigned char *data = NULL;
        unsigned long size = 0;
        bool ok = tjCompress2(jpeg, frame->data[0], frame->width, frame->linesize[0], frame->height,
                              TJPF_BGRA, &data, &size, TJSAMP_420, 83, TJFLAG_FASTDCT) == 0 &&
                  record(KEY | JPEG, data, size);
        tjFree(data);
        return ok;
    }
    frame->pts = pts++;
    if (avcodec_send_frame(enc, frame) < 0 || avcodec_receive_packet(enc, pkt) < 0)
        return false;
    bool ok = record(format | (pkt->flags & AV_PKT_FLAG_KEY ? KEY : 0), pkt->data, pkt->size);
    av_packet_unref(pkt);
    return ok;
}
