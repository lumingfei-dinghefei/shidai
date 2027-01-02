package com.dinghefei.shidai;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.database.Cursor;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.Charset;
import java.nio.ByteBuffer;
import java.util.Iterator;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.GZIPInputStream;

/**
 * window.Android bridge. Contract: ~/workspace/shi-dai-app/CONTRACT.md
 * httpAsync runs on a background pool and reports through
 * window.__onHttpResult(cbId, jsonString) so the WebView JS thread stays
 * free (a synchronous bridge call froze clicks, e.g. the cancel button,
 * for the whole request). httpGet/httpHead remain for compatibility.
 * download/pickFile are async and report through window callbacks.
 */
public class JsBridge {
    static final String DEFAULT_UA =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/120.0.6099.230 Mobile Safari/537.36";
    private static final int MAX_BODY = 3 * 1024 * 1024;
    private static final long MAX_PICK = 60L * 1024 * 1024;
    static final int REQ_PICK = 4101;

    private final Activity activity;
    private final WebView webView;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService pool = Executors.newFixedThreadPool(6);
    private volatile String pendingShareText = null;
    private DouyinWeb douyinWeb = null;
    private WeiboWeb weiboWeb = null;

    void setDouyinWeb(DouyinWeb douyinWeb) { this.douyinWeb = douyinWeb; }
    void setWeiboWeb(WeiboWeb weiboWeb) { this.weiboWeb = weiboWeb; }

    public JsBridge(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
    }

    void setPendingShareText(String text) { pendingShareText = text; }
    String peekPendingShareText() { return pendingShareText; }
    void clearPendingShareText() { pendingShareText = null; }

    // ---------- JS helpers ----------
    void evalJs(final String script) {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                webView.evaluateJavascript(script, null);
            }
        });
    }

    private void toastOnMain(final String text) {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                Toast.makeText(activity, text, Toast.LENGTH_SHORT).show();
            }
        });
    }

    // ---------- async HTTP (JS thread stays free; cancel button works) ----------
    @JavascriptInterface
    public void httpAsync(final String method, final String url,
                          final String headersJson, final String cbId) {
        pool.execute(new Runnable() {
            @Override public void run() {
                String json;
                try {
                    json = "head".equals(method)
                            ? httpHead(url, headersJson)
                            : httpGet(url, headersJson);
                } catch (Exception e) {
                    json = resultJson(0, url, null, "", String.valueOf(e));
                }
                evalJs("window.__onHttpResult && window.__onHttpResult("
                        + JSONObject.quote(cbId) + "," + JSONObject.quote(json) + ")");
            }
        });
    }

    // ---------- synchronous HTTP (kept for compatibility; run via httpAsync) ----------
    private HttpURLConnection open(String url, String headersJson, String method) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(10000);
        conn.setReadTimeout(20000);
        conn.setRequestMethod(method);
        conn.setRequestProperty("User-Agent", DEFAULT_UA);
        conn.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");
        conn.setRequestProperty("Accept", "*/*");
        if (headersJson != null && headersJson.trim().length() > 0) {
            try {
                JSONObject h = new JSONObject(headersJson);
                Iterator<String> keys = h.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    String v = h.optString(k, "");
                    if (v.length() > 0) conn.setRequestProperty(k, v);
                }
            } catch (Exception ignored) { }
        }
        return conn;
    }

    private static boolean isRedirect(int status) {
        return status == 301 || status == 302 || status == 303 || status == 307 || status == 308;
    }

    private static String resolveLocation(String base, String loc) throws Exception {
        return new URL(new URL(base), loc).toString();
    }

    private static InputStream bodyStream(HttpURLConnection conn, int status) throws Exception {
        InputStream in = null;
        try {
            in = (status >= 400) ? conn.getErrorStream() : conn.getInputStream();
        } catch (Exception e) {
            in = conn.getErrorStream();
        }
        if (in == null) return null;
        String enc = conn.getContentEncoding();
        if (enc != null && enc.toLowerCase(Locale.US).contains("gzip")) {
            return new GZIPInputStream(in);
        }
        return in;
    }

    private static String charsetOf(String contentType) {
        if (contentType != null) {
            String[] parts = contentType.split(";");
            for (String p : parts) {
                String t = p.trim().toLowerCase(Locale.US);
                if (t.startsWith("charset=")) {
                    String cs = t.substring("charset=".length()).replace("\"", "").trim();
                    try { Charset.forName(cs); return cs; } catch (Exception ignored) { }
                }
            }
        }
        return "UTF-8";
    }

    @JavascriptInterface
    public String httpGet(String url, String headersJson) {
        try {
            String current = url;
            for (int hop = 0; hop <= 8; hop++) {
                HttpURLConnection conn = open(current, headersJson, "GET");
                int status = conn.getResponseCode();
                if (isRedirect(status)) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (loc == null || hop == 8) {
                        return resultJson(status, current, conn.getContentType(), "", null);
                    }
                    current = resolveLocation(current, loc);
                    continue;
                }
                String contentType = conn.getContentType();
                InputStream in = bodyStream(conn, status);
                String body = "";
                if (in != null) {
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        int room = MAX_BODY - bos.size();
                        if (room <= 0) break;
                        bos.write(buf, 0, Math.min(n, room));
                        if (bos.size() >= MAX_BODY) break;
                    }
                    in.close();
                    body = new String(bos.toByteArray(), charsetOf(contentType));
                }
                conn.disconnect();
                return resultJson(status, current, contentType, body, null);
            }
            return resultJson(0, url, null, "", "重定向次数过多");
        } catch (Exception e) {
            return resultJson(0, url, null, "", String.valueOf(e));
        }
    }

    private String resultJson(int status, String finalUrl, String contentType, String body, String error) {
        try {
            JSONObject o = new JSONObject();
            o.put("status", status);
            o.put("finalUrl", finalUrl == null ? "" : finalUrl);
            o.put("contentType", contentType == null ? "" : contentType);
            o.put("body", body == null ? "" : body);
            if (error != null) o.put("error", error);
            return o.toString();
        } catch (Exception e) {
            return "{\"status\":0,\"error\":\"json encode failed\"}";
        }
    }

    @JavascriptInterface
    public String httpHead(String url, String headersJson) {
        try {
            String current = url;
            for (int hop = 0; hop <= 8; hop++) {
                HttpURLConnection conn = open(current, headersJson, "HEAD");
                // HEAD 探活单独短读超时：部分 CDN（如 TikTok aweme）对 HEAD
                // 会挂起不回，5 秒没响应就走下面的 Range GET 回退，避免
                // 多条直链探活把 75 秒解析上限耗光。
                conn.setReadTimeout(5000);
                int status = conn.getResponseCode();
                if (isRedirect(status)) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (loc == null || hop == 8) return headJson(status, current, null, -1, null);
                    current = resolveLocation(current, loc);
                    continue;
                }
                String ct = conn.getContentType();
                long len = conn.getContentLengthLong();
                conn.disconnect();
                if (status == 403 || status == 405 || status == 501) {
                    // HEAD refused: fall back to a 1-byte Range GET probe.
                    return rangeProbe(current, headersJson);
                }
                return headJson(status, current, ct, len, null);
            }
            return headJson(0, url, null, -1, "重定向次数过多");
        } catch (Exception e) {
            try {
                return rangeProbe(url, headersJson);
            } catch (Exception e2) {
                return headJson(0, url, null, -1, String.valueOf(e2));
            }
        }
    }

    private String rangeProbe(String url, String headersJson) throws Exception {
        String current = url;
        for (int hop = 0; hop <= 8; hop++) {
            JSONObject h;
            try { h = (headersJson == null || headersJson.trim().length() == 0)
                    ? new JSONObject() : new JSONObject(headersJson); }
            catch (Exception e) { h = new JSONObject(); }
            h.put("Range", "bytes=0-0");
            HttpURLConnection conn = open(current, h.toString(), "GET");
            int status = conn.getResponseCode();
            if (isRedirect(status)) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || hop == 8) return headJson(status, current, null, -1, null);
                current = resolveLocation(current, loc);
                continue;
            }
            String ct = conn.getContentType();
            long len = -1;
            String range = conn.getHeaderField("Content-Range"); // bytes 0-0/12345
            if (range != null && range.contains("/")) {
                try { len = Long.parseLong(range.substring(range.lastIndexOf('/') + 1).trim()); }
                catch (Exception ignored) { }
            }
            if (len < 0 && status == 200) len = conn.getContentLengthLong();
            try {
                InputStream in = bodyStream(conn, status);
                if (in != null) in.close();
            } catch (Exception ignored) { }
            conn.disconnect();
            return headJson(status, current, ct, len, null);
        }
        return headJson(0, url, null, -1, "重定向次数过多");
    }

    private String headJson(int status, String finalUrl, String contentType, long len, String error) {
        try {
            JSONObject o = new JSONObject();
            o.put("status", status);
            o.put("finalUrl", finalUrl == null ? "" : finalUrl);
            o.put("contentType", contentType == null ? "" : contentType);
            o.put("contentLength", len);
            if (error != null) o.put("error", error);
            return o.toString();
        } catch (Exception e) {
            return "{\"status\":0,\"error\":\"json encode failed\"}";
        }
    }

    // ---------- download (async, MediaStore) ----------
    @JavascriptInterface
    public String download(final String url, final String headersJson,
                           final String fileName, final String mime, final String kind) {
        final String taskId = UUID.randomUUID().toString();
        pool.execute(new Runnable() {
            @Override public void run() {
                Uri dest = null;
                try {
                    String current = url;
                    HttpURLConnection conn = null;
                    int status = 0;
                    for (int hop = 0; hop <= 8; hop++) {
                        conn = open(current, headersJson, "GET");
                        conn.setReadTimeout(60000);
                        status = conn.getResponseCode();
                        if (isRedirect(status)) {
                            String loc = conn.getHeaderField("Location");
                            conn.disconnect();
                            if (loc == null) break;
                            current = resolveLocation(current, loc);
                            continue;
                        }
                        break;
                    }
                    if (conn == null || status < 200 || status >= 300) {
                        throw new Exception("下载失败，HTTP " + status);
                    }
                    String realMime = (mime != null && mime.length() > 0) ? mime : conn.getContentType();
                    if (realMime != null && realMime.contains(";")) {
                        realMime = realMime.substring(0, realMime.indexOf(';')).trim();
                    }
                    String safeName = sanitizeFileName(fileName, realMime);
                    long total = conn.getContentLengthLong();
                    dest = insertMedia(safeName, realMime, kind);
                    OutputStream out = openDest(dest, safeName, kind);
                    InputStream in = bodyStream(conn, status);
                    if (in == null) throw new Exception("服务器没有返回内容");
                    byte[] buf = new byte[65536];
                    long doneBytes = 0;
                    int lastPct = -1;
                    long lastAt = 0;
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        out.write(buf, 0, n);
                        doneBytes += n;
                        int pct = total > 0 ? (int) (doneBytes * 100 / total) : -1;
                        long now = System.currentTimeMillis();
                        if (pct != lastPct && (now - lastAt > 200 || pct == 100)) {
                            lastPct = pct; lastAt = now;
                            onDownload(taskId, pct, false, null, null, doneBytes);
                        }
                    }
                    in.close();
                    out.flush();
                    out.close();
                    conn.disconnect();
                    publishMedia(dest);
                    onDownload(taskId, 100, true, null, safeName, doneBytes);
                } catch (Exception e) {
                    if (dest != null) deleteMedia(dest);
                    onDownload(taskId, -1, true, String.valueOf(e.getMessage() == null ? e : e.getMessage()), null, 0);
                }
            }
        });
        return taskId;
    }

    // ---------- extract audio track from a remote video (async) ----------
    // 空间版在浏览器里从视频 Blob 提取 MP3；应用版下载经桥落盘、不回 Blob，
    // WebView fetch 又被 CDN 跨域拦，所以原生抽音频轨：下到缓存 -> MediaExtractor
    // 找音频轨 -> MediaMuxer 原样封装 m4a（不重编码）-> 存 Music/拾袋。
    // 进度复用 window.__onDownload(taskId, ...) 回调。
    @JavascriptInterface
    public String extractAudio(final String url, final String headersJson, final String fileName) {
        final String taskId = UUID.randomUUID().toString();
        pool.execute(new Runnable() {
            @Override public void run() {
                File tmpVideo = null;
                File tmpAudio = null;
                Uri dest = null;
                MediaExtractor extractor = null;
                MediaMuxer muxer = null;
                try {
                    // 1) 下载视频到缓存（带解析器登记的请求头，跟随重定向）
                    tmpVideo = File.createTempFile("shidai-v-", ".tmp", activity.getCacheDir());
                    String current = url;
                    HttpURLConnection conn = null;
                    int status = 0;
                    for (int hop = 0; hop <= 8; hop++) {
                        conn = open(current, headersJson, "GET");
                        conn.setReadTimeout(60000);
                        status = conn.getResponseCode();
                        if (isRedirect(status)) {
                            String loc = conn.getHeaderField("Location");
                            conn.disconnect();
                            if (loc == null) break;
                            current = resolveLocation(current, loc);
                            continue;
                        }
                        break;
                    }
                    if (conn == null || status < 200 || status >= 300) {
                        throw new Exception("提取音频失败，视频下载 HTTP " + status);
                    }
                    long total = conn.getContentLengthLong();
                    InputStream in = bodyStream(conn, status);
                    if (in == null) throw new Exception("服务器没有返回内容");
                    OutputStream fout = new FileOutputStream(tmpVideo);
                    byte[] buf = new byte[65536];
                    long doneBytes = 0;
                    int lastPct = -1;
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        fout.write(buf, 0, n);
                        doneBytes += n;
                        int pct = total > 0 ? (int) (doneBytes * 70 / total) : -1;
                        if (pct != lastPct) { lastPct = pct; onDownload(taskId, pct, false, null, null, doneBytes); }
                    }
                    in.close();
                    fout.flush();
                    fout.close();
                    conn.disconnect();

                    // 2) 找音频轨并封装成 m4a
                    extractor = new MediaExtractor();
                    extractor.setDataSource(tmpVideo.getAbsolutePath());
                    int audioTrack = -1;
                    MediaFormat audioFormat = null;
                    long durationUs = 0;
                    for (int i = 0; i < extractor.getTrackCount(); i++) {
                        MediaFormat f = extractor.getTrackFormat(i);
                        String mime = f.getString(MediaFormat.KEY_MIME);
                        if (mime != null && mime.startsWith("audio/")) {
                            audioTrack = i;
                            audioFormat = f;
                            if (f.containsKey(MediaFormat.KEY_DURATION)) {
                                durationUs = f.getLong(MediaFormat.KEY_DURATION);
                            }
                            break;
                        }
                    }
                    if (audioTrack < 0 || audioFormat == null) {
                        throw new Exception("这条视频里没有可提取的音频轨");
                    }
                    extractor.selectTrack(audioTrack);
                    tmpAudio = File.createTempFile("shidai-a-", ".m4a", activity.getCacheDir());
                    muxer = new MediaMuxer(tmpAudio.getAbsolutePath(),
                            MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
                    int outTrack = muxer.addTrack(audioFormat);
                    muxer.start();
                    ByteBuffer sampleBuf = ByteBuffer.allocate(1024 * 1024);
                    android.media.MediaCodec.BufferInfo info = new android.media.MediaCodec.BufferInfo();
                    while (true) {
                        int sampleSize = extractor.readSampleData(sampleBuf, 0);
                        if (sampleSize < 0) break;
                        info.offset = 0;
                        info.size = sampleSize;
                        info.presentationTimeUs = extractor.getSampleTime();
                        info.flags = extractor.getSampleFlags();
                        muxer.writeSampleData(outTrack, sampleBuf, info);
                        if (durationUs > 0) {
                            int pct = 70 + (int) (info.presentationTimeUs * 25 / durationUs);
                            if (pct != lastPct && pct <= 95) {
                                lastPct = pct;
                                onDownload(taskId, pct, false, null, null, doneBytes);
                            }
                        }
                        extractor.advance();
                    }
                    muxer.stop();
                    muxer.release();
                    muxer = null;
                    extractor.release();
                    extractor = null;

                    // 3) 存进 Music/拾袋
                    String safeName = sanitizeFileName(fileName, "audio/mp4");
                    if (!safeName.toLowerCase(Locale.US).endsWith(".m4a")) {
                        int dot = safeName.lastIndexOf('.');
                        safeName = (dot > 0 ? safeName.substring(0, dot) : safeName) + ".m4a";
                    }
                    dest = insertMedia(safeName, "audio/mp4", "audio");
                    OutputStream out = openDest(dest, safeName, "audio");
                    InputStream ain = new FileInputStream(tmpAudio);
                    long audioBytes = 0;
                    while ((n = ain.read(buf)) > 0) { out.write(buf, 0, n); audioBytes += n; }
                    ain.close();
                    out.flush();
                    out.close();
                    publishMedia(dest);
                    onDownload(taskId, 100, true, null, safeName, audioBytes);
                } catch (Exception e) {
                    if (dest != null) deleteMedia(dest);
                    String msg = e.getMessage() == null ? String.valueOf(e) : e.getMessage();
                    onDownload(taskId, -1, true,
                            "提取音频失败：" + msg + "。视频本身已保存，可到工具箱用「提取音频」再试",
                            null, 0);
                } finally {
                    if (muxer != null) { try { muxer.release(); } catch (Exception ignored) { } }
                    if (extractor != null) { try { extractor.release(); } catch (Exception ignored) { } }
                    if (tmpVideo != null) tmpVideo.delete();
                    if (tmpAudio != null) tmpAudio.delete();
                }
            }
        });
        return taskId;
    }

    private void onDownload(String taskId, int percent, boolean done, String error, String savedName, long bytes) {
        evalJs("window.__onDownload&&window.__onDownload(" +
                JSONObject.quote(taskId) + "," + percent + "," + done + "," +
                (error == null ? "null" : JSONObject.quote(error)) + "," +
                (savedName == null ? "null" : JSONObject.quote(savedName)) + "," + bytes + ")");
    }

    static String sanitizeFileName(String name, String mime) {
        String s = name == null ? "" : name.trim();
        s = s.replaceAll("[\\\\/:*?\"<>|\\u0000-\\u001f]", "_");
        if (s.length() == 0) s = "shidai_" + System.currentTimeMillis();
        if (s.length() > 120) {
            int dot = s.lastIndexOf('.');
            String ext = dot > 0 ? s.substring(dot) : "";
            s = s.substring(0, 120 - ext.length()) + ext;
        }
        if (!s.contains(".") && mime != null) {
            String ext = extForMime(mime);
            if (ext.length() > 0) s = s + "." + ext;
        }
        return s;
    }

    private static String extForMime(String mime) {
        if (mime == null) return "";
        String m = mime.toLowerCase(Locale.US);
        if (m.startsWith("audio") && (m.contains("mp4") || m.contains("m4a") || m.contains("aac"))) return "m4a";
        if (m.contains("mp4")) return "mp4";
        if (m.contains("webm")) return "webm";
        if (m.contains("quicktime")) return "mov";
        if (m.contains("jpeg") || m.contains("jpg")) return "jpg";
        if (m.contains("png")) return "png";
        if (m.contains("webp")) return "webp";
        if (m.contains("gif")) return "gif";
        if (m.contains("mpeg") && m.startsWith("audio")) return "mp3";
        if (m.contains("mp4") || m.contains("m4a") || m.contains("aac")) return "m4a";
        if (m.contains("ogg")) return "ogg";
        if (m.contains("wav")) return "wav";
        return "";
    }

    private Uri collectionFor(String kind) {
        if ("video".equals(kind)) return MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
        if ("image".equals(kind)) return MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
        if ("audio".equals(kind)) return MediaStore.Audio.Media.EXTERNAL_CONTENT_URI;
        if (Build.VERSION.SDK_INT >= 29) return MediaStore.Downloads.EXTERNAL_CONTENT_URI;
        return MediaStore.Files.getContentUri("external");
    }

    private String relativeDirFor(String kind) {
        if ("video".equals(kind)) return Environment.DIRECTORY_MOVIES + "/拾袋";
        if ("image".equals(kind)) return Environment.DIRECTORY_PICTURES + "/拾袋";
        if ("audio".equals(kind)) return Environment.DIRECTORY_MUSIC + "/拾袋";
        return Environment.DIRECTORY_DOWNLOADS + "/拾袋";
    }

    private Uri insertMedia(String safeName, String mime, String kind) throws Exception {
        if (Build.VERSION.SDK_INT < 29) return null; // legacy: plain file, see openDest
        ContentValues v = new ContentValues();
        v.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
        if (mime != null && mime.length() > 0) v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        v.put(MediaStore.MediaColumns.RELATIVE_PATH, relativeDirFor(kind));
        v.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri uri = activity.getContentResolver().insert(collectionFor(kind), v);
        if (uri == null) throw new Exception("无法在系统媒体库创建文件");
        return uri;
    }

    private OutputStream openDest(Uri dest, String safeName, String kind) throws Exception {
        if (dest != null) {
            OutputStream out = activity.getContentResolver().openOutputStream(dest);
            if (out == null) throw new Exception("无法打开目标文件");
            return out;
        }
        // Android 9 and below without storage permission: best effort public dir.
        File dir = new File(Environment.getExternalStoragePublicDirectory(
                relativeDirFor(kind).split("/")[0]), "拾袋");
        if (!dir.exists()) dir.mkdirs();
        return new FileOutputStream(new File(dir, safeName));
    }

    private void publishMedia(Uri dest) {
        if (dest == null || Build.VERSION.SDK_INT < 29) return;
        try {
            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.IS_PENDING, 0);
            activity.getContentResolver().update(dest, v, null, null);
        } catch (Exception ignored) { }
    }

    private void deleteMedia(Uri dest) {
        try { activity.getContentResolver().delete(dest, null, null); } catch (Exception ignored) { }
    }

    // ---------- misc bridge ----------
    @JavascriptInterface
    public boolean isWifi() {
        try {
            ConnectivityManager cm = (ConnectivityManager)
                    activity.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            Network net = cm.getActiveNetwork();
            if (net == null) return false;
            NetworkCapabilities cap = cm.getNetworkCapabilities(net);
            return cap != null && cap.hasTransport(NetworkCapabilities.TRANSPORT_WIFI);
        } catch (Exception e) {
            return false;
        }
    }

    @JavascriptInterface
    public void copyText(final String text) {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                ClipboardManager cm = (ClipboardManager)
                        activity.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("拾袋", text == null ? "" : text));
            }
        });
    }

    @JavascriptInterface
    public void toast(String text) { toastOnMain(text == null ? "" : text); }

    @JavascriptInterface
    public String getClipboard() {
        // Clipboard reads must happen while the app is focused; JS calls this
        // from the foreground page. Run on main thread and wait briefly.
        final String[] out = new String[]{""};
        final Object lock = new Object();
        mainHandler.post(new Runnable() {
            @Override public void run() {
                try {
                    ClipboardManager cm = (ClipboardManager)
                            activity.getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null && cm.hasPrimaryClip()) {
                        ClipData clip = cm.getPrimaryClip();
                        if (clip != null && clip.getItemCount() > 0) {
                            CharSequence cs = clip.getItemAt(0).coerceToText(activity);
                            out[0] = cs == null ? "" : cs.toString();
                        }
                    }
                } catch (Exception ignored) { }
                synchronized (lock) { lock.notifyAll(); }
            }
        });
        synchronized (lock) {
            try { lock.wait(1500); } catch (InterruptedException ignored) { }
        }
        return out[0];
    }

    @JavascriptInterface
    public String saveFileBase64(String base64, String fileName, String mime, String kind) {
        Uri dest = null;
        try {
            byte[] bytes = Base64.decode(base64 == null ? "" : base64, Base64.DEFAULT);
            String safeName = sanitizeFileName(fileName, mime);
            dest = insertMedia(safeName, mime, kind);
            OutputStream out = openDest(dest, safeName, kind);
            out.write(bytes);
            out.flush();
            out.close();
            publishMedia(dest);
            return safeName;
        } catch (Exception e) {
            if (dest != null) deleteMedia(dest);
            return "";
        }
    }

    @JavascriptInterface
    public void pickFile(final String mime) {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType(mime == null || mime.length() == 0 ? "*/*" : mime);
                    activity.startActivityForResult(intent, REQ_PICK);
                } catch (Exception e) {
                    onPickFile("", "error:无法打开文件选择器", "", 0);
                }
            }
        });
    }

    void onPickFile(String name, String mime, String base64, long size) {
        evalJs("window.__onPickFile&&window.__onPickFile(" +
                JSONObject.quote(name == null ? "" : name) + "," +
                JSONObject.quote(mime == null ? "" : mime) + "," +
                JSONObject.quote(base64 == null ? "" : base64) + "," + size + ")");
    }

    /** Called from MainActivity.onActivityResult for REQ_PICK. */
    void handlePickResult(final Intent data) {
        if (data == null || data.getData() == null) {
            onPickFile("", "", "", 0); // user cancelled
            return;
        }
        final Uri uri = data.getData();
        pool.execute(new Runnable() {
            @Override public void run() {
                try {
                    ContentResolver cr = activity.getContentResolver();
                    String name = "picked_file";
                    long size = -1;
                    Cursor c = cr.query(uri, null, null, null, null);
                    if (c != null) {
                        if (c.moveToFirst()) {
                            int ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                            int si = c.getColumnIndex(OpenableColumns.SIZE);
                            if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni);
                            if (si >= 0 && !c.isNull(si)) size = c.getLong(si);
                        }
                        c.close();
                    }
                    if (size > MAX_PICK) {
                        onPickFile(name, "error:文件超过60MB，工具箱处理不了这么大的文件", "", size);
                        return;
                    }
                    String mime = cr.getType(uri);
                    InputStream in = cr.openInputStream(uri);
                    if (in == null) throw new Exception("无法读取所选文件");
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        bos.write(buf, 0, n);
                        if (bos.size() > MAX_PICK) {
                            in.close();
                            onPickFile(name, "error:文件超过60MB，工具箱处理不了这么大的文件", "", bos.size());
                            return;
                        }
                    }
                    in.close();
                    byte[] bytes = bos.toByteArray();
                    String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
                    onPickFile(name, mime == null ? "" : mime, b64, bytes.length);
                } catch (Exception e) {
                    onPickFile("", "error:" + e.getMessage(), "", 0);
                }
            }
        });
    }

    @JavascriptInterface
    public void openUrl(final String url) {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    activity.startActivity(intent);
                } catch (Exception e) {
                    toastOnMain("打不开这个链接");
                }
            }
        });
    }

    @JavascriptInterface
    public String appInfo() {
        try {
            PackageInfo pi = activity.getPackageManager()
                    .getPackageInfo(activity.getPackageName(), 0);
            JSONObject o = new JSONObject();
            o.put("versionName", pi.versionName == null ? "" : pi.versionName);
            o.put("versionCode", Build.VERSION.SDK_INT >= 28
                    ? pi.getLongVersionCode() : pi.versionCode);
            return o.toString();
        } catch (Exception e) {
            return "{\"versionName\":\"1.0\",\"versionCode\":1}";
        }
    }

    @JavascriptInterface
    public String getDisclaimerConsent() {
        try {
            JSONObject o = new JSONObject();
            o.put("version", Disclaimer.consentedVersion(activity));
            o.put("currentVersion", Disclaimer.DISCLAIMER_VERSION);
            o.put("agreedAt", Disclaimer.agreedAt(activity));
            return o.toString();
        } catch (Exception e) {
            return "{\"version\":0,\"currentVersion\":" + Disclaimer.DISCLAIMER_VERSION + ",\"agreedAt\":0}";
        }
    }

    @JavascriptInterface
    public void setDisclaimerConsent() {
        Disclaimer.recordConsent(activity);
    }

    @JavascriptInterface
    public String getDisclaimerText() {
        return Disclaimer.fullText();
    }

    @JavascriptInterface
    public void exitApp() {
        mainHandler.post(new Runnable() {
            @Override public void run() { activity.finish(); }
        });
    }

    // ---------- 抖音登录与评论区图片（登录态只存本机，JS 只拿布尔/图片列表） ----------
    @JavascriptInterface
    public String douyinLoginState() {
        boolean loggedIn = douyinWeb != null && douyinWeb.isLoggedIn();
        return "{\"loggedIn\":" + loggedIn + "}";
    }

    @JavascriptInterface
    public void douyinOpenLogin() {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                if (douyinWeb != null) douyinWeb.openLogin();
            }
        });
    }

    @JavascriptInterface
    public void douyinOpenQrLogin() {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                if (douyinWeb != null) douyinWeb.openQrLogin();
            }
        });
    }

    @JavascriptInterface
    public String douyinLogout() {
        if (douyinWeb != null) douyinWeb.logout();
        boolean loggedIn = douyinWeb != null && douyinWeb.isLoggedIn();
        return "{\"loggedIn\":" + loggedIn + "}";
    }

    @JavascriptInterface
    public void douyinCommentImages(final String awemeId, final String kind, final String cbId) {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                if (douyinWeb != null) {
                    douyinWeb.fetchCommentImages(awemeId, kind, cbId);
                } else {
                    evalJs("window.__onDouyinComments&&window.__onDouyinComments("
                            + JSONObject.quote(cbId)
                            + ",\"{\\\"error\\\":\\\"抖音模块没加载上，重启应用再试\\\"}\")");
                }
            }
        });
    }

    // ---------- 微博登录与评论区图片（登录态只存本机，JS 只拿布尔/图片列表） ----------
    @JavascriptInterface
    public String weiboLoginState() {
        boolean loggedIn = weiboWeb != null && weiboWeb.isLoggedIn();
        return "{\"loggedIn\":" + loggedIn + "}";
    }

    @JavascriptInterface
    public void weiboOpenLogin() {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                if (weiboWeb != null) weiboWeb.openLogin();
            }
        });
    }

    @JavascriptInterface
    public void weiboOpenQrLogin() {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                if (weiboWeb != null) weiboWeb.openQrLogin();
            }
        });
    }

    @JavascriptInterface
    public String weiboLogout() {
        if (weiboWeb != null) weiboWeb.logout();
        boolean loggedIn = weiboWeb != null && weiboWeb.isLoggedIn();
        return "{\"loggedIn\":" + loggedIn + "}";
    }

    @JavascriptInterface
    public void weiboCommentImages(final String ref, final String cbId) {
        mainHandler.post(new Runnable() {
            @Override public void run() {
                if (weiboWeb != null) {
                    weiboWeb.fetchCommentImages(ref, cbId);
                } else {
                    evalJs("window.__onWeiboComments&&window.__onWeiboComments("
                            + JSONObject.quote(cbId)
                            + ",\"{\\\"error\\\":\\\"微博模块没加载上，重启应用再试\\\"}\")");
                }
            }
        });
    }

    @JavascriptInterface
    public String consumeShareText() {
        String t = pendingShareText;
        pendingShareText = null;
        return t == null ? "" : t;
    }
}
