package io.github.ccch1mneyyy.dsh_app.phone.skills

import io.github.ccch1mneyyy.dsh_app.phone.Json
import io.github.ccch1mneyyy.dsh_app.phone.PhoneToolCatalog

internal object PhoneSkillDrafter {
    const val TEMPLATE_ASSET = "phone/skill_draft.md"
    data class Target(val document: PhoneSkillDocument, val base: PhoneSkillBase)
    data class Proposal(val document: PhoneSkillDocument, val target: PhoneSkillBase?)

    /** The engine supplies the original goal and final answer as user input to the same auxiliary call. */
    fun prepare(template: String, english: Boolean, trace: PhoneTaskTrace.Snapshot, targets: List<Target>): Request? {
        if (trace.textDraftSkip != null) return null
        val apps = trace.steps.filter { it.receipt == PhoneTaskTrace.Receipt.RETURNED_OK }
            .mapNotNull { it.packageName }.distinct()
        val succeeded = trace.steps.filter { it.receipt == PhoneTaskTrace.Receipt.RETURNED_OK }
        val cleanSteps = succeeded.filter { step ->
            step.screenChanged != false ||
                step.action == PhoneTaskTrace.Action.OPEN_APP ||
                step.action == PhoneTaskTrace.Action.TYPE ||
                step.action == PhoneTaskTrace.Action.TYPE_SUBMIT
        }.ifEmpty { succeeded }
        if (cleanSteps.isEmpty()) return null
        val references = targets.mapIndexed { index, target -> "S${index + 1}" to target }.toMap()
        val procedures = references.map { (reference, target) ->
            val doc = target.document
            mapOf("reference" to reference, "apps" to doc.apps, "display" to shortHint(doc.display),
                "description" to shortHint(doc.description), "when_to_use" to shortHint(doc.whenToUse))
        }
        val data = mapOf(
            "language" to if (english) "en" else "zh",
            "run_result" to "completed",
            "summary_gap" to trace.gap?.name,
            "handoff_continued" to (trace.handoff?.continued == true),
            "handoff_after_observed_actions" to trace.handoff?.afterObservedActions,
            "confirmation_not_granted" to trace.confirmationUnresolved,
            "available_tools" to PhoneToolCatalog.names.map { "mcp__phone__" + it },
            "actions" to cleanSteps.map { step ->
                buildMap<String, Any?> {
                    put("action", step.action.name)
                    step.packageName?.let { put("app", it) }
                    if (step.role != PhoneTaskTrace.Role.UNKNOWN) put("role", step.role.name)
                    step.anchor?.let { put("public_control", it.name) }
                    if (step.action in setOf(PhoneTaskTrace.Action.TYPE, PhoneTaskTrace.Action.TYPE_SUBMIT))
                        put("input", if (english) "<input>" else "<输入内容>")
                    put("result", if (step.screenChanged == true) "screen_changed" else "ok")
                }
            },
            "existing_procedures" to procedures,
        )
        return Request(template + "\n\n" + Json.write(data), english, apps, references)
    }

    class Request internal constructor(val prompt: String, private val english: Boolean, private val apps: List<String>,
                                       private val references: Map<String, Target>) {
        fun parse(response: String): Proposal? {
            var raw = response.trim()
            if (raw.startsWith("```") && raw.endsWith("```")) {
                val firstNl = raw.indexOf('\n')
                if (firstNl > 0) raw = raw.substring(firstNl + 1, raw.length - 3).trim()
            }
            if (raw == "SKIP") return null
            val input = PhoneSkillDocument.Markdown(raw)
            val meta = input.metadata
            if (meta.keys.any { it !in modelFields } || meta["source"]?.let { it != "learned" } == true)
                invalidSkill("Unexpected model metadata.")
            val target = meta["updates"]?.let { references[it] ?: invalidSkill("Unknown update target.") }
            val parsed = input.document()
            if (parsed.english != english) invalidSkill("Unexpected section language.")
            if (target != null && parsed.name != "phone-update") invalidSkill("Expected an update name.")
            if (target == null && references.values.any { it.document.name == parsed.name }) invalidSkill("Name already exists.")
            val allowedApps = apps + target?.document?.apps.orEmpty()
            if (parsed.apps.any { it !in allowedApps }) invalidSkill("Unobserved app.")
            val document = PhoneSkillValidation.clean(parsed.copy(name = target?.base?.name ?: parsed.name))
            return Proposal(document, target?.base)
        }
    }

    private val modelFields = setOf("name", "display", "description", "when-to-use", "apps", "source", "updates")

    // The store supplies validated single-line metadata. Bound each hint without splitting a Unicode character.
    private fun shortHint(value: String): String =
        value.substring(0, value.offsetByCodePoints(0, minOf(96, value.codePointCount(0, value.length))))
}
