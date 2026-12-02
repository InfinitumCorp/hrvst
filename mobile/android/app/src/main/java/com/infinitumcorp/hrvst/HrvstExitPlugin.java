package com.infinitumcorp.hrvst;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.List;

/**
 * HRVST's own crash and ANR telemetry: on launch, the web app asks how earlier runs of this app ended.
 * Android keeps the reasons (Android 11+); each crash, native crash or ANR newer than the last one
 * reported is returned once, as its kind and time only. No stack, message, trace file or device
 * identifier leaves the phone through this plugin.
 */
@CapacitorPlugin(name = "HrvstExit")
public class HrvstExitPlugin extends Plugin {
    private static final String PREFS = "hrvst_exit";
    private static final String LAST = "last_reported";

    @PluginMethod
    public void pending(PluginCall call) {
        JSArray exits = new JSArray();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Context ctx = getContext();
            ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
            SharedPreferences prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            long last = prefs.getLong(LAST, 0L);
            long newest = last;
            if (am != null) {
                List<ApplicationExitInfo> infos = am.getHistoricalProcessExitReasons(ctx.getPackageName(), 0, 10);
                for (ApplicationExitInfo info : infos) {
                    if (info.getTimestamp() <= last) continue;
                    String kind = kindOf(info.getReason());
                    newest = Math.max(newest, info.getTimestamp());
                    if (kind == null) continue;
                    JSObject exit = new JSObject();
                    exit.put("kind", kind);
                    exit.put("native", info.getReason() == ApplicationExitInfo.REASON_CRASH_NATIVE);
                    exit.put("at", info.getTimestamp());
                    exits.put(exit);
                }
                // The first launch only notes where to start: exits from before HRVST collected are not sent.
                prefs.edit().putLong(LAST, last == 0L ? Math.max(newest, System.currentTimeMillis()) : newest).apply();
                if (last == 0L) exits = new JSArray();
            }
        }
        JSObject result = new JSObject();
        result.put("exits", exits);
        call.resolve(result);
    }

    private static String kindOf(int reason) {
        if (reason == ApplicationExitInfo.REASON_CRASH || reason == ApplicationExitInfo.REASON_CRASH_NATIVE) return "crash";
        if (reason == ApplicationExitInfo.REASON_ANR) return "anr";
        return null;
    }
}
