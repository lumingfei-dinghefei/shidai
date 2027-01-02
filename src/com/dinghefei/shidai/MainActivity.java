package com.dinghefei.shidai;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONObject;

public class MainActivity extends Activity {
    private static final int REQ_FILE_CHOOSER = 4102;
    private WebView webView;
    private FrameLayout rootLayout;
    private JsBridge bridge;
    private DouyinWeb douyinWeb;
    private WeiboWeb weiboWeb;
    private boolean pageReady = false;
    private ValueCallback<Uri[]> fileChooserCallback = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        webView.setBackgroundColor(Color.WHITE);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setUserAgentString(JsBridge.DEFAULT_UA);
        WebView.setWebContentsDebuggingEnabled(false);

        bridge = new JsBridge(this, webView);
        webView.addJavascriptInterface(bridge, "Android");
        rootLayout = new FrameLayout(this);
        rootLayout.addView(webView);
        douyinWeb = new DouyinWeb(this, rootLayout, bridge);
        bridge.setDouyinWeb(douyinWeb);
        weiboWeb = new WeiboWeb(this, rootLayout, bridge);
        bridge.setWeiboWeb(weiboWeb);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.startsWith("file:///android_asset/")) return false;
                if (url.startsWith("http://") || url.startsWith("https://")) {
                    // Keep the SPA in place; external links go to the browser.
                    if (request.isForMainFrame()) {
                        bridge.openUrl(url);
                        return true;
                    }
                    return false;
                }
                return false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                deliverPendingShare();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileChooserCallback != null) fileChooserCallback.onReceiveValue(null);
                fileChooserCallback = callback;
                try {
                    Intent intent = params.createIntent();
                    startActivityForResult(intent, REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    fileChooserCallback = null;
                    return false;
                }
            }
        });

        handleShareIntent(getIntent());
        if (Disclaimer.hasConsented(this)) {
            showMain();
        } else {
            // 首次启动（或声明升级）：先全屏展示免责声明，同意前主界面不可用
            showDisclaimer();
        }
    }

    private void showMain() {
        setContentView(rootLayout);
        webView.loadUrl("file:///android_asset/index.html");
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    private GradientDrawable roundedBg(int color, int radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(radiusDp));
        return d;
    }

    private void showDisclaimer() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.WHITE);
        root.setPadding(dp(22), dp(28), dp(22), dp(20));

        TextView title = new TextView(this);
        title.setText(Disclaimer.TITLE);
        title.setTextSize(19);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(Color.rgb(22, 35, 60));
        title.setGravity(Gravity.CENTER);
        root.addView(title);

        TextView signature = new TextView(this);
        signature.setText(Disclaimer.SIGNATURE);
        signature.setTextSize(15);
        signature.setTypeface(Typeface.DEFAULT_BOLD);
        signature.setTextColor(Color.rgb(37, 99, 235));
        signature.setGravity(Gravity.CENTER);
        signature.setPadding(0, dp(8), 0, 0);
        root.addView(signature);

        TextView hint = new TextView(this);
        hint.setText("首次使用请先阅读，5 秒后可点「同意并继续」");
        hint.setTextSize(13);
        hint.setTextColor(Color.rgb(104, 120, 143));
        hint.setGravity(Gravity.CENTER);
        hint.setPadding(0, dp(6), 0, dp(14));
        root.addView(hint);

        ScrollView scroll = new ScrollView(this);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        for (String p : Disclaimer.PARAGRAPHS) {
            TextView tv = new TextView(this);
            tv.setText(p);
            tv.setTextSize(15);
            tv.setLineSpacing(0, 1.45f);
            tv.setTextColor(Color.rgb(38, 52, 76));
            tv.setPadding(0, 0, 0, dp(14));
            body.addView(tv);
        }
        scroll.addView(body);
        LinearLayout.LayoutParams scrollLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f);
        root.addView(scroll, scrollLp);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(0, dp(14), 0, 0);

        Button disagree = new Button(this);
        disagree.setText("不同意");
        disagree.setTextSize(16);
        disagree.setTextColor(Color.rgb(22, 35, 60));
        disagree.setBackground(roundedBg(Color.rgb(238, 242, 248), 12));
        disagree.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { finish(); }
        });
        LinearLayout.LayoutParams disagreeLp = new LinearLayout.LayoutParams(
                0, dp(52), 1f);
        disagreeLp.rightMargin = dp(12);
        row.addView(disagree, disagreeLp);

        final Button agree = new Button(this);
        agree.setTextSize(16);
        agree.setTypeface(Typeface.DEFAULT_BOLD);
        agree.setTextColor(Color.WHITE);
        agree.setEnabled(false);
        agree.setBackground(roundedBg(Color.rgb(180, 196, 218), 12));
        agree.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                Disclaimer.recordConsent(MainActivity.this);
                showMain();
            }
        });
        row.addView(agree, new LinearLayout.LayoutParams(0, dp(52), 1.6f));
        root.addView(row);

        setContentView(root);

        final Handler handler = new Handler(Looper.getMainLooper());
        final int[] remain = {5};
        agree.setText("同意并继续（" + remain[0] + "）");
        final Runnable tick = new Runnable() {
            @Override public void run() {
                remain[0]--;
                if (remain[0] > 0) {
                    agree.setText("同意并继续（" + remain[0] + "）");
                    handler.postDelayed(this, 1000);
                } else {
                    agree.setText("同意并继续");
                    agree.setEnabled(true);
                    agree.setBackground(roundedBg(Color.rgb(37, 99, 235), 12));
                }
            }
        };
        handler.postDelayed(tick, 1000);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleShareIntent(intent);
        if (pageReady) deliverPendingShare();
    }

    private void handleShareIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        String text = null;
        if (Intent.ACTION_SEND.equals(action)) {
            text = intent.getStringExtra(Intent.EXTRA_TEXT);
            if (text == null) {
                CharSequence cs = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
                if (cs != null) text = cs.toString();
            }
        } else if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            text = intent.getData().toString();
        }
        if (text != null && text.trim().length() > 0) {
            bridge.setPendingShareText(text.trim());
        }
    }

    private void deliverPendingShare() {
        final String text = bridge.peekPendingShareText();
        if (text == null || text.length() == 0) return;
        // If the page handler exists it consumes the text; otherwise the text
        // stays queued and JS picks it up via Android.consumeShareText().
        webView.evaluateJavascript(
                "(function(){if(window.__onShareText){window.__onShareText(" +
                        JSONObject.quote(text) + ");return true;}return false;})()",
                new ValueCallback<String>() {
                    @Override public void onReceiveValue(String value) {
                        if ("true".equals(value)) bridge.clearPendingShareText();
                    }
                });
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Let JS re-check the clipboard now that the app is in the foreground
        // (Android 10+ only allows clipboard reads while focused).
        if (pageReady && webView != null) {
            webView.evaluateJavascript(
                    "window.__onResume&&window.__onResume()", null);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == JsBridge.REQ_PICK) {
            bridge.handlePickResult(resultCode == RESULT_OK ? data : null);
        } else if (requestCode == REQ_FILE_CHOOSER) {
            if (fileChooserCallback != null) {
                Uri[] result = null;
                if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                    result = new Uri[]{data.getData()};
                }
                fileChooserCallback.onReceiveValue(result);
                fileChooserCallback = null;
            }
        }
    }

    @Override
    public void onBackPressed() {
        if (douyinWeb != null && douyinWeb.handleBack()) return;
        if (weiboWeb != null && weiboWeb.handleBack()) return;
        webView.evaluateJavascript(
                "(window.__onBack&&window.__onBack())?true:false",
                new ValueCallback<String>() {
                    @Override public void onReceiveValue(String value) {
                        if ("true".equals(value)) return;
                        if (webView.canGoBack()) webView.goBack();
                        else finish();
                    }
                });
    }

    @Override
    protected void onDestroy() {
        if (douyinWeb != null) douyinWeb.destroy();
        if (weiboWeb != null) weiboWeb.destroy();
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
