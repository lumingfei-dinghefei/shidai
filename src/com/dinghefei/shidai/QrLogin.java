package com.dinghefei.shidai;

import android.app.Activity;
import android.content.ContentValues;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

/**
 * 二维码登录覆盖层（抖音/微博共用）：
 * - 应用内打开桌面版登录页，注入脚本点开扫码登录并放大二维码区域；
 * - 同一部手机没法直接扫自己屏幕，所以提供「保存二维码到相册」，
 *   用户切到对应 App 用扫一扫从相册选图确认，再切回来；
 * - 覆盖层开着期间每 2 秒检测一次登录状态（只看 Cookie 是否出现，
 *   值不离开原生层），检测到登录自动关闭并回调，提示成功；
 * - 登录态只存在本机 WebView Cookie 存储里，不上传。
 */
public class QrLogin {
    public interface Checker { boolean isLoggedIn(); }
    public interface Done { void onDone(boolean loggedIn); }

    private static final String DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/120.0.6099.230 Safari/537.36";

    private final Activity activity;
    private final FrameLayout root;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private LinearLayout container = null;
    private WebView webView = null;
    private TextView statusView = null;
    private String appName = "";
    private Checker checker = null;
    private Done done = null;
    private boolean wasLoggedIn = false;
    private Runnable poller = null;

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
     * @param url      桌面版登录页
     * @param injectJs 页面加载后注入：点开扫码登录、放大二维码
     */
    public void open(final String appName, String url, final String injectJs,
                     Checker checker, Done done) {
        if (container != null) return;
        this.appName = appName;
        this.checker = checker;
        this.done = done;
        this.wasLoggedIn = checker.isLoggedIn();

        container = new LinearLayout(activity);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setBackgroundColor(Color.WHITE);
        container.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(14), dp(10), dp(10), dp(10));
        bar.setBackgroundColor(Color.rgb(244, 248, 253));
        TextView title = new TextView(activity);
        title.setText(appName + "二维码登录 · 登录态只存在这台手机");
        title.setTextSize(15);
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
        container.addView(bar);

        TextView steps = new TextView(activity);
        steps.setText("同一部手机这样扫：① 等二维码出来，点下面「保存二维码到相册」；"
                + "② 切到" + appName + " App，打开扫一扫，从相册选刚保存的图，确认登录；"
                + "③ 切回拾袋，这里会自动检测，登录成功会自己关掉。"
                + "二维码过期就点「刷新二维码」重新保存一张。");
        steps.setTextSize(13);
        steps.setTextColor(Color.rgb(60, 78, 105));
        steps.setPadding(dp(14), dp(10), dp(14), dp(6));
        container.addView(steps);

        statusView = new TextView(activity);
        statusView.setText("正在打开" + appName + "登录页…");
        statusView.setTextSize(13);
        statusView.setTypeface(Typeface.DEFAULT_BOLD);
        statusView.setTextColor(Color.rgb(22, 35, 60));
        statusView.setPadding(dp(14), dp(2), dp(14), dp(8));
        container.addView(statusView);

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
        webView.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                if (statusView != null) {
                    statusView.setText("二维码出来后点「保存二维码到相册」，再去"
                            + QrLogin.this.appName + "扫一扫选相册图。");
                }
                // 登录弹窗/扫码页签可能晚出现，注入几次确保点开并放大
                for (int i = 0; i < 4; i++) {
                    final int delay = i * 900;
                    mainHandler.postDelayed(new Runnable() {
                        @Override public void run() {
                            if (webView != null) webView.evaluateJavascript(injectJs, null);
                        }
                    }, delay);
                }
            }
        });
        container.addView(webView);

        LinearLayout actions = new LinearLayout(activity);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setPadding(dp(10), dp(8), dp(10), dp(12));
        Button save = new Button(activity);
        save.setText("保存二维码到相册");
        save.setTypeface(Typeface.DEFAULT_BOLD);
        save.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { saveQrToAlbum(); }
        });
        actions.addView(save, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1.4f));
        Button refresh = new Button(activity);
        refresh.setText("刷新二维码");
        refresh.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                if (webView != null) webView.reload();
                if (statusView != null) statusView.setText("正在刷新二维码…");
            }
        });
        actions.addView(refresh, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button doneBtn = new Button(activity);
        doneBtn.setText("我扫好了");
        doneBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { finish(true); }
        });
        actions.addView(doneBtn, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        container.addView(actions);

        root.addView(container);
        webView.loadUrl(url);
        startPolling();
    }

    /** 每 2 秒检测登录状态；从「未登录」变「已登录」即自动完成。 */
    private void startPolling() {
        stopPolling();
        poller = new Runnable() {
            @Override public void run() {
                if (container == null) return;
                CookieManager.getInstance().flush();
                boolean now = checker != null && checker.isLoggedIn();
                if (now && !wasLoggedIn) {
                    finish(true);
                    return;
                }
                if (now && wasLoggedIn && statusView != null) {
                    statusView.setText("检测到已是登录状态，扫码确认后点「我扫好了」即可。");
                }
                mainHandler.postDelayed(this, 2000);
            }
        };
        mainHandler.postDelayed(poller, 2000);
    }

    private void stopPolling() {
        if (poller != null) {
            mainHandler.removeCallbacks(poller);
            poller = null;
        }
    }

    /** 把当前登录页画面（含放大后的二维码）存到相册 Pictures/拾袋。 */
    private void saveQrToAlbum() {
        if (webView == null) return;
        try {
            int w = webView.getWidth();
            int h = webView.getHeight();
            if (w <= 0 || h <= 0) throw new Exception("页面还没显示出来");
            Bitmap bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bmp);
            canvas.drawColor(Color.WHITE);
            webView.draw(canvas);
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
            bmp.compress(Bitmap.CompressFormat.PNG, 100, out);
            out.flush();
            out.close();
            bmp.recycle();
            if (uri != null && Build.VERSION.SDK_INT >= 29) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.IS_PENDING, 0);
                activity.getContentResolver().update(uri, v, null, null);
            }
            Toast.makeText(activity,
                    "二维码已存到相册（Pictures/拾袋），去" + appName + "扫一扫从相册选图确认",
                    Toast.LENGTH_LONG).show();
            if (statusView != null) {
                statusView.setText("已保存。切到" + appName
                        + "扫一扫选相册图确认，再切回拾袋等自动检测。");
            }
        } catch (Exception e) {
            Toast.makeText(activity, "保存二维码失败：" + e.getMessage()
                    + "，等二维码完全出来再试", Toast.LENGTH_LONG).show();
        }
    }

    private void finish(boolean checkDone) {
        stopPolling();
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
        if (checkDone) {
            Toast.makeText(activity,
                    loggedIn ? appName + "登录成功" : "还没检测到登录，扫码确认后再回来看看",
                    Toast.LENGTH_SHORT).show();
        }
        Done d = done;
        done = null;
        checker = null;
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
        stopPolling();
        if (container != null) {
            root.removeView(container);
            container = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        statusView = null;
        done = null;
        checker = null;
    }
}
