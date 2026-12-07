package com.hoppe.bridge

import android.content.Context
import android.util.Log
import java.io.File
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

// The core's console and the host's own lines, in one file in app storage:
// `adb exec-out run-as com.hoppe.bridge cat files/bridge.log`. Rotates at
// 4 MB into bridge.log.1, so it never grows without bound.
object HostLog {
    private const val TAG = "bridge"
    private const val MAX_BYTES = 4L * 1024 * 1024
    private val stamp = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSZ", Locale.US)

    fun file(ctx: Context) = File(ctx.filesDir, "bridge.log")

    @Synchronized
    fun append(ctx: Context, line: String) {
        val stamped = "${stamp.format(Date())} $line"
        Log.i(TAG, stamped)
        try {
            val f = file(ctx)
            if (f.length() > MAX_BYTES) f.renameTo(File(ctx.filesDir, "bridge.log.1"))
            f.appendText(stamped + "\n")
        } catch (e: IOException) {
            Log.w(TAG, "log write failed", e)
        }
    }
}

object Prefs {
    private fun prefs(ctx: Context) = ctx.getSharedPreferences("host", Context.MODE_PRIVATE)
    /** Set when the user starts the engine, cleared when they stop it: the boot receiver's switch. */
    fun autostart(ctx: Context) = prefs(ctx).getBoolean("autostart", false)
    fun setAutostart(ctx: Context, on: Boolean) = prefs(ctx).edit().putBoolean("autostart", on).apply()
}
