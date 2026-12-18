package io.github.ccch1mneyyy.dsh_app.phone.background

/** Task content should survive unexpected display removal. Maintenance activities are disposable. */
internal enum class BackgroundDisplayPurpose {
    TASK, INPUT_PROBE, TARGET_SELF_CHECK;

    fun flags(resolve: (String) -> Int): Int {
        val common = listOf("PUBLIC", "OWN_CONTENT_ONLY", "SUPPORTS_TOUCH", "TRUSTED", "OWN_FOCUS",
            "STEAL_TOP_FOCUS_DISABLED", "DESTROY_CONTENT_ON_REMOVAL").fold(0) { bits, name -> bits or resolve(name) }
        if (this == TASK || this == TARGET_SELF_CHECK) return common
        return common or resolve("PRESENTATION")
    }
}
