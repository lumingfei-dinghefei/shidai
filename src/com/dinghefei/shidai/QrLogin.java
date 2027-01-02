package com.dinghefei.shidai;

import android.app.Activity;
import android.content.ContentValues;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * 二维码登录（抖音/微博共用）：
 * - 平台网页完全隐藏在后台，用户全程看不到抖音/微博页面；
 * - 后台 WebView 自动点「登录 / 扫码登录」并轮询提取二维码图片，
 *   原生界面只显示拾袋自己的二维码卡片（加载中 → 二维码大图）；
 * - 保存到相册的是二维码图本身，用户用对应 App 扫一扫从相册选图确认；
 * - 每 2 秒检测登录状态（只看 Cookie 是否出现，值不离开原生层），
 *   检测到登录自动关闭并回调；登录态只存在本机 WebView Cookie 存储里。
 */
public class QrLogin {
    public interface Checker { boolean isLoggedIn(); }
    public interface Done { void onDone(boolean loggedIn); }

    private static final String DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/120.0.6099.230 Safari/537.36";
    private static final long QR_TIMEOUT_MS = 30000;
    private static final long QR_POLL_MS = 900;
    private static final long QR_REFRESH_POLL_MS = 3000;

    /**
     * 后台页面注入脚本：先找二维码，找到返回 FOUND|<dataURL或图片URL>；
     * 没找到就按优先级自动点击「扫码登录/二维码登录/扫码图标/登录」，
     * 返回 CLICKED|<标签>；都没有返回 WAITING。
     * 点击带冷却与次数上限，避免把已打开的登录弹窗又点关。
     */
    static final String QR_JS = "(function(){"
            + "function vis(e){var r=e.getBoundingClientRect();var s=getComputedStyle(e);"
            + "return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&+s.opacity!==0;}"
            + "function txt(e){return ((e.innerText||e.textContent||'')+'').replace(/\\s+/g,' ').trim();}"
            + "function meta(e){if(!e.getAttribute)return (e.className||'')+' '+(e.id||'');"
            + "return [(e.className&&e.className.baseVal!==undefined?e.className.baseVal:e.className)||'',e.id||'',"
            + "e.getAttribute('src')||'',e.getAttribute('alt')||'',e.getAttribute('title')||'',"
            + "e.getAttribute('aria-label')||''].join(' ');}"
            + "function anc(e){var a=[],p=e;for(var i=0;i<6&&p;i++){a.push(txt(p).slice(0,300)+' '+meta(p));p=p.parentElement;}return a.join(' ');}"
            + "function extract(e){"
            + "if(e.tagName==='CANVAS'){try{return e.toDataURL('image/png');}catch(_){}}"
            + "var src=e.currentSrc||e.src||'';"
            + "if(src&&src.indexOf('data:')===0)return src;"
            + "if(src&&(e.naturalWidth||e.width)){try{var c=document.createElement('canvas');"
            + "c.width=e.naturalWidth||e.width;c.height=e.naturalHeight||e.height;"
            + "c.getContext('2d').drawImage(e,0,0);return c.toDataURL('image/png');}catch(_){}}"
            + "if(src)return src;"
            + "var bg=getComputedStyle(e).backgroundImage||'';"
            + "var m=bg.match(/url\\([\"']?(.*?)[\"']?\\)/);"
            + "if(m){try{return new URL(m[1],location.href).href;}catch(_){return m[1];}}"
            + "return '';}"
            + "function findQr(){var els=document.querySelectorAll('img,canvas,div,span,i');"
            + "var best=null,bs=0;"
            + "for(var j=0;j<els.length;j++){var e=els[j];if(!vis(e))continue;"
            + "var r=e.getBoundingClientRect();"
            + "if(r.width<70||r.width>520||r.height<70||r.height>520)continue;"
            + "if(Math.abs(r.width-r.height)>r.width*0.2)continue;"
            + "var m=meta(e),a=anc(e),score=0;"
            + "if(/qr[-_ ]?code|qrcode|scan[-_ ]?code/i.test(m))score+=8;"
            + "if(/二维码|扫码登录|扫一扫登录|打开抖音扫|打开微博扫|扫码/.test(a))score+=6;"
            + "if(e.tagName==='IMG'||e.tagName==='CANVAS')score+=2;"
            + "if(Math.abs(r.width-r.height)<r.width*0.12)score+=2;"
            + "if(r.width>=120&&r.width<=380)score+=1;"
            + "if(score>bs){bs=score;best=e;}}"
            + "if(best&&bs>=8){var d=extract(best);if(d)return 'FOUND|'+d;}"
            + "return '';}"
            + "var q=findQr();if(q)return q;"
            + "window.__shidaiQr=window.__shidaiQr||{last:{},count:{}};"
            + "var st=window.__shidaiQr,now=Date.now();"
            + "function fire(e){try{e.scrollIntoView({block:'center',inline:'center'});}catch(_){}"
            + "var r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;"
            + "['pointerdown','mousedown','pointerup','mouseup','click'].forEach(function(type){"
            + "try{e.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,clientX:x,clientY:y,view:window}));}catch(_){}});"
            + "try{e.click();}catch(_){}}"
            + "var els=document.querySelectorAll('button,a,[role=\"button\"],div,span,li,i,svg');"
            + "var out=[];"
            + "for(var i=0;i<els.length;i++){var e=els[i];if(!vis(e))continue;"
            + "var r=e.getBoundingClientRect();"
            + "if(r.width<10||r.width>460||r.height<10||r.height>200)continue;"
            + "var t=txt(e),m=meta(e),score=-999,label='';"
            + "if(/^(扫码登录|二维码登录|扫码|二维码)$/.test(t)){score=100;label=t;}"
            + "else if(/扫码登录|二维码登录/.test(t)&&t.length<=30){score=92;label='扫码登录';}"
            + "else if(/qr|qrcode|scan/i.test(m)&&!/search/i.test(m)){score=84;label='扫码图标';}"
            + "else if(t==='登录'){score=72;label='登录';"
            + "if(r.top<180)score+=10;if(r.left>innerWidth*0.5)score+=10;}"
            + "else if(e.getAttribute&&(e.getAttribute('aria-label')==='登录'||e.getAttribute('title')==='登录'))"
            + "{score=66;label='登录';}"
            + "if(score>-999){score-=Math.min(20,(r.width*r.height)/12000);"
            + "out.push({e:e,score:score,label:label});}}"
            + "out.sort(function(a,b){return b.score-a.score;});"
            + "for(var k=0;k<out.length;k++){var c=out[k];"
            + "var cool=c.label==='登录'?4000:2000;"
            + "var max=c.label==='登录'?5:8;"
            + "if((st.count[c.label]||0)>=max)continue;"
            + "if(now-(st.last[c.label]||0)<cool)continue;"
            + "st.last[c.label]=now;st.count[c.label]=(st.count[c.label]||0)+1;"
            + "fire(c.e);return 'CLICKED|'+c.label;}"
            + "return 'WAITING|'+document.readyState;})()";

    private final Activity activity;
    private final FrameLayout root;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private FrameLayout container = null;
    private WebView webView = null;
    private TextView statusView = null;
    private ImageView qrImageView = null;
    private ProgressBar progressBar = null;
    private Button saveButton = null;
    private Button fallbackButton = null;
    private Bitmap qrBitmap = null;
    private String qrDataKey = "";
    private String appName = "";
    private String pageUrl = "";
    private Checker checker = null;
    private Done done = null;
    private Runnable fallback = null;
    private boolean wasLoggedIn = false;
    private boolean qrFound = false;
    private long qrDeadline = 0;
    private Runnable loginPoller = null;
    private Runnable qrPoller = null;

    public QrLogin(Activity activity, FrameLayout root) {
        this.activity = activity;
        this.root = root;
    }

    private int dp(int v) {
        return (int) (v * activity.getResources().getDisplayMetrics().density + 0.5f);
    }

    public boolean isOpen() { return container != null; }

    /**
     * @param appName  抖音 / 微博
     * @param url      后台隐藏打开的桌面版页面
     * @param fallback 二维码超时未出现时「网页登录」备用入口
     */
    public void open(final String appName, String url, Checker checker, Done done,
                     Runnable fallback) {
        if (container != null) return;
        this.appName = appName;
        this.pageUrl = url;
        this.checker = checker;
        this.done = done;
        this.fallback = fallback;
        this.wasLoggedIn = checker.isLoggedIn();
        this.qrFound = false;
        this.qrBitmap = null;
        this.qrDataKey = "";

        container = new FrameLayout(activity);
        container.setBackgroundColor(Color.WHITE);
        container.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 后台网页：透明、不可点、被原生卡片完全盖住，用户看不到
        webView = new WebView(activity);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUserAgentString(DESKTOP_UA);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);
        webView.setAlpha(0f);
        webView.setClickable(false);
        webView.setFocusable(false);
        webView.setFocusableInTouchMode(false);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
            }
        });
        container.addView(webView);

        // 原生二维码卡片（不透明，盖住后台网页）
        LinearLayout panel = new LinearLayout(activity);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackgroundColor(Color.WHITE);
        panel.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(16), dp(12), dp(10), dp(8));
        TextView title = new TextView(activity);
        title.setText(appName + "二维码登录");
        title.setTextSize(18);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(Color.rgb(22, 35, 60));
        bar.addView(title, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button close = new Button(activity);
        close.setText("关闭");
        close.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { finish(false); }
        });
        bar.addView(close);
        panel.addView(bar);

        statusView = new TextView(activity);
        statusView.setText("正在生成二维码…");
        statusView.setTextSize(14);
        statusView.setTextColor(Color.rgb(60, 78, 105));
        statusView.setGravity(Gravity.CENTER);
        statusView.setPadding(dp(16), dp(4), dp(16), dp(10));
        panel.addView(statusView);

        FrameLayout qrBox = new FrameLayout(activity);
        qrBox.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        progressBar = new ProgressBar(activity);
        FrameLayout.LayoutParams pp = new FrameLayout.LayoutParams(dp(48), dp(48));
        pp.gravity = Gravity.CENTER;
        progressBar.setLayoutParams(pp);
        qrBox.addView(progressBar);
        qrImageView = new ImageView(activity);
        qrImageView.setScaleType(ImageView.ScaleType.FIT_CENTER);
        qrImageView.setVisibility(View.GONE);
        int qrSize = dp(300);
        FrameLayout.LayoutParams qp = new FrameLayout.LayoutParams(qrSize, qrSize);
        qp.gravity = Gravity.CENTER;
        qrImageView.setLayoutParams(qp);
        qrBox.addView(qrImageView);
        panel.addView(qrBox);

        TextView hint = new TextView(activity);
        hint.setText("保存二维码后，去" + appName + "扫一扫从相册选图确认。");
        hint.setTextSize(13);
        hint.setTextColor(Color.rgb(60, 78, 105));
        hint.setGravity(Gravity.CENTER);
        hint.setPadding(dp(16), dp(8), dp(16), dp(4));
        panel.addView(hint);

        LinearLayout actions = new LinearLayout(activity);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setPadding(dp(12), dp(8), dp(12), dp(14));
        saveButton = new Button(activity);
        saveButton.setText("保存二维码到相册");
        saveButton.setTypeface(Typeface.DEFAULT_BOLD);
        saveButton.setEnabled(false);
        saveButton.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { saveQrToAlbum(); }
        });
        actions.addView(saveButton, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1.4f));
        Button refresh = new Button(activity);
        refresh.setText("刷新");
        refresh.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { refreshQr(); }
        });
        actions.addView(refresh, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        panel.addView(actions);

        fallbackButton = new Button(activity);
        fallbackButton.setText("二维码没出来，改用网页登录");
        fallbackButton.setVisibility(View.GONE);
        fallbackButton.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { openFallback(); }
        });
        LinearLayout.LayoutParams fp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        fp.setMargins(dp(12), 0, dp(12), dp(16));
        fallbackButton.setLayoutParams(fp);
        panel.addView(fallbackButton);

        container.addView(panel);
        root.addView(container);
        qrDeadline = System.currentTimeMillis() + QR_TIMEOUT_MS;
        webView.loadUrl(url);
        startQrPolling();
        startLoginPolling();
    }

    // ---------- 后台自动点登录 + 提取二维码 ----------
    private void startQrPolling() {
        stopQrPolling();
        qrPoller = new Runnable() {
            @Override public void run() {
                if (container == null || webView == null) return;
                if (!qrFound && System.currentTimeMillis() > qrDeadline) {
                    if (progressBar != null) progressBar.setVisibility(View.GONE);
                    if (statusView != null) {
                        statusView.setText("二维码没能自动出来，点刷新再试，或改用网页登录。");
                    }
                    if (fallbackButton != null) fallbackButton.setVisibility(View.VISIBLE);
                    return;
                }
                webView.evaluateJavascript(QR_JS, new ValueCallback<String>() {
                    @Override public void onReceiveValue(String value) {
                        handleQrResult(value);
                    }
                });
                mainHandler.postDelayed(this, qrFound ? QR_REFRESH_POLL_MS : QR_POLL_MS);
            }
        };
        mainHandler.postDelayed(qrPoller, 600);
    }

    private void stopQrPolling() {
        if (qrPoller != null) {
            mainHandler.removeCallbacks(qrPoller);
            qrPoller = null;
        }
    }

    private void handleQrResult(String value) {
        if (container == null || value == null) return;
        String result;
        try {
            Object parsed = new JSONTokener(value).nextValue();
            result = parsed == null ? "" : String.valueOf(parsed);
        } catch (Exception e) {
            return;
        }
        if (result.startsWith("FOUND|")) {
            String data = result.substring("FOUND|".length());
            if (data.length() == 0 || data.equals(qrDataKey)) return;
            qrDataKey = data;
            if (data.startsWith("data:")) {
                int comma = data.indexOf(',');
                if (comma < 0) return;
                try {
                    byte[] bytes = Base64.decode(data.substring(comma + 1), Base64.DEFAULT);
                    Bitmap bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                    if (bmp != null) showQr(bmp);
                } catch (Exception ignored) { }
            } else if (data.startsWith("http")) {
                downloadQr(data);
            }
        } else if (result.startsWith("CLICKED|")) {
            if (!qrFound && statusView != null) {
                statusView.setText("正在生成二维码…");
            }
        }
    }

    private void downloadQr(final String url) {
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
                    conn.setConnectTimeout(10000);
                    conn.setReadTimeout(10000);
                    conn.setRequestProperty("User-Agent", DESKTOP_UA);
                    conn.setRequestProperty("Referer", pageUrl);
                    String cookie = CookieManager.getInstance().getCookie(url);
                    if (cookie != null) conn.setRequestProperty("Cookie", cookie);
                    InputStream in = conn.getInputStream();
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                    in.close();
                    byte[] bytes = bos.toByteArray();
                    final Bitmap bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                    if (bmp == null) return;
                    mainHandler.post(new Runnable() {
                        @Override public void run() {
                            if (container != null && url.equals(qrDataKey)) showQr(bmp);
                        }
                    });
                } catch (Exception ignored) { }
            }
        }).start();
    }

    private void showQr(Bitmap bmp) {
        qrBitmap = bmp;
        qrFound = true;
        if (qrImageView != null) {
            qrImageView.setImageBitmap(bmp);
            qrImageView.setVisibility(View.VISIBLE);
        }
        if (progressBar != null) progressBar.setVisibility(View.GONE);
        if (saveButton != null) saveButton.setEnabled(true);
        if (fallbackButton != null) fallbackButton.setVisibility(View.GONE);
        if (statusView != null) {
            statusView.setText(wasLoggedIn
                    ? "扫码确认后切回拾袋即可。"
                    : "二维码好了，保存后去" + appName + "扫一扫选相册图。");
        }
    }

    private void refreshQr() {
        qrFound = false;
        qrBitmap = null;
        qrDataKey = "";
        if (qrImageView != null) {
            qrImageView.setImageBitmap(null);
            qrImageView.setVisibility(View.GONE);
        }
        if (progressBar != null) progressBar.setVisibility(View.VISIBLE);
        if (saveButton != null) saveButton.setEnabled(false);
        if (fallbackButton != null) fallbackButton.setVisibility(View.GONE);
        if (statusView != null) statusView.setText("正在生成二维码…");
        qrDeadline = System.currentTimeMillis() + QR_TIMEOUT_MS;
        if (webView != null) webView.reload();
        startQrPolling();
    }

    private void openFallback() {
        Runnable fb = fallback;
        finish(false);
        if (fb != null) fb.run();
    }

    // ---------- 登录状态检测 ----------
    private void startLoginPolling() {
        stopLoginPolling();
        loginPoller = new Runnable() {
            @Override public void run() {
                if (container == null) return;
                CookieManager.getInstance().flush();
                boolean now = checker != null && checker.isLoggedIn();
                if (now && !wasLoggedIn) {
                    finish(true);
                    return;
                }
                mainHandler.postDelayed(this, 2000);
            }
        };
        mainHandler.postDelayed(loginPoller, 2000);
    }

    private void stopLoginPolling() {
        if (loginPoller != null) {
            mainHandler.removeCallbacks(loginPoller);
            loginPoller = null;
        }
    }

    /** 把二维码图本身（加白边）存到相册 Pictures/拾袋。 */
    private void saveQrToAlbum() {
        if (qrBitmap == null) {
            Toast.makeText(activity, "二维码还没出来，等一下再保存", Toast.LENGTH_SHORT).show();
            return;
        }
        try {
            int pad = Math.max(24, qrBitmap.getWidth() / 8);
            Bitmap outBmp = Bitmap.createBitmap(
                    qrBitmap.getWidth() + pad * 2, qrBitmap.getHeight() + pad * 2,
                    Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(outBmp);
            canvas.drawColor(Color.WHITE);
            canvas.drawBitmap(qrBitmap, pad, pad, null);
            String name = "shidai-qr-" + System.currentTimeMillis() + ".png";
            OutputStream out;
            Uri uri = null;
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                v.put(MediaStore.MediaColumns.MIME_TYPE, "image/png");
                v.put(MediaStore.MediaColumns.RELATIVE_PATH,
                        Environment.DIRECTORY_PICTURES + "/拾袋");
                v.put(MediaStore.MediaColumns.IS_PENDING, 1);
                uri = activity.getContentResolver().insert(
                        MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
                if (uri == null) throw new Exception("无法在相册创建图片");
                out = activity.getContentResolver().openOutputStream(uri);
            } else {
                File dir = new File(Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_PICTURES), "拾袋");
                if (!dir.exists()) dir.mkdirs();
                out = new FileOutputStream(new File(dir, name));
            }
            if (out == null) throw new Exception("无法打开相册文件");
            outBmp.compress(Bitmap.CompressFormat.PNG, 100, out);
            out.flush();
            out.close();
            outBmp.recycle();
            if (uri != null && Build.VERSION.SDK_INT >= 29) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.IS_PENDING, 0);
                activity.getContentResolver().update(uri, v, null, null);
            }
            Toast.makeText(activity,
                    "二维码已存到相册，去" + appName + "扫一扫从相册选图确认",
                    Toast.LENGTH_LONG).show();
            if (statusView != null) {
                statusView.setText("已保存。去" + appName + "扫一扫选相册图确认，再切回拾袋。");
            }
        } catch (Exception e) {
            Toast.makeText(activity, "保存二维码失败：" + e.getMessage(),
                    Toast.LENGTH_LONG).show();
        }
    }

    private void finish(boolean checkDone) {
        stopQrPolling();
        stopLoginPolling();
        CookieManager.getInstance().flush();
        boolean loggedIn = checker != null && checker.isLoggedIn();
        if (container != null) {
            root.removeView(container);
            container = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        statusView = null;
        qrImageView = null;
        progressBar = null;
        saveButton = null;
        fallbackButton = null;
        qrBitmap = null;
        if (checkDone) {
            Toast.makeText(activity,
                    loggedIn ? appName + "登录成功" : "还没检测到登录，扫码确认后再回来看看",
                    Toast.LENGTH_SHORT).show();
        }
        Done d = done;
        done = null;
        checker = null;
        fallback = null;
        if (d != null) d.onDone(loggedIn);
    }

    public boolean handleBack() {
        if (container != null) {
            finish(false);
            return true;
        }
        return false;
    }

    public void destroy() {
        stopQrPolling();
        stopLoginPolling();
        if (container != null) {
            root.removeView(container);
            container = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        statusView = null;
        qrImageView = null;
        progressBar = null;
        saveButton = null;
        fallbackButton = null;
        qrBitmap = null;
        done = null;
        checker = null;
        fallback = null;
    }
}
