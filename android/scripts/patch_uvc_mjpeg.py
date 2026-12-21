#!/usr/bin/env python3
"""
Patches shiyinghan/UVCAndroid 1.0.13 native MJPEG pipeline for razor-sharp 30 fps text:
  1. ConvertHelper.cpp:
     - Scans for SOI (0xFF 0xD8) marker inside buffer
     - Uses TJFLAG_ACCURATEDCT (accurate IDCT + fancy chroma upsampling for crisp 1-2px text)
     - Reuses a single mutex-guarded tjhandle across frames (avoids per-frame tjInit/tjDestroy overhead)
     - Accepts TJERR_WARNING (decoded pixels are valid; libjpeg-turbo 2.1.2 returns -1 on warnings!)
     - Logs first 6 fatal errors via LOGW
  2. frame-mjpeg.c:
     - Scans for SOI (0xFF 0xD8)
     - Keeps insert_huff_tables() for cameras without DHT
     - Uses JDCT_ISLOW + fancy upsampling for sharp text
     - Accepts partial frames (>= 50% scanlines decoded) on premature end
     - Logs first 6 libjpeg fatal errors via LOGW
  3. UVCPreview.cpp:
     - Logs first received frame metadata per preview session
     - Calls uvc_mjpeg2rgbx_tj() with automatic sticky fallback to uvc_mjpeg2rgbx() (libjpeg + Huffman)
     - Skips redundant 4.92MB RGBX draw_preview_one() memcpy to unused offscreen Surface when
       mFrameCallbackObj is active, cutting per-frame latency in half so 30fps MJPEG isn't halved to 15fps
"""
import os
import sys


def replace_exact(path, old, new, label):
    with open(path, "r", encoding="utf-8", errors="ignore") as f:
        text = f.read()
    norm = text.replace("\r\n", "\n")
    old_n = old.replace("\r\n", "\n")
    new_n = new.replace("\r\n", "\n")
    if old_n not in norm:
        raise RuntimeError(f"[{label}] Target snippet not found in {path}")
    patched = norm.replace(old_n, new_n, 1)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(patched)
    print(f"[OK] Patched {label} in {os.path.basename(path)}")


def patch_convert_helper(root):
    p = os.path.join(root, "libuvccamera/src/main/jni/UVCCamera/ConvertHelper.cpp")
    old_inc = """#include "ConvertHelper.h"
"""
    new_inc = """#include "ConvertHelper.h"
#include <pthread.h>
"""
    replace_exact(p, old_inc, new_inc, "ConvertHelper.include_pthread")

    old = """int convert_mjpeg_to_rgbx_tj(void *in, int inSize, void *out, int width, int height) {
    int retval = UVC_SUCCESS;
    int flags = 0;
    int pixelFormat = TJPF_RGBX;
    tjhandle tjInstance = NULL;
    int inSubsamp, inColorspace;
    int _width, _height;
    const unsigned char *jpegBuf = (const unsigned char *) (in);
    unsigned char *dstBuf = (unsigned char *) (out);

    if ((tjInstance = tjInitDecompress()) == NULL) {
        THROW_TJ("initializing decompressor");
    }

    if (tjDecompressHeader3(tjInstance, jpegBuf, inSize, &_width, &_height,
                            &inSubsamp, &inColorspace) < 0) {
        DEBUG_TJ("reading JPEG header failed");
        retval = UVC_ERROR_INVALID_PARAM;
        goto fail;
    }

    if (_width != width || _height != height) {
        DEBUG_TJ("reading JPEG header error size");
        retval = UVC_ERROR_INVALID_PARAM;
        goto fail;
    }

//    LOGI("Image:  %d x %d pixels, %s subsampling, %s colorspace\\n",
//         out->width, out->height,
//           subsampName[inSubsamp], colorspaceName[inColorspace]);

    // will cause memory overflow
//    if ((out->data = (unsigned char *) tjAlloc(tjBufSizeYUV2(width, padding, height, outSubsamp))) ==NULL)
//        THROW_UNIX("allocating uncompressed image buffer");

    if (tjDecompress2(tjInstance, jpegBuf, inSize, dstBuf, width, 0,
                      height, pixelFormat, flags) < 0) {
        DEBUG_TJ("decompressing JPEG image");
        retval = UVC_ERROR_INVALID_PARAM;
        goto fail;
    }
    tjDestroy(tjInstance);
    tjInstance = NULL;
    return retval;

    fail:
    tjDestroy(tjInstance);
    tjInstance = NULL;
    return retval;
}"""

    new = """static pthread_mutex_t s_tj_mutex = PTHREAD_MUTEX_INITIALIZER;
static tjhandle s_tj_handle = NULL;

int convert_mjpeg_to_rgbx_tj(void *in, int inSize, void *out, int width, int height) {
    static int s_hdr_err_logs = 0;
    static int s_dec_err_logs = 0;
    int retval = UVC_SUCCESS;
    int flags = TJFLAG_ACCURATEDCT;
    int pixelFormat = TJPF_RGBX;
    int inSubsamp, inColorspace;
    int _width = 0, _height = 0;
    const unsigned char *jpegBuf = (const unsigned char *) (in);
    unsigned char *dstBuf = (unsigned char *) (out);

    if (!jpegBuf || !dstBuf || inSize < 4) {
        return UVC_ERROR_INVALID_PARAM;
    }

    // Scan for JPEG SOI (0xFF 0xD8) in case USB payload has leading padding bytes
    int soiOff = 0;
    int scanLim = inSize < 256 ? (inSize - 1) : 255;
    while (soiOff < scanLim && !(jpegBuf[soiOff] == 0xFF && jpegBuf[soiOff + 1] == 0xD8)) {
        soiOff++;
    }
    if (soiOff < scanLim && jpegBuf[soiOff] == 0xFF && jpegBuf[soiOff + 1] == 0xD8) {
        jpegBuf += soiOff;
        inSize -= soiOff;
    }

    pthread_mutex_lock(&s_tj_mutex);
    if (s_tj_handle == NULL) {
        s_tj_handle = tjInitDecompress();
        if (s_tj_handle == NULL) {
            pthread_mutex_unlock(&s_tj_mutex);
            return UVC_ERROR_NO_MEM;
        }
    }
    tjhandle tjInstance = s_tj_handle;

    if (tjDecompressHeader3(tjInstance, jpegBuf, inSize, &_width, &_height,
                            &inSubsamp, &inColorspace) < 0) {
        if (s_hdr_err_logs < 6) {
            s_hdr_err_logs++;
            LOGW("MJPEG tjHeader fail len=%d head=%02x%02x%02x%02x: %s",
                 inSize, jpegBuf[0], jpegBuf[1], jpegBuf[2], jpegBuf[3],
                 tjGetErrorStr2(tjInstance));
        }
        retval = UVC_ERROR_INVALID_PARAM;
        goto done;
    }

    if (_width != width || _height != height) {
        if (s_hdr_err_logs < 6) {
            s_hdr_err_logs++;
            LOGW("MJPEG size mismatch got=%dx%d exp=%dx%d", _width, _height, width, height);
        }
        retval = UVC_ERROR_INVALID_PARAM;
        goto done;
    }

    if (tjDecompress2(tjInstance, jpegBuf, inSize, dstBuf, width, 0,
                      height, pixelFormat, flags) < 0) {
        // libjpeg-turbo 2.1.2 returns -1 on non-fatal warnings (e.g. truncated tail / extraneous bytes on MTK USB)
        if (tjGetErrorCode(tjInstance) == TJERR_WARNING) {
            retval = UVC_SUCCESS;
        } else {
            if (s_dec_err_logs < 6) {
                s_dec_err_logs++;
                LOGW("MJPEG tjDecompress2 fatal len=%d %dx%d: %s",
                     inSize, width, height, tjGetErrorStr2(tjInstance));
            }
            retval = UVC_ERROR_INVALID_PARAM;
            goto done;
        }
    }

    done:
    pthread_mutex_unlock(&s_tj_mutex);
    return retval;
}"""
    replace_exact(p, old, new, "ConvertHelper.convert_mjpeg_to_rgbx_tj")


def patch_frame_mjpeg(root):
    p = os.path.join(root, "libuvccamera/src/main/jni/libuvc/src/frame-mjpeg.c")
    old_err = """static void _error_exit(j_common_ptr dinfo) {
    struct error_mgr *myerr = (struct error_mgr *) dinfo->err;
#ifndef NDEBUG
#if (defined(ANDROID) || defined(__ANDROID__))
    char err_msg[1024];
    (*dinfo->err->format_message)(dinfo, err_msg);
    err_msg[1023] = 0;
    LOGW("err=%s", err_msg);
#else
    (*dinfo->err->output_message)(dinfo);
#endif
#endif
    longjmp(myerr->jmp, 1);
}"""

    new_err = """static void _error_exit(j_common_ptr dinfo) {
    struct error_mgr *myerr = (struct error_mgr *) dinfo->err;
#if (defined(ANDROID) || defined(__ANDROID__))
    static int s_libjpeg_err_logs = 0;
    if (s_libjpeg_err_logs < 6) {
        s_libjpeg_err_logs++;
        char err_msg[256];
        (*dinfo->err->format_message)(dinfo, err_msg);
        err_msg[255] = 0;
        LOGW("MJPEG libjpeg err=%s", err_msg);
    }
#endif
    longjmp(myerr->jmp, 1);
}"""
    replace_exact(p, old_err, new_err, "frame-mjpeg._error_exit")

    old_conv = """static uvc_error_t uvc_mjpeg_convert(uvc_frame_t *in, uvc_frame_t *out) {
    struct jpeg_decompress_struct dinfo;
    struct error_mgr jerr;
    size_t lines_read;
    dinfo.err = jpeg_std_error(&jerr.super);
    jerr.super.error_exit = _error_exit;

    if (setjmp(jerr.jmp)) {
        goto fail;
    }

    jpeg_create_decompress(&dinfo);
//    jpeg_mem_src(&dinfo, in->data, in->actual_bytes/*in->data_bytes*/);
    jpeg_mem_src(&dinfo, in->data, in->data_bytes);
    jpeg_read_header(&dinfo, TRUE);

    if (dinfo.dc_huff_tbl_ptrs[0] == NULL) {
        /* This frame is missing the Huffman tables: fill in the standard ones */
        insert_huff_tables(&dinfo);
    }

    if (out->frame_format == UVC_FRAME_FORMAT_RGB)
        dinfo.out_color_space = JCS_RGB;
    else if (out->frame_format == UVC_FRAME_FORMAT_GRAY8)
        dinfo.out_color_space = JCS_GRAYSCALE;
    else if (out->frame_format == UVC_FRAME_FORMAT_BGR)
        dinfo.out_color_space = JCS_EXT_BGR;
    else if (out->frame_format == UVC_FRAME_FORMAT_RGB565)
        dinfo.out_color_space = JCS_RGB565;
    else if (out->frame_format == UVC_FRAME_FORMAT_RGBX)
        dinfo.out_color_space = JCS_EXT_RGBA;
    else
        goto fail;

    dinfo.dct_method = JDCT_IFAST;

    jpeg_start_decompress(&dinfo);

    int num_scanlines, i;
    unsigned char *buffer[MAX_READLINE];

    // local copy
    uint8_t *data = out->data;
    const int out_step = out->step;

    lines_read = 0;
//    out->actual_bytes = 0;	// XXX
    if (dinfo.output_height == out->height) {
        for (; dinfo.output_scanline < dinfo.output_height;) {
            buffer[0] = data + (lines_read) * out_step;
            for (i = 1; i < MAX_READLINE; i++)
                buffer[i] = buffer[i - 1] + out_step;
            num_scanlines = jpeg_read_scanlines(&dinfo, buffer, MAX_READLINE);
            lines_read += num_scanlines;
        }
//        out->actual_bytes = in->width * in->height * 3;	// XXX
    }

    jpeg_finish_decompress(&dinfo);
    jpeg_destroy_decompress(&dinfo);
    return lines_read == out->height ? UVC_SUCCESS : UVC_ERROR_OTHER;    // XXX

    fail:
    jpeg_destroy_decompress(&dinfo);
    return UVC_ERROR_OTHER;
}"""

    new_conv = """static uvc_error_t uvc_mjpeg_convert(uvc_frame_t *in, uvc_frame_t *out) {
    struct jpeg_decompress_struct dinfo;
    struct error_mgr jerr;
    volatile size_t lines_read = 0;
    const unsigned char *src = (const unsigned char *) in->data;
    size_t src_len = in->data_bytes;
    if (!src || src_len < 4) {
        return UVC_ERROR_INVALID_PARAM;
    }
    // Scan for JPEG SOI (0xFF 0xD8)
    size_t soi = 0;
    size_t lim = src_len < 256 ? (src_len - 1) : 255;
    while (soi < lim && !(src[soi] == 0xFF && src[soi + 1] == 0xD8)) {
        soi++;
    }
    if (soi < lim && src[soi] == 0xFF && src[soi + 1] == 0xD8) {
        src += soi;
        src_len -= soi;
    }

    dinfo.err = jpeg_std_error(&jerr.super);
    jerr.super.error_exit = _error_exit;

    if (setjmp(jerr.jmp)) {
        goto fail;
    }

    jpeg_create_decompress(&dinfo);
    jpeg_mem_src(&dinfo, (unsigned char *) src, src_len);
    jpeg_read_header(&dinfo, TRUE);

    if (dinfo.dc_huff_tbl_ptrs[0] == NULL) {
        /* This frame is missing the Huffman tables: fill in the standard ones */
        insert_huff_tables(&dinfo);
    }

    if (out->frame_format == UVC_FRAME_FORMAT_RGB)
        dinfo.out_color_space = JCS_RGB;
    else if (out->frame_format == UVC_FRAME_FORMAT_GRAY8)
        dinfo.out_color_space = JCS_GRAYSCALE;
    else if (out->frame_format == UVC_FRAME_FORMAT_BGR)
        dinfo.out_color_space = JCS_EXT_BGR;
    else if (out->frame_format == UVC_FRAME_FORMAT_RGB565)
        dinfo.out_color_space = JCS_RGB565;
    else if (out->frame_format == UVC_FRAME_FORMAT_RGBX)
        dinfo.out_color_space = JCS_EXT_RGBA;
    else
        goto fail;

    dinfo.dct_method = JDCT_ISLOW;
    dinfo.do_fancy_upsampling = TRUE;

    jpeg_start_decompress(&dinfo);

    int num_scanlines, i;
    unsigned char *buffer[MAX_READLINE];

    uint8_t *data = out->data;
    const int out_step = out->step;
    const size_t max_lines = (dinfo.output_height <= out->height) ? dinfo.output_height : out->height;

    lines_read = 0;
    if (dinfo.output_width <= out->width && max_lines > 0) {
        while (dinfo.output_scanline < max_lines) {
            size_t rem = max_lines - lines_read;
            int batch = (int) (rem < MAX_READLINE ? rem : MAX_READLINE);
            buffer[0] = data + (lines_read) * out_step;
            for (i = 1; i < batch; i++)
                buffer[i] = buffer[i - 1] + out_step;
            num_scanlines = jpeg_read_scanlines(&dinfo, buffer, batch);
            if (num_scanlines <= 0) break;
            lines_read += (size_t) num_scanlines;
        }
    }

    jpeg_finish_decompress(&dinfo);
    jpeg_destroy_decompress(&dinfo);
    return lines_read >= (out->height / 2) ? UVC_SUCCESS : UVC_ERROR_OTHER;

    fail:
    jpeg_destroy_decompress(&dinfo);
    if (lines_read >= (out->height / 2)) {
        return UVC_SUCCESS;
    }
    return UVC_ERROR_OTHER;
}"""
    replace_exact(p, old_conv, new_conv, "frame-mjpeg.uvc_mjpeg_convert")


def patch_uvc_preview(root):
    p = os.path.join(root, "libuvccamera/src/main/jni/UVCCamera/UVCPreview.cpp")
    old_cb = """    if (LIKELY(preview->isRunning())) {
        uvc_frame_t *copy = preview->get_frame(frame->data_bytes);"""
    new_cb = """    if (LIKELY(preview->isRunning())) {
        static int s_first_cb_logs = 0;
        if (UNLIKELY(s_first_cb_logs < 3)) {
            s_first_cb_logs++;
            const uint8_t *b = (const uint8_t *) frame->data;
            LOGI("UVC rx frame #%d fmt=%d %dx%d bytes=%zu head=%02x%02x%02x%02x",
                 s_first_cb_logs, (int) frame->frame_format,
                 (int) frame->width, (int) frame->height, frame->data_bytes,
                 frame->data_bytes > 0 ? b[0] : 0,
                 frame->data_bytes > 1 ? b[1] : 0,
                 frame->data_bytes > 2 ? b[2] : 0,
                 frame->data_bytes > 3 ? b[3] : 0);
        }
        uvc_frame_t *copy = preview->get_frame(frame->data_bytes);"""
    replace_exact(p, old_cb, new_cb, "UVCPreview.uvc_preview_frame_callback")

    old_mjpeg = """        if (frameFormatType == UVC_VS_FRAME_MJPEG) {
            // MJPEG mode
            for (; LIKELY(isRunning());) {
                frame_mjpeg = waitPreviewFrame();
                if (LIKELY(frame_mjpeg)) {
//                    frame = get_frame(frame_mjpeg->width * frame_mjpeg->height * 2);
                    frame = get_frame(
                            frame_mjpeg->width * frame_mjpeg->height * PREVIEW_PIXEL_BYTES);
//                    c_start = clock();
                    result = uvc_mjpeg2rgbx_tj(frame_mjpeg, frame);   // MJPEG => yuyv
//                    c_end = clock();
//                    LOGI("uvc_mjpeg2yuyv time: %f", (double) (c_end - c_start) / CLOCKS_PER_SEC);
                    if (LIKELY(!result)) {
                        draw_preview_one(frame, &mPreviewWindow);
                        if (!addCaptureFrame(frame)) {
                            recycle_frame(frame);
                        }
                    } else {
                        recycle_frame(frame);
                    }
                    recycle_frame(frame_mjpeg);
                }
            }
        } else {
            // yuvyv mode
            for (; LIKELY(isRunning());) {
                frame_yuv = waitPreviewFrame();
                if (LIKELY(frame_yuv)) {
                    frame = get_frame(frame_yuv->width * frame_yuv->height * PREVIEW_PIXEL_BYTES);
//                    c_start = clock();
                    result = uvc_yuyv2rgbx(frame_yuv, frame);   // YUYV => RGBX
//                    c_end = clock();
//                    LOGI("uvc_yuyv2rgbx time: %f", (double) (c_end - c_start) / CLOCKS_PER_SEC);

                    if (LIKELY(!result)) {
                        draw_preview_one(frame, &mPreviewWindow);
                        if (!addCaptureFrame(frame)) {
                            recycle_frame(frame);
                        }
                    } else {
                        recycle_frame(frame);
                    }
                    recycle_frame(frame_yuv);
                }
            }
        }"""

    new_mjpeg = """        if (frameFormatType == UVC_VS_FRAME_MJPEG) {
            // MJPEG mode (v2.16: sticky libjpeg fallback + skip unused offscreen surface copy)
            bool prefer_libjpeg = false;
            int tj_consec_fails = 0;
            for (; LIKELY(isRunning());) {
                frame_mjpeg = waitPreviewFrame();
                if (LIKELY(frame_mjpeg)) {
                    frame = get_frame(
                            frame_mjpeg->width * frame_mjpeg->height * PREVIEW_PIXEL_BYTES);
                    if (!prefer_libjpeg) {
                        result = uvc_mjpeg2rgbx_tj(frame_mjpeg, frame);
                        if (UNLIKELY(result)) {
                            result = uvc_mjpeg2rgbx(frame_mjpeg, frame);
                            if (LIKELY(!result)) {
                                tj_consec_fails++;
                                if (tj_consec_fails >= 3) {
                                    prefer_libjpeg = true;
                                    LOGI("MJPEG switched to sticky libjpeg+Huffman decoder");
                                }
                            }
                        } else {
                            tj_consec_fails = 0;
                        }
                    } else {
                        result = uvc_mjpeg2rgbx(frame_mjpeg, frame);
                    }
                    if (LIKELY(!result)) {
                        if (!mFrameCallbackObj) {
                            draw_preview_one(frame, &mPreviewWindow);
                        }
                        if (!addCaptureFrame(frame)) {
                            recycle_frame(frame);
                        }
                    } else {
                        recycle_frame(frame);
                    }
                    recycle_frame(frame_mjpeg);
                }
            }
        } else {
            // YUYV mode (skip unused offscreen surface copy when IFrameCallback is active)
            for (; LIKELY(isRunning());) {
                frame_yuv = waitPreviewFrame();
                if (LIKELY(frame_yuv)) {
                    frame = get_frame(frame_yuv->width * frame_yuv->height * PREVIEW_PIXEL_BYTES);
                    result = uvc_yuyv2rgbx(frame_yuv, frame);
                    if (LIKELY(!result)) {
                        if (!mFrameCallbackObj) {
                            draw_preview_one(frame, &mPreviewWindow);
                        }
                        if (!addCaptureFrame(frame)) {
                            recycle_frame(frame);
                        }
                    } else {
                        recycle_frame(frame);
                    }
                    recycle_frame(frame_yuv);
                }
            }
        }"""
    replace_exact(p, old_mjpeg, new_mjpeg, "UVCPreview.do_preview_mjpeg_and_skip_surface")


def main():
    if len(sys.argv) < 2:
        print("Usage: patch_uvc_mjpeg.py <UVCAndroid_root>")
        sys.exit(1)
    root = sys.argv[1]
    patch_convert_helper(root)
    patch_frame_mjpeg(root)
    patch_uvc_preview(root)
    print("[DONE] All UVCAndroid MJPEG v2.16 patches applied cleanly.")


if __name__ == "__main__":
    main()
