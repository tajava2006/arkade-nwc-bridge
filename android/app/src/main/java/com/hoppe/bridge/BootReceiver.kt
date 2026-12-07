package com.hoppe.bridge

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

// Back after a reboot (first unlock: app data is credential-encrypted) and
// after an app update, without the UI ever opening.
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val on = Prefs.autostart(context)
        HostLog.append(context, "boot receiver ${intent.action} autostart=$on")
        if (on) context.startForegroundService(Intent(context, HostService::class.java))
    }
}
