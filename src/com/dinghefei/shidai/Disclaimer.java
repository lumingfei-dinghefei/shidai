package com.dinghefei.shidai;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * 首次启动免责声明。同意记录只存本机 SharedPreferences（版本号+时间），
 * 不采集 IMEI/Android ID 等设备唯一标识，不上传，无服务器绑定；
 * 每台安装手机各自首次弹窗。声明升级时调大 DISCLAIMER_VERSION 重新弹。
 */
public class Disclaimer {
    public static final int DISCLAIMER_VERSION = 4;
    private static final String PREFS = "shidai_prefs";
    private static final String KEY_VERSION = "disclaimer_version";
    private static final String KEY_AGREED_AT = "disclaimer_agreed_at";

    public static final String TITLE = "《拾袋》使用须知与免责声明";
    public static final String[] PARAGRAPHS = {
        "1. 本应用永久免费，无广告。",
        "2. 本应用为个人学习与自用工具，仅用于解析和保存用户本人有权访问的公开内容。用户应确保其使用行为符合所在国家或地区的法律法规，以及内容来源平台的服务条款。",
        "3. 本应用不提供、不绕过任何会员、付费、加密（DRM）或访问控制措施。解析结果来自公开页面；评论区图片是唯一例外：由用户自愿在应用内登录抖音/微博后，仅在用户主动点击时读取该作品公开评论中的图片。版权归原作者或权利方所有。",
        "4. 用户通过本应用保存的内容仅供个人学习、欣赏使用，不得用于商业用途，不得未经权利方许可进行传播、转载或二次发布。因用户使用、传播所保存内容而产生的任何纠纷与责任，由用户自行承担。",
        "5. 各平台页面结构与规则可能随时变化，解析功能不保证长期可用或对所有链接有效；因平台限制导致解析失败，属正常情况。",
        "6. 本应用在设备本地运行，不收集、不上传用户的账号、密码、设备标识或个人数据；抖音/微博登录状态只保存在用户设备本地，可在设置「平台登录」中一键退出清除。解析与下载均由用户设备直接完成，文件保存在用户设备中，请自行妥善保管。",
        "7. 本应用按「现状」提供，不对使用本应用造成的任何直接或间接损失承担责任。继续使用即表示你已阅读、理解并同意以上全部内容。"
    };

    public static final String SIGNATURE = "懒羊羊大王制作";

    public static String fullText() {
        StringBuilder sb = new StringBuilder(TITLE);
        sb.append("\n").append(SIGNATURE);
        for (String p : PARAGRAPHS) sb.append("\n\n").append(p);
        return sb.toString();
    }

    public static boolean hasConsented(Context ctx) {
        return consentedVersion(ctx) >= DISCLAIMER_VERSION;
    }

    public static int consentedVersion(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return sp.getInt(KEY_VERSION, 0);
    }

    public static long agreedAt(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return sp.getLong(KEY_AGREED_AT, 0);
    }

    public static void recordConsent(Context ctx) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putInt(KEY_VERSION, DISCLAIMER_VERSION)
                .putLong(KEY_AGREED_AT, System.currentTimeMillis())
                .apply();
    }
}
