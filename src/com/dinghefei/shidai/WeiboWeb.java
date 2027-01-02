package com.dinghefei.shidai;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.HashSet;
import java.util.Set;

/**
 * 微博登录与评论区图片（用户自愿登录方案，与抖音同规矩）：
 * - 登录：应用内 WebView 打开 m.weibo.cn，用户自己登录；登录态只存在本机
 *   WebView 的 Cookie 存储里，不上传、不回传给 JS 层（JS 只拿到「是否已登录」）。
 * - 取评论图：用户主动点时，原生层带本机 Cookie 请求 m.weibo.cn 评论接口
 *   分页（匿名访客态只能翻前几页，登录后可翻更多），上限约 100 条，
 *   页间留间隔压频率；Cookie 值永不离开原生层。
 * - 退出：清掉微博域名 Cookie 与站点存储。
 */
public class WeiboWeb {
    private static final String MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/120.0.6099.230 Mobile Safari/537.36";
    private static final int MAX_SCANNED = 100;
    private static final int MAX_PAGES = 12;

    private final Activity activity;
    private final FrameLayout root;
    private final JsBridge bridge;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private LinearLayout loginContainer = null;
    private WebView loginWebView = null;
    private QrLogin qrLogin = null;
    private volatile boolean fetching = false;

    public WeiboWeb(Activity activity, FrameLayout root, JsBridge bridge) {
        this.activity = activity;
        this.root = root;
        this.bridge = bridge;
        CookieManager.getInstance().setAcceptCookie(true);
    }

    private int dp(int v) {
        return (int) (v * activity.getResources().getDisplayMetrics().density + 0.5f);
    }

    // ---------- 登录状态（只回布尔，Cookie 值永不离开原生层） ----------
    public boolean isLoggedIn() {
        try {
            String[] urls = {"https://m.weibo.cn/", "https://weibo.com/"};
            String[] names = {"SUB=", "SUBP=", "SSOLoginState="};
            for (String url : urls) {
                String cookie = CookieManager.getInstance().getCookie(url);
                if (cookie == null) continue;
                for (String name : names) {
                    int i = cookie.indexOf(name);
                    if (i >= 0) {
                        String rest = cookie.substring(i + name.length());
                        int end = rest.indexOf(';');
                        String value = (end >= 0 ? rest.substring(0, end) : rest).trim();
                        if (value.length() > 8) return true;
                    }
                }
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    // ---------- 登录覆盖层 ----------
    public void openLogin() {
        if (loginContainer != null) return;
        loginContainer = new LinearLayout(activity);
        loginContainer.setOrientation(LinearLayout.VERTICAL);
        loginContainer.setBackgroundColor(Color.WHITE);
        loginContainer.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(14), dp(10), dp(10), dp(10));
        bar.setBackgroundColor(Color.rgb(244, 248, 253));

        TextView title = new TextView(activity);
        title.setText("微博登录 · 登录态只存在这台手机");
        title.setTextSize(15);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(Color.rgb(22, 35, 60));
        bar.addView(title, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button close = new Button(activity);
        close.setText("关闭");
        close.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { closeLogin(false); }
        });
        bar.addView(close);

        Button done = new Button(activity);
        done.setText("登录好了");
        done.setTypeface(Typeface.DEFAULT_BOLD);
        done.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { closeLogin(true); }
        });
        bar.addView(done);
        loginContainer.addView(bar);

        loginWebView = new WebView(activity);
        WebSettings s = loginWebView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUserAgentString(MOBILE_UA);
        CookieManager.getInstance().setAcceptThirdPartyCookies(loginWebView, true);
        loginWebView.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        loginWebView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
            }
        });
        loginContainer.addView(loginWebView);
        root.addView(loginContainer);
        loginWebView.loadUrl("https://m.weibo.cn/");
    }

    private void closeLogin(boolean checkDone) {
        CookieManager.getInstance().flush();
        boolean loggedIn = isLoggedIn();
        if (loginContainer != null) {
            root.removeView(loginContainer);
            loginContainer = null;
        }
        if (loginWebView != null) {
            loginWebView.destroy();
            loginWebView = null;
        }
        if (checkDone) {
            Toast.makeText(activity,
                    loggedIn ? "微博登录成功，评论区图片能翻更多页了" : "还没检测到登录，登录后再点「登录好了」",
                    Toast.LENGTH_SHORT).show();
        }
        bridge.evalJs("window.__onWeiboLogin&&window.__onWeiboLogin(" + loggedIn + ")");
    }

    /** 二维码登录：桌面版 passport 扫码页放大，保存到相册用微博 App 扫。 */
    public void openQrLogin() {
        if (qrLogin == null) qrLogin = new QrLogin(activity, root);
        String js = "(function(){"
                + "function clickText(t){var els=document.querySelectorAll('button,a,div,span,li');"
                + "for(var i=0;i<els.length;i++){if((els[i].textContent||'').trim()===t){els[i].click();return true;}}return false;}"
                + "clickText('扫码登录');clickText('二维码登录');clickText('扫码');"
                + "var cands=document.querySelectorAll('img,canvas');var best=null,bestScore=0;"
                + "for(var j=0;j<cands.length;j++){var e=cands[j];var r=e.getBoundingClientRect();"
                + "var cls=(e.className||'')+' '+(e.getAttribute('src')||'')+' '+(e.id||'');"
                + "var score=0;if(/qr|qrcode/i.test(cls))score+=5;"
                + "if(r.width>80&&r.width<420&&Math.abs(r.width-r.height)<r.width*0.25)score+=3;"
                + "if(score>bestScore){bestScore=score;best=e;}}"
                + "if(best&&bestScore>=3){best.scrollIntoView({block:'center'});"
                + "best.style.transform='scale(2.2)';best.style.transformOrigin='center center';"
                + "best.style.background='#fff';best.style.position='relative';best.style.zIndex='99999';"
                + "return 'qr-zoomed';}return 'qr-not-found';})()";
        qrLogin.open("微博",
                "https://passport.weibo.com/sso/signin?entry=miniblog&source=miniblog",
                js,
                new QrLogin.Checker() {
                    @Override public boolean isLoggedIn() { return WeiboWeb.this.isLoggedIn(); }
                },
                new QrLogin.Done() {
                    @Override public void onDone(boolean loggedIn) {
                        bridge.evalJs("window.__onWeiboLogin&&window.__onWeiboLogin("
                                + loggedIn + ")");
                    }
                });
    }

    /** 返回键先关登录层；返回 true 表示已处理。 */
    public boolean handleBack() {
        if (qrLogin != null && qrLogin.handleBack()) return true;
        if (loginContainer != null) {
            closeLogin(false);
            return true;
        }
        return false;
    }

    // ---------- 退出登录：清微博 Cookie 与站点存储 ----------
    public void logout() {
        try {
            CookieManager cm = CookieManager.getInstance();
            String[] bases = {"https://m.weibo.cn/", "https://weibo.com/", "https://weibo.cn/"};
            String[] domains = {".weibo.cn", "m.weibo.cn", "weibo.cn",
                    ".weibo.com", "weibo.com", "passport.weibo.com", "passport.weibo.cn"};
            String[] names = {"SUB", "SUBP", "SSOLoginState", "SCF", "ALF", "MLOGIN",
                    "M_WEIBOCN_PARAMS", "_T_WM", "XSRF-TOKEN", "WEIBOCN_FROM",
                    "login_sid_t", "cross_origin_proto", "WBStorage", "wb_view_log"};
            for (String base : bases) {
                for (String d : domains) {
                    for (String n : names) {
                        cm.setCookie(base,
                                n + "=; Domain=" + d + "; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT");
                    }
                }
            }
            cm.flush();
            WebStorage.getInstance().deleteOrigin("https://m.weibo.cn");
            WebStorage.getInstance().deleteOrigin("https://weibo.com");
            WebStorage.getInstance().deleteOrigin("https://weibo.cn");
        } catch (Exception ignored) { }
    }

    // ---------- 评论区图片（登录态分页，原生层带 Cookie 请求） ----------
    public void fetchCommentImages(final String ref, final String cbId) {
        if (fetching) {
            reply(cbId, errorJson("上一条评论还在扫，等它结束再试", false));
            return;
        }
        if (ref == null || ref.length() == 0) {
            reply(cbId, errorJson("没识别到微博帖子 ID，重新解析这条再试", false));
            return;
        }
        if (!isLoggedIn()) {
            reply(cbId, errorJson("微博还没登录，去设置「平台登录」登录微博后能翻更多页", true));
            return;
        }
        fetching = true;
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    reply(cbId, doFetch(ref));
                } catch (Exception e) {
                    reply(cbId, errorJson("微博评论请求失败：" + e.getMessage(), false));
                } finally {
                    fetching = false;
                }
            }
        }).start();
    }

    private JSONObject doFetch(String ref) throws Exception {
        String mid = ref;
        if (!mid.matches("\\d+")) {
            // 链接里是 bid 时先换数字 mid，评论接口认 mid
            JSONObject j = getJson("https://m.weibo.cn/statuses/show?id="
                    + URLEncoder.encode(mid, "UTF-8"));
            if (j != null && j.optInt("ok", 0) == 1) {
                JSONObject d = j.optJSONObject("data");
                if (d != null) {
                    String m = d.optString("mid", "");
                    if (m.length() == 0) m = d.optString("idstr", "");
                    if (m.length() > 0) mid = m;
                }
            }
        }
        JSONArray images = new JSONArray();
        Set<String> seen = new HashSet<String>();
        int scanned = 0;
        int total = -1;
        boolean stoppedEarly = false;
        int maxPage = MAX_PAGES;
        for (int page = 1; page <= maxPage && page <= MAX_PAGES && scanned < MAX_SCANNED; page++) {
            if (page > 1) Thread.sleep(350);
            JSONObject j = getJson("https://m.weibo.cn/api/comments/show?id="
                    + URLEncoder.encode(mid, "UTF-8") + "&page=" + page);
            if (j == null || j.optInt("ok", 0) != 1 || j.optJSONObject("data") == null) {
                if (page == 1) {
                    return errorJson("微博评论接口未返回，登录可能过期，去「平台登录」重新登录微博再试", true);
                }
                stoppedEarly = true;
                break;
            }
            JSONObject d = j.optJSONObject("data");
            if (total < 0 && d.has("total_number")) total = d.optInt("total_number", -1);
            int max = d.optInt("max", 0);
            if (max > 0) maxPage = max;
            JSONArray list = d.optJSONArray("data");
            if (list == null || list.length() == 0) break;
            for (int i = 0; i < list.length() && scanned < MAX_SCANNED; i++) {
                JSONObject c = list.optJSONObject(i);
                if (c == null) continue;
                scanned++;
                addPic(images, seen, c);
                JSONObject subs = c.optJSONObject("comments");
                JSONArray subList = subs != null ? subs.optJSONArray("data") : null;
                if (subList != null) {
                    for (int k = 0; k < subList.length() && scanned < MAX_SCANNED; k++) {
                        JSONObject sub = subList.optJSONObject(k);
                        if (sub == null) continue;
                        scanned++;
                        addPic(images, seen, sub);
                    }
                }
            }
        }
        JSONObject o = new JSONObject();
        o.put("platform", "微博");
        o.put("images", images);
        o.put("scanned", scanned);
        o.put("total", total);
        String note = "";
        if (stoppedEarly && total > scanned) {
            note = "微博只给了前 " + scanned + " 条评论（共 " + total + " 条），更后面的没翻到";
        } else if (scanned >= MAX_SCANNED && total > scanned) {
            note = "只扫了热门评论前 " + scanned + " 条（共 " + total + " 条）";
        }
        o.put("note", note);
        o.put("error", "");
        return o;
    }

    private void addPic(JSONArray images, Set<String> seen, JSONObject c) {
        try {
            JSONObject pic = c.optJSONObject("pic");
            if (pic == null) return;
            String u = "";
            JSONObject large = pic.optJSONObject("large");
            if (large != null) u = large.optString("url", "");
            if (u.length() == 0) u = pic.optString("url", "");
            if (u.startsWith("//")) u = "https:" + u;
            if (u.startsWith("http://")) u = "https://" + u.substring(7);
            if (u.length() == 0 || seen.contains(u)) return;
            seen.add(u);
            JSONObject user = c.optJSONObject("user");
            String text = c.optString("text", "").replaceAll("<[^>]+>", "");
            if (text.length() > 80) text = text.substring(0, 80);
            JSONObject o = new JSONObject();
            o.put("url", u);
            o.put("author", user != null ? user.optString("screen_name", "") : "");
            o.put("text", text);
            int likes = c.optInt("like_counts", 0);
            if (likes == 0) likes = c.optInt("like_count", 0);
            o.put("likes", likes);
            images.put(o);
        } catch (Exception ignored) { }
    }

    private JSONObject getJson(String url) {
        try {
            HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("User-Agent", MOBILE_UA);
            conn.setRequestProperty("Referer", "https://m.weibo.cn/");
            conn.setRequestProperty("Accept", "application/json, text/plain, */*");
            conn.setRequestProperty("X-Requested-With", "XMLHttpRequest");
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && cookie.length() > 0) {
                conn.setRequestProperty("Cookie", cookie);
            }
            int status = conn.getResponseCode();
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            byte[] body = readAll(in);
            if (in != null) in.close();
            conn.disconnect();
            if (body.length == 0) return null;
            return new JSONObject(new String(body, "UTF-8"));
        } catch (Exception e) {
            return null;
        }
    }

    private byte[] readAll(InputStream in) throws Exception {
        if (in == null) return new byte[0];
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) > 0) {
            bos.write(buf, 0, n);
            if (bos.size() > 4 * 1024 * 1024) break;
        }
        return bos.toByteArray();
    }

    private JSONObject errorJson(String message, boolean needLogin) {
        JSONObject o = new JSONObject();
        try {
            o.put("platform", "微博");
            o.put("images", new JSONArray());
            o.put("scanned", 0);
            o.put("total", -1);
            o.put("note", "");
            o.put("error", message);
            o.put("needLogin", needLogin);
        } catch (Exception ignored) { }
        return o;
    }

    private void reply(String cbId, JSONObject payload) {
        bridge.evalJs("window.__onWeiboComments&&window.__onWeiboComments("
                + JSONObject.quote(cbId) + "," + JSONObject.quote(payload.toString()) + ")");
    }

    public void destroy() {
        if (qrLogin != null) { qrLogin.destroy(); qrLogin = null; }
        if (loginWebView != null) {
            loginWebView.destroy();
            loginWebView = null;
        }
        loginContainer = null;
    }
}
