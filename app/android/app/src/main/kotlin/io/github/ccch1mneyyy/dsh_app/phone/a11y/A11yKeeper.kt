package io.github.ccch1mneyyy.dsh_app.phone.a11y

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import io.github.ccch1mneyyy.dsh_app.phone.PhoneControl

/**
 * 自动恢复无障碍 (v11: full vivo/OriginOS REBIND recovery). With phone control switched on in DSH Go
 * and WRITE_SECURE_SETTINGS granted, adds [PhoneA11yService] when missing and toggles it off/on
 * (350ms gap) when listed but unbound so Android binds it afresh. Backs off so it never loops.
 */
object A11yKeeper {
    private const val TAG = "DshA11yKeeper"
    private const val REBIND_GAP_MS = 350L

    private var plan: KeeperPlan? = null

    fun granted(context: Context): Boolean =
        context.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED

    /** True while bringing the service up is the keeper's job (on, granted, not connected). */
    @Synchronized
    fun check(context: Context): Boolean {
        val app = context.applicationContext
        val plan = plan ?: KeeperPlan(app.packageName, PhoneA11yService::class.java.name).also { plan = it }
        val on = PhoneControl.keeperEnabled(app)
        val connected = PhoneA11yService.isConnected()
        val granted = on && !connected && granted(app)
        val list = if (granted) read(app) else null
        val step = plan.next(on, granted, list, connected, SystemClock.elapsedRealtime())
        try {
            when (step) {
                KeeperPlan.Step.ADD -> {
                    if (!writeIfAllowed(app, plan, enable = true)) return false
                }
                KeeperPlan.Step.REBIND -> {
                    if (!writeIfAllowed(app, plan, enable = false)) return false
                    // Do not hold the master-switch lock while the system observes the removal.
                    SystemClock.sleep(REBIND_GAP_MS)
                    if (!writeIfAllowed(app, plan, enable = true)) return false
                }
                KeeperPlan.Step.NONE -> return granted
            }
            Log.i(TAG, "accessibility service ${if (step == KeeperPlan.Step.ADD) "re-added" else "rebound"}")
        } catch (e: Exception) {
            Log.w(TAG, "restore failed", e)
        }
        return granted
    }

    /** Recheck permission and merge the current list in the same short section as a master change. */
    private fun writeIfAllowed(app: Context, plan: KeeperPlan, enable: Boolean): Boolean =
        synchronized(PhoneControl.keeperSwitchLock) {
            if (!PhoneControl.keeperEnabled(app) || !granted(app)) return@synchronized false
            if (enable && PhoneA11yService.isConnected()) return@synchronized true
            val current = read(app)
            write(app, if (enable) plan.withMe(current) else plan.withoutMe(current), enable)
            true
        }

    private fun read(app: Context): String? =
        Settings.Secure.getString(app.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES)

    private fun write(app: Context, list: String, enable: Boolean) {
        check(Settings.Secure.putString(app.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, list))
        if (enable) check(Settings.Secure.putInt(app.contentResolver, Settings.Secure.ACCESSIBILITY_ENABLED, 1))
    }

    /** MY_PACKAGE_REPLACED: the updated app starts here, and may start without its service. */
    class Receiver : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
            val pending = goAsync()
            Thread({
                try {
                    check(context)
                } finally {
                    pending.finish()
                }
            }, "dsh-a11y-keeper").start()
        }
    }
}

/**
 * The keeper's decisions, apart from Android so they are unit-tested. ENABLED_ACCESSIBILITY_SERVICES
 * is `pkg/cls` or `pkg/.Short` entries joined by ':'; edits touch only ours and keep every other
 * entry as it was.
 */
class KeeperPlan(private val pkg: String, private val cls: String) {
    enum class Step { NONE, ADD, REBIND }

    private val me = "$pkg/$cls"
    private var unboundSince = NEVER
    private var heldSince = NEVER
    private var writes = 0
    private var nextAt = 0L

    fun next(on: Boolean, granted: Boolean, list: String?, connected: Boolean, now: Long): Step {
        if (!on) {
            unboundSince = NEVER
            heldSince = NEVER
            writes = 0
            nextAt = 0L
            return Step.NONE
        }
        if (connected) {
            unboundSince = NEVER
            if (heldSince == NEVER) heldSince = now
            if (now - heldSince >= STABLE_MS) {
                writes = 0
                nextAt = 0L
            }
            return Step.NONE
        }
        heldSince = NEVER
        if (!granted) {
            unboundSince = NEVER
            return Step.NONE
        }
        val step = if (!listed(list)) {
            Step.ADD
        } else {
            if (unboundSince == NEVER) unboundSince = now
            if (now - unboundSince < UNBOUND_MS) return Step.NONE
            Step.REBIND
        }
        if (now < nextAt) return Step.NONE
        writes = (writes + 1).coerceAtMost(8)
        nextAt = now + backoff(writes)
        unboundSince = NEVER
        return step
    }

    fun listed(list: String?): Boolean = list.orEmpty().split(':').any(::ours)

    fun withMe(list: String?): String = when {
        listed(list) -> list.orEmpty()
        list.isNullOrEmpty() -> me
        else -> "$list:$me"
    }

    fun withoutMe(list: String?): String = list.orEmpty().split(':').filterNot(::ours).joinToString(":")

    private fun ours(entry: String): Boolean {
        val e = entry.trim()
        val slash = e.indexOf('/')
        if (slash <= 0 || e.substring(0, slash) != pkg) return false
        val c = e.substring(slash + 1)
        return c == cls || (c.startsWith('.') && pkg + c == cls)
    }

    companion object {
        private const val NEVER = Long.MIN_VALUE

        /** Allow a recent binding a short grace period before forcing a REBIND. */
        const val UNBOUND_MS = 1_200L

        /** Bound this long: the next loss starts the backoff over. */
        const val STABLE_MS = 3_000L

        private const val FIRST_WAIT_MS = 250L
        private const val MAX_WAIT_MS = 15_000L

        fun backoff(n: Int): Long = minOf(FIRST_WAIT_MS shl (n - 1).coerceIn(0, 6), MAX_WAIT_MS)
    }
}
