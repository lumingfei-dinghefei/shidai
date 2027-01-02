package com.dinghefei.shidai;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 抖音评论区图片（用户自愿登录方案）：
 * - 登录（3.4 保存登录态版，照网盘应用做法）：应用内 WebView 打开 douyin.com，
 *   用户在网页里扫码或验证码登录后点顶部「保存」，Cookie 登录态保存到手机
 *   本地（SharedPreferences 私有存储 + WebView Cookie 存储），之后评论区图片
 *   带登录态；App 重启时自动恢复。Cookie 值不上传、不回传给 JS 层
 *   （JS 只拿到「是否已登录」），退出登录一并清除。
 * - 取评论图：用户主动点时，后台隐藏 WebView 打开作品页，让页面自己的 JS
 *   签名请求评论接口，拦截 /aweme/v1/web/comment/list 响应提取
 *   image_list / sticker。一次只扫一条作品、约 100 条评论，超时即停。
 * - 退出：清掉抖音域名 Cookie 与站点存储。
 */
public class DouyinWeb {
    private static final String DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/120.0.6099.230 Safari/537.36";
    // 桌面视口：只换桌面 UA 不够，WebView 默认按手机窄视口排版，
    // 登录弹窗（扫码+验证码并排）会横向溢出、二维码被挤出左屏。
    // 强制 meta viewport 宽 1280 + 概览缩放，弹窗完整适配一屏。
    static final String DESKTOP_VIEWPORT_JS =
            "(function(){var m=document.querySelector('meta[name=\"viewport\"]');" +
            "if(!m){m=document.createElement('meta');m.name='viewport';" +
            "(document.head||document.documentElement).appendChild(m);}" +
            "m.setAttribute('content','width=1280');return window.innerWidth;})()";

    static void applyDesktopViewport(WebView view) {
        view.evaluateJavascript(DESKTOP_VIEWPORT_JS, null);
    }

    /**
     * 桌面环境模拟（3.9，豆包分析）：只改 UA/viewport 不够——布局宽已是
     * 1280、区号 +86，弹窗仍是无扫码窄版。抖音登录组件还会看
     * navigator.userAgentData.mobile、maxTouchPoints、pointer/hover、
     * screen 尺寸、devicePixelRatio 等，WebView 仍报移动触摸设备就走
     * 窄版手机号登录。所以页面早期注入覆盖这些特征为 Windows 桌面值：
     * userAgentData.mobile=false/platform=Windows、maxTouchPoints=0、
     * pointer fine/hover hover、screen 1920x1080、devicePixelRatio=1。
     * 注入两处：主文档解析前（desktopDocumentResponse 把脚本插到 head
     * 最前，赶在页面脚本前）+ onPageStarted evaluateJavascript 兜底
     * （不受页面 CSP 限制）。UA 本身已是完整 Windows Chrome 桌面 UA，
     * 无 Android/Mobile/wv 标记；userAgentData brands 版本与 UA 对齐（120）。
     */
    static final String DESKTOP_ENV_JS =
            "(function(){if(window.__shidaiDesktopEnv)return 'already';"
            + "window.__shidaiDesktopEnv=true;"
            + "function def(o,k,v){try{Object.defineProperty(o,k,{configurable:true,get:function(){return v;}});}catch(e){}}"
            + "def(navigator,'maxTouchPoints',0);"
            + "def(navigator,'platform','Win32');"
            + "def(navigator,'vendor','Google Inc.');"
            + "def(navigator,'hardwareConcurrency',8);"
            + "def(navigator,'deviceMemory',8);"
            + "var uad={brands:[{brand:'Google Chrome',version:'120'},"
            + "{brand:'Chromium',version:'120'},{brand:'Not A(Brand',version:'24'}],"
            + "mobile:false,platform:'Windows',"
            + "getHighEntropyValues:function(){return Promise.resolve({"
            + "brands:[{brand:'Google Chrome',version:'120.0.6099.230'},"
            + "{brand:'Chromium',version:'120.0.6099.230'},"
            + "{brand:'Not A(Brand',version:'24.0.0.0'}],"
            + "mobile:false,platform:'Windows',platformVersion:'15.0.0',"
            + "architecture:'x86',bitness:'64',model:'',uaFullVersion:'120.0.6099.230'});},"
            + "toJSON:function(){return{brands:this.brands,mobile:false,platform:'Windows'};}};"
            + "def(navigator,'userAgentData',uad);"
            + "def(window,'devicePixelRatio',1);"
            + "try{var sc=window.screen;"
            + "def(sc,'width',1920);def(sc,'height',1080);"
            + "def(sc,'availWidth',1920);def(sc,'availHeight',1040);"
            + "def(sc,'availLeft',0);def(sc,'availTop',0);"
            + "def(sc,'colorDepth',24);def(sc,'pixelDepth',24);}catch(e){}"
            + "try{delete window.ontouchstart;}catch(e){}"
            + "try{var omm=window.matchMedia.bind(window);"
            + "window.matchMedia=function(q){var r=omm(q);var m=r.matches;"
            + "if(/pointer:\\s*fine|any-pointer:\\s*fine/.test(q))m=true;"
            + "else if(/pointer:\\s*coarse|any-pointer:\\s*coarse/.test(q))m=false;"
            + "else if(/hover:\\s*hover|any-hover:\\s*hover/.test(q))m=true;"
            + "else if(/hover:\\s*none|any-hover:\\s*none/.test(q))m=false;"
            + "return{matches:m,media:q,onchange:null,"
            + "addListener:function(f){try{r.addListener(f);}catch(e){}},"
            + "removeListener:function(f){try{r.removeListener(f);}catch(e){}},"
            + "addEventListener:function(t,f){try{r.addEventListener(t,f);}catch(e){}},"
            + "removeEventListener:function(t,f){try{r.removeEventListener(t,f);}catch(e){}},"
            + "dispatchEvent:function(ev){try{return r.dispatchEvent(ev);}catch(e){return false;}}};};"
            + "}catch(e){}"
            + "return 'ok';})()";

    static void applyDesktopEnv(WebView view) {
        view.evaluateJavascript(DESKTOP_ENV_JS, null);
    }

    /**
     * 真桌面布局：页面加载后再改 meta viewport，Chromium 不会因此重排，
     * 实际布局宽仍是手机窄屏（innerWidth≈400），抖音按窄屏给无扫码区的
     * 窄版登录弹窗（+86 也只有验证码/密码），浏览器电脑模式因布局宽
     * ≈980 才给宽版扫码弹窗。所以在文档解析前拦截主文档，把 viewport
     * 写成 width=1280 再交给 WebView，布局从一开始就是桌面宽，概览模式
     * 再整页缩进一屏。只改 meta 一处；取文档失败/非 200/重定向一律
     * 返回 null 放行原请求，绝不因拦截把页面弄坏。
     */
    static WebResourceResponse desktopDocumentResponse(WebResourceRequest request) {
        try {
            if (request == null || !request.isForMainFrame()) return null;
            String url = String.valueOf(request.getUrl());
            String host = request.getUrl().getHost();
            if (host == null || !(host.equals("www.douyin.com")
                    || host.equals("douyin.com"))) return null;
            HttpURLConnection conn =
                    (HttpURLConnection) new URL(url).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setRequestProperty("User-Agent", DESKTOP_UA);
            conn.setRequestProperty("Accept",
                    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
            conn.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");
            conn.setRequestProperty("Sec-CH-UA",
                    "\"Google Chrome\";v=\"120\", \"Chromium\";v=\"120\", \"Not A(Brand\";v=\"24\"");
            conn.setRequestProperty("Sec-CH-UA-Mobile", "?0");
            conn.setRequestProperty("Sec-CH-UA-Platform", "\"Windows\"");
            conn.setRequestProperty("Accept-Encoding", "identity");
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && cookie.length() > 0) {
                conn.setRequestProperty("Cookie", cookie);
            }
            int status = conn.getResponseCode();
            if (status != 200) { conn.disconnect(); return null; }
            // 服务器下发的 Cookie（ttwid 等）照常落进本机 Cookie 存储
            Map<String, List<String>> headers = conn.getHeaderFields();
            if (headers != null) {
                for (Map.Entry<String, List<String>> e : headers.entrySet()) {
                    if (e.getKey() != null
                            && e.getKey().equalsIgnoreCase("Set-Cookie")
                            && e.getValue() != null) {
                        for (String v : e.getValue()) {
                            // 持久修复：拦截取文档时服务器若下发删除登录
                            // Cookie 的 Set-Cookie（空值/过期），不照单全收，
                            // 否则已保存的登录态会被一次文档请求清掉，
                            // 表现为显示已登录、打开查看页却是未登录。
                            if (isAuthCookieDeletion(v)) continue;
                            CookieManager.getInstance().setCookie(url, v);
                        }
                    }
                }
            }
            InputStream in = conn.getInputStream();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) {
                bos.write(buf, 0, n);
                if (bos.size() > 12 * 1024 * 1024) break;
            }
            in.close();
            conn.disconnect();
            String html = new String(bos.toByteArray(), "UTF-8");
            // 去掉页面自带的窄屏 viewport，再把桌面 viewport 插到 head 最前，
            // 保证解析器第一时间按 1280 布局
            html = html.replaceAll(
                    "(?i)<meta[^>]*name\\s*=\\s*[\"']viewport[\"'][^>]*>", "");
            String meta = "<meta name=\"viewport\" content=\"width=1280\">";
            java.util.regex.Matcher head = java.util.regex.Pattern
                    .compile("(?i)<head[^>]*>").matcher(html);
            if (head.find()) {
                html = html.substring(0, head.end()) + meta
                        + "<script>" + DESKTOP_ENV_JS + "</script>"
                        + html.substring(head.end());
            } else {
                html = meta + "<script>" + DESKTOP_ENV_JS + "</script>" + html;
            }
            Map<String, String> respHeaders = new HashMap<String, String>();
            respHeaders.put("Cache-Control", "no-store");
            return new WebResourceResponse("text/html", "UTF-8", 200, "OK",
                    respHeaders,
                    new ByteArrayInputStream(html.getBytes("UTF-8")));
        } catch (Exception e) {
            return null;
        }
    }


    // ---------- 登录 Cookie 收集/判定（持久修复） ----------
    private static final String[] AUTH_COOKIE_NAMES = {
            "sessionid", "sessionid_ss", "sid_tt", "sid_guard",
            "uid_tt", "uid_tt_ss", "sid_ucp_v1", "ssid_ucp_v1",
            "passport_auth_status", "passport_auth_status_ss"};

    private static boolean isAuthCookieName(String name) {
        for (String n : AUTH_COOKIE_NAMES) if (n.equals(name)) return true;
        return false;
    }

    /** Set-Cookie 是否在删除登录 Cookie（空值或已过期）。 */
    private static boolean isAuthCookieDeletion(String setCookie) {
        try {
            if (setCookie == null) return false;
            String first = setCookie.split(";", 2)[0].trim();
            int eq = first.indexOf('=');
            if (eq < 0) return false;
            String name = first.substring(0, eq).trim();
            if (!isAuthCookieName(name)) return false;
            String value = first.substring(eq + 1).trim();
            if (value.length() == 0) return true;
            String low = setCookie.toLowerCase();
            if (low.contains("max-age=0") || low.contains("max-age=-")) return true;
            if (low.contains("expires=thu, 01 jan 1970")) return true;
            return false;
        } catch (Exception e) { return false; }
    }

    private static java.util.LinkedHashMap<String, String> parseCookiePairs(String cookie) {
        java.util.LinkedHashMap<String, String> map =
                new java.util.LinkedHashMap<String, String>();
        if (cookie == null) return map;
        for (String pair : cookie.split(";")) {
            String kv = pair.trim();
            int eq = kv.indexOf('=');
            if (eq <= 0) continue;
            map.put(kv.substring(0, eq).trim(), kv.substring(eq + 1).trim());
        }
        return map;
    }

    /**
     * 全量收集 Cookie：此前只取 www.douyin.com/ 一份，路径/子域名受限的
     * 登录 Cookie（passport 等）会漏存，恢复后页面仍是未登录。现在合并
     * 多个域名与路径下能取到的全部 Cookie（同名以靠后的为准）。
     */
    private static java.util.LinkedHashMap<String, String> collectCookies(String... urls) {
        java.util.LinkedHashMap<String, String> map =
                new java.util.LinkedHashMap<String, String>();
        for (String u : urls) {
            try {
                String c = CookieManager.getInstance().getCookie(u);
                map.putAll(parseCookiePairs(c));
            } catch (Exception ignored) { }
        }
        return map;
    }

    private static java.util.LinkedHashMap<String, String> collectDouyinCookies() {
        return collectCookies(
                "https://douyin.com/",
                "https://www.douyin.com/passport/",
                "https://www.douyin.com/jingxuan",
                "https://www.douyin.com/");
    }

    private static String joinCookiePairs(java.util.Map<String, String> map) {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : map.entrySet()) {
            if (sb.length() > 0) sb.append("; ");
            sb.append(e.getKey()).append('=').append(e.getValue());
        }
        return sb.toString();
    }

    /** 真登录判定：session 与 uid/sid_tt 成套才算，避免匿名 sessionid 误报已登录。 */
    private static boolean hasAuthCookies(java.util.Map<String, String> map) {
        boolean session = valueLen(map, "sessionid_ss") > 8
                || valueLen(map, "sessionid") > 8;
        boolean uid = valueLen(map, "uid_tt") > 0
                || valueLen(map, "uid_tt_ss") > 0
                || valueLen(map, "sid_tt") > 8;
        return session && uid;
    }

    private static int valueLen(java.util.Map<String, String> map, String name) {
        String v = map.get(name);
        return v == null ? 0 : v.length();
    }

    private static final int MAX_SCANNED = 100;
    private static final long FETCH_TIMEOUT_MS = 30000;
    private static final long QUIET_FINISH_MS = 10000;

    private final Activity activity;
    private final FrameLayout root;
    private final JsBridge bridge;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private LinearLayout loginContainer = null;
    private WebView loginWebView = null;
    // 内置浏览器：桌面模式默认开（宽版布局出扫码二维码），可关
    private boolean browserDesktopMode = true;
    private EditText browserAddressBar = null;
    private static final String MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 13; PEQM00) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/120.0.6099.230 Mobile Safari/537.36";
    private QrLogin qrLogin = null;

    // 评论抓取会话状态（拦截回调在后台线程，访问需 synchronized(this)）
    private WebView hiddenWebView = null;
    private String fetchCbId = null;
    private long fetchStartedAt = 0;
    private long lastResponseAt = 0;
    private boolean gotResponse = false;
    private boolean hasMore = true;
    private int scanned = 0;
    private int total = -1;
    private String fetchError = "";
    private final JSONArray fetchImages = new JSONArray();
    private final Set<String> seenCids = new HashSet<String>();
    private final Set<String> seenUrls = new HashSet<String>();
    private Runnable fetchTicker = null;

    public DouyinWeb(Activity activity, FrameLayout root, JsBridge bridge) {
        this.activity = activity;
        this.root = root;
        this.bridge = bridge;
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        restoreSavedCookies();
    }

    // ---------- 保存登录态（只存手机本地，Cookie 值永不离开原生层） ----------
    private SharedPreferences loginPrefs() {
        return activity.getSharedPreferences("douyin_login", Context.MODE_PRIVATE);
    }

    /** 点「保存」时把当前抖音 Cookie 登录态存到手机本地。未登录返回 false。 */
    public boolean saveLoginState() { return saveLoginState(false); }

    /**
     * 保存登录态（持久修复）：全域名/多路径合并收集后同步 commit 落盘
     * （此前只存 www 一份且 apply 异步，漏存/被杀进程都会丢）。
     * force=true 用于页面已确认登录（头像在）但 Cookie 判定还没跟上时，
     * 照样把全量 Cookie 存下，不让登录成功却没保存。
     */
    public boolean saveLoginState(boolean force) {
        CookieManager.getInstance().flush();
        java.util.LinkedHashMap<String, String> map = collectDouyinCookies();
        if (!force && !hasAuthCookies(map)) return false;
        if (map.isEmpty()) return false;
        java.util.LinkedHashMap<String, String> ies = collectCookies(
                "https://www.iesdouyin.com/", "https://iesdouyin.com/");
        String cookie = joinCookiePairs(map);
        // 与已存快照相同就不重复写（onPageFinished 刷新快照时省 IO）
        if (cookie.equals(loginPrefs().getString("cookie", ""))) return true;
        return loginPrefs().edit()
                .putString("cookie", cookie)
                .putString("cookie_ies", joinCookiePairs(ies))
                .putLong("savedAt", System.currentTimeMillis())
                .commit();
    }

    /**
     * 把保存的登录态恢复进 WebView Cookie 存储（持久修复）：
     * 此前只要 Cookie 存储里有 sessionid 就跳过恢复，残留的匿名/过期
     * sessionid 会把真登录态挡在外面，显示已登录、打开却是未登录。
     * 现在每次打开查看页/抓评论前都合并恢复：缺失的 Cookie 补齐；
     * 当前登录 Cookie 不成套时，成套的已存登录 Cookie 覆盖残留值。
     */
    private void restoreSavedCookies() {
        try {
            String saved = loginPrefs().getString("cookie", "");
            if (saved != null && saved.length() > 0) {
                java.util.LinkedHashMap<String, String> savedMap = parseCookiePairs(saved);
                java.util.LinkedHashMap<String, String> current = collectDouyinCookies();
                boolean currentComplete = hasAuthCookies(current);
                CookieManager cm = CookieManager.getInstance();
                for (Map.Entry<String, String> e : savedMap.entrySet()) {
                    String name = e.getKey();
                    boolean missing = !current.containsKey(name)
                            || current.get(name).length() == 0;
                    boolean overwriteAuth = !currentComplete && isAuthCookieName(name);
                    if (missing || overwriteAuth) {
                        cm.setCookie("https://www.douyin.com/",
                                name + "=" + e.getValue()
                                        + "; Domain=.douyin.com; Path=/");
                    }
                }
            }
            String savedIes = loginPrefs().getString("cookie_ies", "");
            if (savedIes != null && savedIes.length() > 0) {
                CookieManager cm = CookieManager.getInstance();
                for (Map.Entry<String, String> e : parseCookiePairs(savedIes).entrySet()) {
                    cm.setCookie("https://www.iesdouyin.com/",
                            e.getKey() + "=" + e.getValue()
                                    + "; Domain=.iesdouyin.com; Path=/");
                }
            }
            CookieManager.getInstance().flush();
        } catch (Exception ignored) { }
    }

    private int dp(int v) {
        return (int) (v * activity.getResources().getDisplayMetrics().density + 0.5f);
    }

    private WebView makeWebView() {
        WebView wv = new WebView(activity);
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUserAgentString(DESKTOP_UA);
        // 桌面视口适配：宽视口 + 概览模式把 1280 宽页面缩进一屏，
        // 登录弹窗的扫码二维码与验证码并排完整显示；允许双指缩放细看。
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);
        return wv;
    }

    // ---------- 登录状态（只回布尔，Cookie 值永不离开原生层） ----------
    public boolean isLoggedIn() {
        try {
            return hasAuthCookies(collectDouyinCookies());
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

        Button close = new Button(activity);
        close.setText("关闭");
        close.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { closeLogin(false); }
        });
        bar.addView(close);

        // 内置浏览器地址栏：输网址回车打开，页面跳转自动更新
        browserAddressBar = new EditText(activity);
        browserAddressBar.setSingleLine(true);
        browserAddressBar.setTextSize(13);
        browserAddressBar.setHint("输入网址");
        browserAddressBar.setImeOptions(EditorInfo.IME_ACTION_GO);
        browserAddressBar.setText("https://www.douyin.com/jingxuan");
        browserAddressBar.setOnEditorActionListener(
                new TextView.OnEditorActionListener() {
                    @Override
                    public boolean onEditorAction(TextView v, int actionId,
                                                  android.view.KeyEvent event) {
                        String u = v.getText().toString().trim();
                        if (u.length() == 0) return true;
                        if (!u.startsWith("http://") && !u.startsWith("https://")) {
                            u = "https://" + u;
                        }
                        if (loginWebView != null) loginWebView.loadUrl(u);
                        return true;
                    }
                });
        bar.addView(browserAddressBar, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        // 照网盘应用做法：网页里登录好，点「保存」把登录态存到手机本地
        Button save = new Button(activity);
        save.setText("保存");
        save.setTypeface(Typeface.DEFAULT_BOLD);
        save.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                if (saveLoginState()) {
                    closeLogin(true);
                } else {
                    Toast.makeText(activity,
                            "还没检测到登录：在网页里扫码或验证码登录好，再点「保存」",
                            Toast.LENGTH_LONG).show();
                }
            }
        });
        bar.addView(save);
        loginContainer.addView(bar);

        // 内置浏览器工具栏：返回 / 刷新 / 桌面模式开关，页面双指自由缩放可点
        LinearLayout tools = new LinearLayout(activity);
        tools.setOrientation(LinearLayout.HORIZONTAL);
        tools.setGravity(Gravity.CENTER_VERTICAL);
        tools.setPadding(dp(10), dp(2), dp(10), dp(6));
        tools.setBackgroundColor(Color.rgb(244, 248, 253));
        Button back = new Button(activity);
        back.setText("返回");
        back.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                if (loginWebView != null && loginWebView.canGoBack()) {
                    loginWebView.goBack();
                } else {
                    closeLogin(false);
                }
            }
        });
        tools.addView(back, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button refresh = new Button(activity);
        refresh.setText("刷新");
        refresh.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                if (loginWebView != null) loginWebView.reload();
            }
        });
        tools.addView(refresh, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        final Button desktopToggle = new Button(activity);
        desktopToggle.setText("桌面模式:开");
        desktopToggle.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                browserDesktopMode = !browserDesktopMode;
                desktopToggle.setText(browserDesktopMode ? "桌面模式:开" : "桌面模式:关");
                if (loginWebView != null) {
                    loginWebView.getSettings().setUserAgentString(
                            browserDesktopMode ? DESKTOP_UA : MOBILE_UA);
                    loginWebView.reload();
                }
            }
        });
        tools.addView(desktopToggle, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1.4f));
        loginContainer.addView(tools);

        TextView hint = new TextView(activity);
        hint.setText("内置浏览器宽版：扫码或验证码登录，登录好点右上角「保存」，登录态只存在这台手机。双指可自由放大缩小。");
        hint.setTextSize(12);
        hint.setTextColor(Color.rgb(70, 90, 120));
        hint.setPadding(dp(14), dp(2), dp(14), dp(6));
        hint.setBackgroundColor(Color.rgb(244, 248, 253));
        loginContainer.addView(hint);

        loginWebView = makeWebView();
        loginWebView.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        loginWebView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view,
                                                              WebResourceRequest request) {
                // 文档解析前注入桌面 viewport，弹窗才有扫码区（见 desktopDocumentResponse）
                return browserDesktopMode ? desktopDocumentResponse(request) : null;
            }

            @Override
            public void onPageStarted(WebView view, String url,
                                      android.graphics.Bitmap favicon) {
                if (browserDesktopMode) { applyDesktopViewport(view); applyDesktopEnv(view); }
                if (browserAddressBar != null && url != null
                        && !browserAddressBar.hasFocus()) {
                    browserAddressBar.setText(url);
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                if (browserDesktopMode) { applyDesktopViewport(view); applyDesktopEnv(view); }
                if (browserAddressBar != null && url != null
                        && !browserAddressBar.hasFocus()) {
                    browserAddressBar.setText(url);
                }
                // 已登录就刷新本地快照（Cookie 轮换后保存的仍是最新成套登录态）
                if (isLoggedIn()) saveLoginState();
                // 没登录时帮点一下页面上的「登录」按钮，省得用户找
                if (!isLoggedIn()) {
                    view.evaluateJavascript(
                            "(function(){var els=document.querySelectorAll('button,a,div,span');" +
                            "for(var i=0;i<els.length;i++){var t=(els[i].textContent||'').trim();" +
                            "if(t==='登录'){els[i].click();return true;}}return false;})()",
                            null);
                }
            }
        });
        loginContainer.addView(loginWebView);
        root.addView(loginContainer);
        // 持久修复：查看抖音打开前先把保存的登录态恢复进 Cookie 存储，
        // 此前只在 App 启动和抓评论时恢复，查看页常是未登录界面。
        restoreSavedCookies();
        CookieManager.getInstance().flush();
        // 与二维码路线一致开精选页（用户浏览器电脑模式实测出码的页面）
        loginWebView.loadUrl("https://www.douyin.com/jingxuan");
    }

    private void closeLogin(boolean checkDone) {
        CookieManager.getInstance().flush();
        boolean loggedIn = isLoggedIn();
        if (loggedIn) saveLoginState();
        browserAddressBar = null;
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
                    loggedIn ? "抖音登录态已保存到这台手机，可以拿评论区图片了" : "还没检测到登录，登录后再点「保存」",
                    Toast.LENGTH_SHORT).show();
        }
        bridge.evalJs("window.__onDouyinLogin&&window.__onDouyinLogin(" + loggedIn + ")");
    }

    /** 二维码登录：网页隐藏后台自动点登录，只显示拾袋二维码卡片。 */
    public void openQrLogin() {
        restoreSavedCookies();
        CookieManager.getInstance().flush();
        if (qrLogin == null) qrLogin = new QrLogin(activity, root);
        // 简化路线（用户要求）：只开 jingxuan 页（桌面 UA），页面打开后
        // 只点一次右上角「登录」，静等弹窗二维码自己加载出来再提取显示；
        // 不注入接口直连（会被风控 4031）、不中途换路、不反复点击。
        // 用户全程只看拾袋二维码卡片，不进网页。
        qrLogin.open("抖音", "https://www.douyin.com/jingxuan",
                new QrLogin.Checker() {
                    @Override public boolean isLoggedIn() { return DouyinWeb.this.isLoggedIn(); }
                },
                new QrLogin.Done() {
                    @Override public void onDone(boolean loggedIn) {
                        if (loggedIn) saveLoginState(true);
                        bridge.evalJs("window.__onDouyinLogin&&window.__onDouyinLogin("
                                + loggedIn + ")");
                    }
                },
                new Runnable() {
                    @Override public void run() { openLogin(); }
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

    // ---------- 退出登录：清抖音 Cookie 与站点存储 ----------
    public void logout() {
        try {
            loginPrefs().edit().clear().apply();
            CookieManager cm = CookieManager.getInstance();
            String[] domains = {".douyin.com", "www.douyin.com", "douyin.com",
                    ".iesdouyin.com", "www.iesdouyin.com"};
            String[] names = {"sessionid", "sessionid_ss", "sid_tt", "sid_guard",
                    "uid_tt", "uid_tt_ss", "passport_csrf_token",
                    "passport_csrf_token_default", "s_v_web_id", "ttwid", "msToken",
                    "verifyFp", "fp", "UIFID", "UIFID_TEMP", "biz_trace_id",
                    "store-region", "store-region-src", "is_staff_user",
                    "has_biz_token", "odin_tt", "passport_auth_status",
                    "passport_auth_status_ss", "sid_ucp_v1", "ssid_ucp_v1"};
            for (String d : domains) {
                for (String n : names) {
                    cm.setCookie("https://www.douyin.com/",
                            n + "=; Domain=" + d + "; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT");
                }
            }
            cm.flush();
            WebStorage.getInstance().deleteOrigin("https://www.douyin.com");
            WebStorage.getInstance().deleteOrigin("https://www.iesdouyin.com");
        } catch (Exception ignored) { }
    }

    // ---------- 评论区图片抓取 ----------
    public synchronized void fetchCommentImages(String awemeId, String kind, String cbId) {
        if (fetchCbId != null) {
            replyFetch(cbId, errorJson("上一条评论还在扫，等它结束再试"));
            return;
        }
        if (awemeId == null || !awemeId.matches("\\d{6,}")) {
            replyFetch(cbId, errorJson("没识别到抖音作品 ID，重新解析这条再试"));
            return;
        }
        // 登录态真正带上：先恢复本地保存的 Cookie 并落盘，再判登录
        restoreSavedCookies();
        CookieManager.getInstance().flush();
        if (!isLoggedIn()) {
            JSONObject o = errorJson("抖音评论图片需要先在拾袋里登录抖音");
            try { o.put("needLogin", true); } catch (Exception ignored) { }
            replyFetch(cbId, o);
            return;
        }
        fetchCbId = cbId;
        fetchStartedAt = System.currentTimeMillis();
        lastResponseAt = 0;
        gotResponse = false;
        hasMore = true;
        scanned = 0;
        total = -1;
        fetchError = "";
        seenCids.clear();
        seenUrls.clear();
        while (fetchImages.length() > 0) fetchImages.remove(0);

        hiddenWebView = makeWebView();
        // 审查修复：此前 2x2dp 隐藏页视口太小，作品页评论区常不触发加载；
        // 给真实尺寸（仍几乎透明、不可点），桌面布局下评论列表才会请求。
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(dp(360), dp(640),
                Gravity.BOTTOM | Gravity.END);
        hiddenWebView.setLayoutParams(lp);
        hiddenWebView.setAlpha(0.01f);
        hiddenWebView.setClickable(false);
        hiddenWebView.setFocusable(false);
        hiddenWebView.setFocusableInTouchMode(false);
        hiddenWebView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view,
                                                              WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.contains("/aweme/v1/web/comment/list")
                        || url.contains("/aweme/v1/web/comment/reply/list")) {
                    return interceptCommentRequest(url, request.getRequestHeaders());
                }
                // 审查修复：评论隐藏页此前没走桌面布局拦截，主文档仍是
                // 手机窄屏、评论区形态不对；与登录页一样解析前注入 1280。
                return desktopDocumentResponse(request);
            }

            @Override
            public void onPageStarted(WebView view, String url,
                                      android.graphics.Bitmap favicon) {
                applyDesktopViewport(view);
                applyDesktopEnv(view);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                applyDesktopViewport(view);
                applyDesktopEnv(view);
                scrollComments(view);
            }
        });
        root.addView(hiddenWebView);
        String pageKind = "note".equals(kind) ? "note" : "video";
        hiddenWebView.loadUrl("https://www.douyin.com/" + pageKind + "/" + awemeId);

        fetchTicker = new Runnable() {
            @Override public void run() {
                synchronized (DouyinWeb.this) {
                    if (fetchCbId == null) return;
                    long now = System.currentTimeMillis();
                    boolean done = scanned >= MAX_SCANNED
                            || (gotResponse && !hasMore)
                            || (gotResponse && now - lastResponseAt > QUIET_FINISH_MS)
                            || now - fetchStartedAt > FETCH_TIMEOUT_MS;
                    if (done) {
                        finishFetch();
                        return;
                    }
                }
                if (hiddenWebView != null) scrollComments(hiddenWebView);
                mainHandler.postDelayed(this, 1200);
            }
        };
        mainHandler.postDelayed(fetchTicker, 1200);
    }

    private void scrollComments(WebView view) {
        view.evaluateJavascript(
                "(function(){" +
                "var sels=['[data-e2e=\"comment-list\"]','[class*=\"comment-mainContent\"]'," +
                "'[class*=\"CommentList\"]','[class*=\"commentList\"]'];" +
                "for(var s=0;s<sels.length;s++){var els=document.querySelectorAll(sels[s]);" +
                "for(var i=0;i<els.length;i++){els[i].scrollTop=els[i].scrollHeight;}}" +
                "var tabs=document.querySelectorAll('[data-e2e=\"feed-comment-icon\"],[data-e2e=\"comment-icon\"],button,div,span');" +
                "for(var t=0;t<tabs.length;t++){var tt=(tabs[t].textContent||'').trim();" +
                "if(tt==='全部评论'||tt==='评论'){try{tabs[t].click();}catch(e){}break;}}" +
                "window.scrollTo(0,document.documentElement.scrollHeight);" +
                "try{window.dispatchEvent(new Event('scroll'));}catch(e){}" +
                "var all=document.querySelectorAll('div');" +
                "for(var j=0;j<all.length;j++){var e=all[j];" +
                "if(e.scrollHeight>e.clientHeight+200&&e.clientHeight>200){" +
                "e.scrollTop=e.scrollHeight;}}" +
                "return true;})()",
                null);
    }

    /** 后台线程：用页面自己的签名 URL + 本机 Cookie 取评论响应，解析后原样回给页面。 */
    private WebResourceResponse interceptCommentRequest(String url,
                                                        Map<String, String> reqHeaders) {
        try {
            HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setRequestMethod("GET");
            // 审查修复：先透传页面请求头（跳过 Cookie 避免与登录态重复拼接），
            // 再用本机 Cookie 存储的登录态覆盖，确保 sessionid 等真正带上。
            if (reqHeaders != null) {
                for (Map.Entry<String, String> e : reqHeaders.entrySet()) {
                    String k = e.getKey();
                    if (k == null) continue;
                    String lk = k.toLowerCase();
                    if (lk.equals("host") || lk.equals("content-length")
                            || lk.equals("accept-encoding") || lk.equals("cookie")) continue;
                    conn.setRequestProperty(k, e.getValue());
                }
            }
            conn.setRequestProperty("User-Agent", DESKTOP_UA);
            conn.setRequestProperty("Referer", "https://www.douyin.com/");
            conn.setRequestProperty("Accept", "application/json, text/plain, */*");
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie == null || cookie.length() == 0) {
                cookie = CookieManager.getInstance().getCookie("https://www.douyin.com/");
            }
            if (cookie != null && cookie.length() > 0) {
                conn.setRequestProperty("Cookie", cookie);
            }
            int status = conn.getResponseCode();
            Map<String, List<String>> respCookieHeaders = conn.getHeaderFields();
            if (respCookieHeaders != null) {
                for (Map.Entry<String, List<String>> e : respCookieHeaders.entrySet()) {
                    if (e.getKey() != null && e.getKey().equalsIgnoreCase("Set-Cookie")
                            && e.getValue() != null) {
                        for (String v : e.getValue()) {
                            if (isAuthCookieDeletion(v)) continue;
                            CookieManager.getInstance().setCookie(url, v);
                        }
                    }
                }
                CookieManager.getInstance().flush();
            }
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            byte[] body = readAll(in);
            if (in != null) in.close();
            String contentType = conn.getContentType();
            conn.disconnect();
            if (status >= 200 && status < 300 && body.length > 0) {
                collectComments(new String(body, "UTF-8"));
            }
            Map<String, String> respHeaders = new HashMap<String, String>();
            respHeaders.put("Access-Control-Allow-Origin", "https://www.douyin.com");
            respHeaders.put("Access-Control-Allow-Credentials", "true");
            return new WebResourceResponse(
                    contentType != null && contentType.contains("json")
                            ? "application/json" : "text/plain",
                    "UTF-8",
                    status >= 100 && status < 600 ? status : 200,
                    status >= 200 && status < 300 ? "OK" : "Error",
                    respHeaders,
                    new ByteArrayInputStream(body));
        } catch (Exception e) {
            synchronized (this) {
                if (fetchError.length() == 0) fetchError = "评论请求失败：" + e.getMessage();
            }
            return null; // 放行让页面自己请求，不因拦截失败拖垮页面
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

    private synchronized void collectComments(String json) {
        try {
            JSONObject rootJson = new JSONObject(json);
            int statusCode = rootJson.optInt("status_code", 0);
            if (statusCode != 0) {
                String msg = rootJson.optString("status_msg", "");
                if (fetchError.length() == 0) {
                    fetchError = "抖音评论接口：" + (msg.length() > 0 ? msg : ("status_code " + statusCode));
                }
                gotResponse = true;
                lastResponseAt = System.currentTimeMillis();
                hasMore = false;
                return;
            }
            if (rootJson.has("total")) total = rootJson.optInt("total", total);
            hasMore = rootJson.optInt("has_more", 0) == 1;
            JSONArray comments = rootJson.optJSONArray("comments");
            gotResponse = true;
            lastResponseAt = System.currentTimeMillis();
            if (comments == null) return;
            for (int i = 0; i < comments.length(); i++) {
                JSONObject c = comments.optJSONObject(i);
                if (c == null) continue;
                String cid = c.optString("cid", "");
                if (cid.length() > 0) {
                    if (seenCids.contains(cid)) continue;
                    seenCids.add(cid);
                }
                if (scanned < MAX_SCANNED) scanned++;
                String author = "";
                JSONObject user = c.optJSONObject("user");
                if (user != null) author = user.optString("nickname", "");
                String text = c.optString("text", "");
                if (text.length() > 80) text = text.substring(0, 80);
                int likes = c.optInt("digg_count", 0);

                JSONArray imageList = c.optJSONArray("image_list");
                if (imageList != null) {
                    for (int j = 0; j < imageList.length(); j++) {
                        JSONObject im = imageList.optJSONObject(j);
                        if (im == null) continue;
                        String u = firstUrlOf(im);
                        if (u.length() == 0) u = firstUrlOf(im.optJSONObject("origin_url"));
                        if (u.length() == 0) u = firstUrlOf(im.optJSONObject("download_url"));
                        if (u.length() == 0) u = firstUrlOf(im.optJSONObject("medium_url"));
                        if (u.length() == 0) u = firstUrlOf(im.optJSONObject("crop_url"));
                        if (u.length() == 0) u = firstUrlOf(im.optJSONObject("thumb_url"));
                        addImage(u, author, text, likes);
                    }
                }
                JSONObject sticker = c.optJSONObject("sticker");
                if (sticker != null) {
                    String u = firstUrlOf(sticker.optJSONObject("static_url"));
                    if (u.length() == 0) u = firstUrlOf(sticker.optJSONObject("animate_url"));
                    addImage(u, author, text.length() > 0 ? text : "[表情包]", likes);
                }
            }
        } catch (Exception ignored) { }
    }

    private String firstUrlOf(JSONObject holder) {
        if (holder == null) return "";
        JSONArray list = holder.optJSONArray("url_list");
        if (list == null || list.length() == 0) return "";
        String u = list.optString(0, "");
        if (u.startsWith("//")) u = "https:" + u;
        if (u.startsWith("http://")) u = "https://" + u.substring(7);
        return u;
    }

    private void addImage(String url, String author, String text, int likes) {
        if (url == null || url.length() == 0 || seenUrls.contains(url)) return;
        seenUrls.add(url);
        try {
            JSONObject o = new JSONObject();
            o.put("url", url);
            o.put("author", author);
            o.put("text", text);
            o.put("likes", likes);
            fetchImages.put(o);
        } catch (Exception ignored) { }
    }

    private JSONObject errorJson(String message) {
        JSONObject o = new JSONObject();
        try {
            o.put("platform", "抖音");
            o.put("images", new JSONArray());
            o.put("scanned", 0);
            o.put("total", -1);
            o.put("note", "");
            o.put("error", message);
        } catch (Exception ignored) { }
        return o;
    }

    private void replyFetch(String cbId, JSONObject payload) {
        bridge.evalJs("window.__onDouyinComments&&window.__onDouyinComments("
                + JSONObject.quote(cbId) + "," + JSONObject.quote(payload.toString()) + ")");
    }

    private synchronized void finishFetch() {
        String cbId = fetchCbId;
        fetchCbId = null;
        if (fetchTicker != null) {
            mainHandler.removeCallbacks(fetchTicker);
            fetchTicker = null;
        }
        if (hiddenWebView != null) {
            final WebView wv = hiddenWebView;
            hiddenWebView = null;
            mainHandler.post(new Runnable() {
                @Override public void run() {
                    root.removeView(wv);
                    wv.destroy();
                }
            });
        }
        if (cbId == null) return;
        JSONObject o = new JSONObject();
        try {
            o.put("platform", "抖音");
            o.put("images", fetchImages);
            o.put("scanned", scanned);
            o.put("total", total);
            String note = "";
            if (!gotResponse) {
                o.put("error", "没截到抖音评论请求：页面可能要求验证，或结构变了。"
                        + "先在设置里打开抖音登录页确认能正常看评论，再回来重试。");
                o.put("needLogin", !isLoggedIn());
            } else if (fetchError.length() > 0 && fetchImages.length() == 0 && scanned == 0) {
                o.put("error", fetchError + "。登录可能过期，去设置里重新登录抖音再试。");
                o.put("needLogin", true);
            } else {
                if (hasMore && scanned >= MAX_SCANNED && total > scanned) {
                    note = "只扫了热门评论前 " + scanned + " 条（共 " + total + " 条）";
                } else if (fetchError.length() > 0) {
                    note = fetchError;
                }
                o.put("error", "");
            }
            o.put("note", note);
        } catch (Exception ignored) { }
        replyFetch(cbId, o);
    }

    public void destroy() {
        if (qrLogin != null) { qrLogin.destroy(); qrLogin = null; }
        if (fetchTicker != null) mainHandler.removeCallbacks(fetchTicker);
        if (hiddenWebView != null) {
            root.removeView(hiddenWebView);
            hiddenWebView.destroy();
            hiddenWebView = null;
        }
        if (loginWebView != null) {
            loginWebView.destroy();
            loginWebView = null;
        }
        loginContainer = null;
        fetchCbId = null;
    }
}
