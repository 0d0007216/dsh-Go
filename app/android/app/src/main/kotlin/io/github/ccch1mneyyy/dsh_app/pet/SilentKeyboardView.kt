package io.github.ccch1mneyyy.dsh_app.pet

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Self-drawn 100% FLAG_NOT_FOCUSABLE mini keyboard + offline Pinyin candidate bar.
 * Never requests window focus and never invokes InputMethodManager, so the foreground app
 * never receives onWindowFocusChanged(false), onPause(), or IME insets.
 */
@SuppressLint("ViewConstructor", "ClickableViewAccessibility")
internal class SilentKeyboardView(
    context: Context,
    private val palette: OverlayPalette,
    private val listener: KeyListener,
) : LinearLayout(context) {

    interface KeyListener {
        fun onCommitText(text: String)
        fun onBackspace()
        fun onClearAll()
        fun onSend()
    }

    private var chineseMode = true
    private var symbolMode = false
    private var upperCase = false
    private val pinyinBuf = StringBuilder()

    private val quickRow = LinearLayout(context).apply {
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
    }
    private val pinyinLabel = TextView(context).apply {
        textSize = 12f
        setTextColor(palette.accent)
        typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
        setPadding(context.dp(6f), context.dp(3f), context.dp(8f), context.dp(3f))
        isFocusable = false
        isFocusableInTouchMode = false
    }
    private val candRow = LinearLayout(context).apply {
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
    }
    private val candBar = LinearLayout(context).apply {
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        visibility = GONE
    }
    private val keysContainer = LinearLayout(context).apply {
        orientation = VERTICAL
    }

    private val quickPhrases = listOf(
        "看屏幕", "帮我点", "继续", "下一步", "告诉我答案", "解释一下", "总结", "停"
    )

    init {
        orientation = VERTICAL
        isFocusable = false
        isFocusableInTouchMode = false
        setPadding(0, context.dp(6f), 0, 0)

        // Row 0: 1-tap quick command chips
        val quickScroll = HorizontalScrollView(context).apply {
            isHorizontalScrollBarEnabled = false
            isFocusable = false
            isFocusableInTouchMode = false
            addView(quickRow)
        }
        quickPhrases.forEach { phrase ->
            val chip = makeChip(phrase, accent = false) {
                flushRawPinyin()
                listener.onCommitText(phrase)
            }
            quickRow.addView(chip, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
                marginEnd = context.dp(5f)
            })
        }
        addView(quickScroll, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
            bottomMargin = context.dp(5f)
        })

        // Candidate bar (shown when Pinyin buffer is active)
        val candScroll = HorizontalScrollView(context).apply {
            isHorizontalScrollBarEnabled = false
            isFocusable = false
            isFocusableInTouchMode = false
            addView(candRow)
        }
        candBar.addView(pinyinLabel, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
        candBar.addView(candScroll, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
        addView(candBar, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply {
            bottomMargin = context.dp(5f)
        })

        addView(keysContainer, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        rebuildKeys()
    }

    fun flushRawPinyin() {
        if (pinyinBuf.isNotEmpty()) {
            val raw = pinyinBuf.toString()
            pinyinBuf.setLength(0)
            refreshCandidates()
            listener.onCommitText(raw)
        }
    }

    fun hasPendingPinyin(): Boolean = pinyinBuf.isNotEmpty()

    private fun makeChip(label: String, accent: Boolean, onTap: () -> Unit): TextView = TextView(context).apply {
        text = label
        textSize = 12f
        setTextColor(if (accent) palette.onTonal else palette.ink)
        gravity = Gravity.CENTER
        setPadding(context.dp(9f), context.dp(4f), context.dp(9f), context.dp(4f))
        background = GradientDrawable().apply {
            cornerRadius = context.dp(12f).toFloat()
            setColor(if (accent) palette.tonal else palette.field)
        }
        isClickable = true
        isFocusable = false
        isFocusableInTouchMode = false
        setOnClickListener { onTap() }
    }

    private fun rebuildKeys() {
        keysContainer.removeAllViews()
        val gap = context.dp(3.5f)
        val rowH = context.dp(37f)

        val r1 = if (symbolMode) listOf("1", "2", "3", "4", "5", "6", "7", "8", "9", "0")
        else listOf("q", "w", "e", "r", "t", "y", "u", "i", "o", "p").map { if (!chineseMode && upperCase) it.uppercase() else it }

        val r2 = if (symbolMode) listOf("@", "#", "_", "&", "-", "+", "(", ")", "/", ":")
        else listOf("a", "s", "d", "f", "g", "h", "j", "k", "l").map { if (!chineseMode && upperCase) it.uppercase() else it }

        val r3 = if (symbolMode) listOf("!", "\"", "'", ";", "?", ",", ".", "=", "%")
        else listOf("z", "x", "c", "v", "b", "n", "m").map { if (!chineseMode && upperCase) it.uppercase() else it }

        keysContainer.addView(makeKeyRow(r1, rowH, gap, sidePad = 0))
        keysContainer.addView(makeKeyRow(r2, rowH, gap, sidePad = if (symbolMode) 0 else context.dp(12f)))

        // Row 3: [中/EN or Shift] + r3 + [⌫]
        val row3 = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isFocusable = false
            isFocusableInTouchMode = false
        }
        val leftLabel = when {
            symbolMode -> "拼/EN"
            chineseMode -> "中"
            upperCase -> "⇧"
            else -> "EN"
        }
        val leftBtn = makeKeyButton(leftLabel, special = true) {
            if (symbolMode) {
                symbolMode = false
                rebuildKeys()
            } else if (chineseMode) {
                flushRawPinyin()
                chineseMode = false
                upperCase = false
                rebuildKeys()
            } else if (!upperCase) {
                upperCase = true
                rebuildKeys()
            } else {
                upperCase = false
                chineseMode = true
                rebuildKeys()
            }
        }
        row3.addView(leftBtn, LayoutParams(0, rowH, 1.4f).apply { marginEnd = gap })

        r3.forEach { k ->
            val btn = makeKeyButton(k, special = false) { onCharKey(k) }
            row3.addView(btn, LayoutParams(0, rowH, 1f).apply { marginEnd = gap })
        }

        val delBtn = makeKeyButton("⌫", special = true) { onBackspaceKey() }
        delBtn.setOnLongClickListener {
            pinyinBuf.setLength(0)
            refreshCandidates()
            listener.onClearAll()
            true
        }
        row3.addView(delBtn, LayoutParams(0, rowH, 1.4f))
        keysContainer.addView(row3, LayoutParams(LayoutParams.MATCH_PARENT, rowH).apply { topMargin = gap })

        // Row 4: [123] [，] [空格] [。] [？] [发送]
        val row4 = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isFocusable = false
            isFocusableInTouchMode = false
        }
        row4.addView(makeKeyButton(if (symbolMode) "ABC" else "123", special = true) {
            flushRawPinyin()
            symbolMode = !symbolMode
            rebuildKeys()
        }, LayoutParams(0, rowH, 1.35f).apply { marginEnd = gap })

        row4.addView(makeKeyButton(if (chineseMode && !symbolMode) "，" else ",", special = true) {
            commitTopOrPunct(if (chineseMode && !symbolMode) "，" else ",")
        }, LayoutParams(0, rowH, 0.9f).apply { marginEnd = gap })

        row4.addView(makeKeyButton(if (chineseMode && !symbolMode) "空格/选词" else "Space", special = false) {
            onSpaceKey()
        }, LayoutParams(0, rowH, 3.0f).apply { marginEnd = gap })

        row4.addView(makeKeyButton(if (chineseMode && !symbolMode) "。" else ".", special = true) {
            commitTopOrPunct(if (chineseMode && !symbolMode) "。" else ".")
        }, LayoutParams(0, rowH, 0.9f).apply { marginEnd = gap })

        row4.addView(makeKeyButton(if (chineseMode && !symbolMode) "？" else "?", special = true) {
            commitTopOrPunct(if (chineseMode && !symbolMode) "？" else "?")
        }, LayoutParams(0, rowH, 0.9f).apply { marginEnd = gap })

        val sendBtn = makeKeyButton("发送", special = true, primary = true) {
            if (pinyinBuf.isNotEmpty()) {
                val top = SilentPinyin.lookup(pinyinBuf.toString()).firstOrNull()
                if (top != null && top.consumed == pinyinBuf.length) {
                    pinyinBuf.setLength(0)
                    refreshCandidates()
                    listener.onCommitText(top.text)
                } else {
                    flushRawPinyin()
                }
            }
            listener.onSend()
        }
        row4.addView(sendBtn, LayoutParams(0, rowH, 1.65f))
        keysContainer.addView(row4, LayoutParams(LayoutParams.MATCH_PARENT, rowH).apply { topMargin = gap })
    }

    private fun makeKeyRow(keys: List<String>, rowH: Int, gap: Int, sidePad: Int): LinearLayout {
        val row = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(sidePad, 0, sidePad, 0)
            isFocusable = false
            isFocusableInTouchMode = false
        }
        keys.forEachIndexed { i, k ->
            val btn = makeKeyButton(k, special = false) { onCharKey(k) }
            row.addView(btn, LayoutParams(0, rowH, 1f).apply {
                if (i < keys.lastIndex) marginEnd = gap
            })
        }
        row.layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, rowH).apply { topMargin = gap }
        return row
    }

    private fun makeKeyButton(
        label: String,
        special: Boolean,
        primary: Boolean = false,
        onTap: () -> Unit,
    ): TextView = TextView(context).apply {
        text = label
        textSize = if (label.length > 2) 11.5f else 14.5f
        typeface = Typeface.create(Typeface.DEFAULT, if (primary || special) Typeface.BOLD else Typeface.NORMAL)
        gravity = Gravity.CENTER
        setTextColor(
            when {
                primary -> Color.WHITE
                special -> palette.onTonal
                else -> palette.ink
            }
        )
        val bgNormal = when {
            primary -> palette.accent
            special -> palette.tonal
            else -> palette.field
        }
        val bgPressed = palette.accent
        background = GradientDrawable().apply {
            cornerRadius = context.dp(8f).toFloat()
            setColor(bgNormal)
        }
        isClickable = true
        isFocusable = false
        isFocusableInTouchMode = false
        setOnTouchListener { v, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> (v.background as? GradientDrawable)?.setColor(bgPressed)
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> (v.background as? GradientDrawable)?.setColor(bgNormal)
            }
            false
        }
        setOnClickListener { onTap() }
    }

    private fun onCharKey(k: String) {
        if (chineseMode && !symbolMode && k.length == 1 && k[0] in 'a'..'z') {
            if (pinyinBuf.length < 24) {
                pinyinBuf.append(k)
                refreshCandidates()
            }
        } else {
            flushRawPinyin()
            listener.onCommitText(k)
        }
    }

    private fun onBackspaceKey() {
        if (pinyinBuf.isNotEmpty()) {
            pinyinBuf.deleteCharAt(pinyinBuf.length - 1)
            refreshCandidates()
        } else {
            listener.onBackspace()
        }
    }

    private fun onSpaceKey() {
        if (pinyinBuf.isNotEmpty()) {
            val cands = SilentPinyin.lookup(pinyinBuf.toString())
            val first = cands.firstOrNull()
            if (first != null) {
                commitCandidate(first)
            } else {
                flushRawPinyin()
            }
        } else {
            listener.onCommitText(" ")
        }
    }

    private fun commitTopOrPunct(punct: String) {
        if (pinyinBuf.isNotEmpty()) {
            val first = SilentPinyin.lookup(pinyinBuf.toString()).firstOrNull()
            if (first != null && first.consumed == pinyinBuf.length) {
                commitCandidate(first)
            } else {
                flushRawPinyin()
            }
        }
        listener.onCommitText(punct)
    }

    private fun commitCandidate(c: SilentPinyin.Candidate) {
        listener.onCommitText(c.text)
        if (c.consumed >= pinyinBuf.length) {
            pinyinBuf.setLength(0)
        } else {
            pinyinBuf.delete(0, c.consumed)
        }
        refreshCandidates()
    }

    private fun refreshCandidates() {
        candRow.removeAllViews()
        if (pinyinBuf.isEmpty()) {
            candBar.visibility = GONE
            return
        }
        candBar.visibility = VISIBLE
        val raw = pinyinBuf.toString()
        pinyinLabel.text = raw
        val cands = SilentPinyin.lookup(raw)
        cands.forEachIndexed { idx, c ->
            val chip = makeChip(c.text, accent = idx == 0) { commitCandidate(c) }
            candRow.addView(chip, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
                marginEnd = context.dp(5f)
            })
        }
        val rawChip = makeChip(raw, accent = false) { flushRawPinyin() }
        candRow.addView(rawChip, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
            marginEnd = context.dp(5f)
        })
    }
}
