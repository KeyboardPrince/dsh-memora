/**
 * Browser half of dsh-memora.
 *
 * Registers the left-sidebar [记忆与人格] workbench and the native right-sidebar
 * [记忆] session inspector. Everything it knows about disk and the store arrives
 * over the Host half's '/api/dsh-mind/memory' route; this half imports nothing
 * from the harness except React.
 */
window.__ModuleLoader__.load({
  id: 'dsh-memora',
  factory(require) {
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef
    var useMemo = typeof React.useMemo === 'function' ? React.useMemo : function (fn) { return fn() }
    var useCallback = typeof React.useCallback === 'function' ? React.useCallback : function (fn) { return fn }
    var memo = typeof React.memo === 'function' ? React.memo : function (Comp) { return Comp }

    var API = '/api/dsh-mind/memory'
    var NS = 'dshMind'
    var STYLE_ID = 'dsh-mind-panel-styles'
    var MIND_PANEL_KEY = 'dsh-mind'
    var MIND_RIGHT_TAB_ID = 'dsh-mind'
    var MIND_RIGHT_TAB_KIND = 'mind-inspector'
    var RAW_PAGE_SIZE = 50

    var sharedMindCwd = ''
    var sharedLayout = null
    var pendingWorkbenchTarget = null
    var sharedMindListeners = []
    var workbenchTargetListeners = []

    function notifyMindSync(museOrPatch, enabledVal) {
      var patch = museOrPatch && typeof museOrPatch === 'object' && ('muse' in museOrPatch || 'enabled' in museOrPatch || 'engine' in museOrPatch)
        ? museOrPatch
        : { muse: museOrPatch || null, enabled: typeof enabledVal === 'boolean' ? enabledVal : undefined }
      for (var i = 0; i < sharedMindListeners.length; i += 1) {
        try { sharedMindListeners[i](patch.muse || null, patch.enabled, patch) } catch {}
      }
    }

    function openWorkbenchTarget(req) {
      var next = {
        route: typeof req.route === 'string' ? req.route : 'memory',
        docKey: typeof req.docKey === 'string' && req.docKey !== '' ? req.docKey : null,
        mode: req.mode === 'edit' ? 'edit' : req.mode === 'split' ? 'split' : 'preview',
        openConsolidate: req.openConsolidate === true,
        scopeKey: typeof req.scopeKey === 'string' ? req.scopeKey : '',
        rawId: typeof req.rawId === 'string' && req.rawId !== '' ? req.rawId : null,
        factQuery: typeof req.factQuery === 'string' ? req.factQuery : null,
      }
      pendingWorkbenchTarget = next
      for (var i = 0; i < workbenchTargetListeners.length; i += 1) {
        try { workbenchTargetListeners[i](next) } catch {}
      }
      try {
        if (sharedLayout && typeof sharedLayout.selectPanel === 'function') {
          sharedLayout.selectPanel(MIND_PANEL_KEY)
          return true
        }
      } catch {}
      return false
    }

    function openWorkbenchDoc(docKey, mode) {
      return openWorkbenchTarget({ route: 'memory', docKey: docKey, mode: mode })
    }

    function formatDreamUsage(usage, t) {
      if (!usage || typeof usage !== 'object') return ''
      var parts = []
      if (typeof usage.inputTokens === 'number' && isFinite(usage.inputTokens)) {
        parts.push(t('mind_dream_usage_in', { 0: usage.inputTokens.toLocaleString() }))
      }
      if (typeof usage.outputTokens === 'number' && isFinite(usage.outputTokens)) {
        parts.push(t('mind_dream_usage_out', { 0: usage.outputTokens.toLocaleString() }))
      }
      if (typeof usage.cacheReadTokens === 'number' && isFinite(usage.cacheReadTokens) && usage.cacheReadTokens > 0) {
        parts.push(t('mind_dream_usage_cache', { 0: usage.cacheReadTokens.toLocaleString() }))
      }
      if (parts.length === 0 && typeof usage.totalTokens === 'number' && isFinite(usage.totalTokens)) {
        parts.push(t('mind_dream_usage_total', { 0: usage.totalTokens.toLocaleString() }))
      }
      return parts.join(' · ')
    }

    /** Client-side mirror of backend `topicSlug()` for live path previews. */
    function slugifyTopic(raw) {
      var cleaned = String(raw || '')
        .trim()
        .replace(/\.md$/i, '')
        .replace(/[\\/:*?"<>|\s]+/g, '-')
        .replace(/[^\p{L}\p{N}_-]+/gu, '')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 48)
      return cleaned
    }

    function parseTopicKey(docKey) {
      if (typeof docKey !== 'string') return null
      if (docKey.indexOf('topic:global:') === 0) {
        return { scope: 'global', scopeKey: '', topic: docKey.slice('topic:global:'.length) }
      }
      if (docKey.indexOf('topic:ws:') === 0) {
        var rest = docKey.slice('topic:ws:'.length)
        var sep = rest.indexOf(':')
        if (sep <= 0) return null
        return { scope: 'workspace', scopeKey: rest.slice(0, sep), topic: rest.slice(sep + 1) }
      }
      return null
    }

    function headingAnchorId(text, index) {
      var base = String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
      return 'mind-sec-' + (base || String(index)) + '-' + index
    }

    function extractHeadings(md) {
      var lines = String(md || '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)
      var out = []
      var inCode = false
      for (var i = 0; i < lines.length; i += 1) {
        var line = lines[i].trim()
        if (/^```/.test(line)) { inCode = !inCode; continue }
        if (inCode) continue
        var m = /^(#{2})\s+(.+)$/.exec(line)
        if (m) {
          var title = m[2].trim()
          out.push({ id: headingAnchorId(title, out.length), title: title })
        }
      }
      return out
    }

    function safeDecodeUri(str) {
      try { return decodeURIComponent(str) } catch { return str }
    }

    function topicDiagnosticText(item, t) {
      var detail = item && item.detail && typeof item.detail === 'object' ? item.detail : null
      if (!item || !detail) return item && item.message ? item.message : ''
      var scopeLabel = item.scope === 'project'
        ? (item.label || item.scopeKey || '')
        : t('mind_set_health_topics_global')
      if (item.kind === 'broken_topic_link') {
        return t('mind_set_health_topic_broken', {
          0: scopeLabel,
          1: detail.sourceFile || 'MEMORY.md',
          2: detail.line || 0,
          3: detail.href || detail.targetSlug || '',
        })
      }
      if (item.kind === 'orphan_topic') {
        return t('mind_set_health_topic_orphan', {
          0: scopeLabel,
          1: detail.topic || '',
          2: detail.ageDays || 0,
        })
      }
      if (item.kind === 'similar_topic') {
        var topics = Array.isArray(detail.topics) ? detail.topics : []
        return t('mind_set_health_topic_similar', {
          0: scopeLabel,
          1: topics[0] || '',
          2: topics[1] || '',
          3: Math.round((Number(detail.similarity) || 0) * 100),
        })
      }
      if (item.kind === 'topic_bloat') {
        var duplicateBlocks = Number(detail.duplicateBlocks) || 0
        var chars = Number(detail.chars) || 0
        var maxChars = Number(detail.maxChars) || 0
        if (maxChars > 0 && chars > maxChars && duplicateBlocks > 0) {
          return t('mind_set_health_topic_bloat_both', {
            0: scopeLabel,
            1: detail.topic || '',
            2: maxChars,
            3: chars,
            4: duplicateBlocks,
          })
        }
        if (maxChars > 0 && chars > maxChars) {
          return t('mind_set_health_topic_bloat_size', {
            0: scopeLabel,
            1: detail.topic || '',
            2: maxChars,
            3: chars,
          })
        }
        return t('mind_set_health_topic_bloat_duplicates', {
          0: scopeLabel,
          1: detail.topic || '',
          2: duplicateBlocks,
        })
      }
      return item.message || ''
    }

    function renderMuseInlineMd(text, onOpenTopicLink, keyPrefix) {
      var value = String(text == null ? '' : text)
      var parts = []
      var re = /(\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|__[^_\n]+__|\*[^*]+\*|``(?:[^`\n]|`(?!`))+``|`[^`\n]+`)/g
      var last = 0
      var match
      var idx = 0
      var pfx = keyPrefix ? keyPrefix + '-' : ''
      while ((match = re.exec(value)) !== null) {
        if (match.index > last) parts.push(value.slice(last, match.index))
        var tok = match[0]
        if (tok.charAt(0) === '[') {
          var lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok)
          if (lm) {
            var label = lm[1]
            var href = lm[2].trim()
            var topicMatch = /^(?:\.\/)?topics\/([^/\\#?]+?)(?:\.md)?(?:#[^\s]*)?$/i.exec(href)
            var topicSlug = topicMatch ? safeDecodeUri(topicMatch[1]) : ''
            var hashAt = href.indexOf('#')
            var topicHasMd = /\.md$/i.test(hashAt === -1 ? href : href.slice(0, hashAt))
            if (topicMatch && (topicHasMd || topicSlug.indexOf('.') === -1) && typeof onOpenTopicLink === 'function') {
              ;(function (slug, lbl, keyIdx) {
                parts.push(h('button', {
                  key: pfx + 'lnk-' + keyIdx,
                  type: 'button',
                  className: 'soul-md-topic-link',
                  onClick: function (e) {
                    if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                    onOpenTopicLink(slug)
                  },
                }, lbl))
              })(topicSlug, label, idx++)
            } else {
              parts.push(h('span', { key: pfx + 'txt-' + (idx++), className: 'soul-md-link-text', title: href || undefined }, label))
            }
          } else {
            parts.push(tok)
          }
        } else if (tok.indexOf('**') === 0 || tok.indexOf('__') === 0) {
          var boldInner = tok.slice(2, -2)
          var boldContent = boldInner.indexOf('`') !== -1 || boldInner.indexOf('[') !== -1
            ? renderMuseInlineMd(boldInner, onOpenTopicLink, pfx + 'bi-' + idx)
            : boldInner
          parts.push(h('strong', { key: pfx + 'b-' + (idx++) }, boldContent))
        } else if (tok.charAt(0) === '*') {
          parts.push(h('em', { key: pfx + 'i-' + (idx++) }, tok.slice(1, -1)))
        } else if (tok.charAt(0) === '`') {
          var isDouble = tok.length >= 4 && tok.charAt(1) === '`'
          var codeText = isDouble ? tok.slice(2, -2) : tok.slice(1, -1)
          // CommonMark: a double-backtick span strips one symmetric padding space on each side.
          if (isDouble && codeText.length >= 2 && codeText.charAt(0) === ' ' && codeText.charAt(codeText.length - 1) === ' ' && codeText.trim() !== '') {
            codeText = codeText.slice(1, -1)
          }
          var codeKey = pfx + 'c-' + (idx++)
          if (codeText.trim() !== '') {
            parts.push(h('code', { key: codeKey, className: 'soul-muse-code' }, codeText))
          } else if (codeText !== '') {
            // A whitespace-only span is plain spacing, never an empty code pill.
            parts.push(codeText)
          }
        }
        last = re.lastIndex
      }
      if (last < value.length) parts.push(value.slice(last))
      return parts
    }

    /**
     * Split a quote into non-empty lines and render each line: headings lose their
     * leading hashes and become bold, fenced code blocks lose their ``` markers and
     * stay literal monospace lines, everything else goes through inline Markdown.
     */
    function renderQuoteParagraphs(text, keyPrefix) {
      var lines = String(text == null ? '' : text).split(/\r?\n/)
      var start = 0
      var end = lines.length
      while (start < end && lines[start].trim() === '') start += 1
      while (end > start && lines[end - 1].trim() === '') end -= 1
      var prefix = keyPrefix || 'quote'
      var out = []
      var inFence = false
      for (var i = start; i < end; i += 1) {
        var rawLine = lines[i]
        var trimmed = rawLine.trim()
        var fence = /^\s*```(.*)$/.exec(rawLine)
        if (fence) {
          var info = fence[1].trim()
          if (!inFence) {
            inFence = true
            if (info !== '') {
              out.push(h('div', { key: prefix + '-lang-' + i, className: 'soul-quote-code-lang' }, info))
            }
          } else {
            inFence = false
          }
          continue
        }
        if (inFence) {
          out.push(h('div', { key: prefix + '-line-' + i, className: 'soul-quote-line soul-quote-code-line' }, rawLine))
          continue
        }
        if (trimmed === '') continue
        var heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(rawLine)
        if (heading) {
          out.push(h('div', { key: prefix + '-line-' + i, className: 'soul-quote-line soul-quote-heading' }, h('strong', null, renderMuseInlineMd(heading[1], null, prefix + '-p' + i))))
          continue
        }
        out.push(h('div', { key: prefix + '-line-' + i, className: 'soul-quote-line' }, renderMuseInlineMd(rawLine, null, prefix + '-p' + i)))
      }
      return out
    }

    /** Shared quote preview card for Timeline source quotes (expandable) and Digest turn previews. */
    function QuotePreviewCard(props) {
      var p = props || {}
      var t = typeof p.t === 'function' ? p.t : localT
      var full = String(p.text == null ? '' : p.text)
      var preview = typeof p.previewText === 'string' && p.previewText !== '' ? p.previewText : full
      var expandable = p.expandable === true
      var isUser = p.role !== 'assistant'
      var roleLabel = t(isUser ? 'mind_role_user' : 'mind_role_assistant')
      var state = useState(false)
      var expanded = state[0]
      var setExpanded = state[1]
      if (!expandable) {
        return h('button', {
          type: 'button',
          className: 'soul-digest-turn' + (isUser ? ' user' : ''),
          onClick: function () { if (typeof p.onOpen === 'function') p.onOpen() },
        },
          h('span', { className: 'soul-digest-turn-role' }, roleLabel),
          h('div', { className: 'soul-digest-turn-text' }, renderQuoteParagraphs(preview, p.keyPrefix || 'turn')))
      }
      var canExpand = full.length > 220 || full.split(/\r?\n/).length > 3
      var shown = expanded ? full : preview
      var bodyClass = 'soul-digest-turn-text ' + (expanded ? 'soul-quote-open' : 'soul-quote-clamped')
      return h('div', { className: 'soul-digest-turn soul-quote-card' + (isUser ? ' user' : '') },
        h('div', { className: 'soul-quote-card-head' },
          h('span', { className: 'soul-quote-card-meta' },
            h('span', { className: 'soul-digest-turn-role' }, roleLabel),
            p.timestamp ? h('span', { className: 'soul-quote-card-time' }, String(p.timestamp)) : null),
          p.jumpLabel
            ? h('button', { type: 'button', className: 'soul-insp-link', onClick: function () { if (typeof p.onJump === 'function') p.onJump() } }, String(p.jumpLabel))
            : null),
        h('div', { className: bodyClass }, renderQuoteParagraphs(shown, p.keyPrefix || 'quote')),
        canExpand
          ? h('button', {
              type: 'button',
              className: 'soul-quote-toggle',
              'aria-expanded': expanded ? 'true' : 'false',
              onClick: function (e) {
                if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                setExpanded(!expanded)
              },
            }, t(expanded ? 'mind_tl_src_collapse' : 'mind_tl_src_expand'))
          : null)
    }

    function renderMuseMarkdownPreview(md, options) {
      var opts = options || {}
      var t = typeof opts.t === 'function' ? opts.t : localT
      var onOpenTopicLink = typeof opts.onOpenTopicLink === 'function' ? opts.onOpenTopicLink : null
      var rawLines = String(md || '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)
      var nodes = []
      var listItems = []
      var listTag = 'ul'
      var quoteLines = []
      var tableRows = []
      var codeLines = null
      var codeLang = ''
      var k = 0
      var h2Idx = 0

      function flushList() {
        if (listItems.length > 0) {
          nodes.push(h(listTag, { key: 'lst-' + (k++), className: 'soul-muse-md-ul' + (listTag === 'ol' ? ' ordered' : '') }, listItems.slice()))
          listItems = []
        }
      }
      function flushQuote() {
        if (quoteLines.length > 0) {
          nodes.push(h('blockquote', { key: 'bq-' + (k++), className: 'soul-muse-md-quote' },
            quoteLines.map(function (ql, qi) { return h('p', { key: 'qp-' + qi }, renderMuseInlineMd(ql, onOpenTopicLink)) })))
          quoteLines = []
        }
      }
      function flushTable() {
        if (tableRows.length === 0) return
        var parsed = tableRows.map(function (r) {
          return r.replace(/^\||\|$/g, '').split('|').map(function (cell) { return cell.trim() })
        })
        var hasSep = parsed.length >= 2 && parsed[1].every(function (c) { return /^:?-{2,}:?$/.test(c) })
        var head = hasSep ? parsed[0] : null
        var body = hasSep ? parsed.slice(2) : parsed
        nodes.push(h('div', { key: 'tbl-' + (k++), className: 'soul-md-table-wrap' },
          h('table', { className: 'soul-md-table' },
            head ? h('thead', null, h('tr', null, head.map(function (c, ci) { return h('th', { key: 'th-' + ci }, renderMuseInlineMd(c, onOpenTopicLink)) }))) : null,
            h('tbody', null, body.map(function (r, ri) {
              return h('tr', { key: 'tr-' + ri }, r.map(function (c, ci) { return h('td', { key: 'td-' + ci }, renderMuseInlineMd(c, onOpenTopicLink)) }))
            }))
          )
        ))
        tableRows = []
      }
      function flushAll() { flushList(); flushQuote(); flushTable() }

      for (var i = 0; i < rawLines.length; i += 1) {
        var rawLine = rawLines[i]
        var line = rawLine.trim()

        if (codeLines !== null) {
          if (/^```/.test(line)) {
            nodes.push(h('pre', { key: 'pre-' + (k++), className: 'soul-md-codeblock', 'data-lang': codeLang || undefined },
              h('code', null, codeLines.join('\n'))))
            codeLines = null
            codeLang = ''
          } else {
            codeLines.push(rawLine)
          }
          continue
        }
        var fence = /^```(\S*)/.exec(line)
        if (fence) {
          flushAll()
          codeLines = []
          codeLang = fence[1] || ''
          continue
        }
        if (line === '') { flushAll(); continue }

        if (/^\|.+\|$/.test(line)) {
          flushList(); flushQuote()
          tableRows.push(line)
          continue
        }
        flushTable()

        if (/^>\s?/.test(line)) {
          flushList()
          quoteLines.push(line.replace(/^>\s?/, ''))
          continue
        }
        flushQuote()

        var hm = /^(#{1,3})\s+(.*)$/.exec(line)
        if (hm) {
          flushList()
          var level = hm[1].length
          var tag = level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3'
          var hProps = { key: 'h-' + (k++), className: 'soul-muse-md-' + tag }
          if (level === 2) hProps.id = headingAnchorId(hm[2].trim(), h2Idx++)
          nodes.push(h(tag, hProps, renderMuseInlineMd(hm[2], onOpenTopicLink)))
          continue
        }

        if (/^[-*•]\s+/.test(line)) {
          if (listItems.length > 0 && listTag !== 'ul') flushList()
          listTag = 'ul'
          var itemBody = line.replace(/^[-*•]\s+/, '')
          var isPinned = /\[pin\]|📌/i.test(itemBody)
          var taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(itemBody)
          var liProps = { key: 'li-' + (k++), className: isPinned ? 'soul-md-pinned' : undefined, title: isPinned ? t('mind_pinned_hint') : undefined }
          if (taskMatch) {
            var checked = taskMatch[1].toLowerCase() === 'x'
            liProps.className = 'soul-md-task' + (isPinned ? ' soul-md-pinned' : '')
            listItems.push(h('li', liProps,
              h('span', { className: 'soul-md-check' + (checked ? ' done' : ''), 'aria-hidden': 'true' }, checked ? '✓' : ''),
              renderMuseInlineMd(taskMatch[2], onOpenTopicLink)))
          } else {
            listItems.push(h('li', liProps, renderMuseInlineMd(itemBody, onOpenTopicLink)))
          }
          continue
        }

        if (/^\d+\.\s+/.test(line)) {
          if (listItems.length > 0 && listTag !== 'ol') flushList()
          listTag = 'ol'
          var oBody = line.replace(/^\d+\.\s+/, '')
          var oPinned = /\[pin\]|📌/i.test(oBody)
          listItems.push(h('li', { key: 'li-' + (k++), className: oPinned ? 'soul-md-pinned' : undefined, title: oPinned ? t('mind_pinned_hint') : undefined },
            renderMuseInlineMd(oBody, onOpenTopicLink)))
          continue
        }

        flushList()
        var pPinned = /\[pin\]|📌/i.test(line)
        nodes.push(h('p', { key: 'p-' + (k++), className: 'soul-muse-md-p' + (pPinned ? ' soul-md-pinned' : ''), title: pPinned ? t('mind_pinned_hint') : undefined },
          renderMuseInlineMd(line, onOpenTopicLink)))
      }
      if (codeLines !== null) {
        nodes.push(h('pre', { key: 'pre-' + (k++), className: 'soul-md-codeblock' }, h('code', null, codeLines.join('\n'))))
      }
      flushAll()
      if (nodes.length === 0) {
        return h('div', { className: 'soul-muse-md-empty' }, t('mind_md_empty'))
      }
      return nodes
    }

    /**
     * DSH Host UI Spec (dsh-plugin-ui-spec.md) literal colour registry (R2).
     * Every literal in CSS is registered here as a fallback for a verified
     * --dsw-alias-* host token (or a transparent state wash paired with alias text).
     * Verified automatically by `node scripts/check-ui-spec.mjs`.
     *
     * /* R2-REGISTRY-START *\/
     *   #f5f5f7            --dsw-alias-bg-base
     *   #ffffff            --dsw-alias-bg-layer-1 / switch-thumb / label-primary-foreground / toast-label
     *   #fafafb            --dsw-alias-bg-layer-2
     *   #f2f3f5            --dsw-alias-bg-layer-3
     *   #202127            --dsw-alias-label-primary / toast-bg
     *   #565964            --dsw-alias-label-secondary
     *   #727580            --dsw-alias-label-tertiary
     *   #4176e6            --dsw-alias-state-business-primary (accent)
     *   #0f1115            --dsw-alias-brand-primary / button-primary-fill
     *   #43454a            --dsw-alias-button-primary-hover
     *   #13795b            --dsw-alias-state-success-primary
     *   #946516            --dsw-alias-state-warn-primary
     *   #c83f49            --dsw-alias-state-error-primary
     *   #0000003d          --dsw-alias-bg-mask-1 (dialog scrim)
     *   #0000000a          --dsw-alias-bg-skeleton & elevation-prominent / elevation-soft
     *   #00000029          --dsw-elevation-prominent hairline stroke
     *   #0000000d          --dsw-elevation-prominent ambient
     *   #0003              --dsw-shadow-lv3
     *   #00000005          --dsw-shadow-lv3
     *   #00000014          --dsw-shadow-lv3
     *   rgba(0,0,0,.1)     --dsw-alias-border-l2
     *   rgba(0,0,0,.12)    --dsw-alias-border-l3
     *   rgba(0,0,0,.2)     switch thumb shadow
     *   rgba(38,49,72,.06) --dsw-alias-interactive-bg-hover
     *   rgba(65,118,230,.12) accent soft wash (selection, fresh tag, pinned stripe)
     *   rgba(19,121,91,.13)  ok soft wash (healthy status, diff additions, pass badges)
     *   rgba(224,169,74,.14) warn wash (search mark, over-budget tint)
     *   rgba(200,63,73,.12)  danger wash (errbox, diff deletions & danger hover)
     *   rgba(200,63,73,.36)  danger hairline
     * /* R2-REGISTRY-END *\/
     */
    /* R2-REGISTRY-START */
    // #f5f5f7 #ffffff #fafafb #f2f3f5 #fcfdfeb3 #202127 #565964 #727580 #4176e6 #0f1115 #43454a #13795b #946516 #c83f49
    // #0000003d #0000000a #00000029 #0000000d #0003 #00000005 #00000014
    // rgba(0,0,0,.1) rgba(0,0,0,.12) rgba(0,0,0,.2) rgba(38,49,72,.06) rgba(65,118,230,.12) rgba(19,121,91,.13) rgba(224,169,74,.14) rgba(200,63,73,.12) rgba(200,63,73,.36)
    /* R2-REGISTRY-END */

    var CSS = [
      // Base tokens scoped strictly to plugin roots (Spec Ch. 9 — never :root)
      '.soul-root,.soul-root *,.soul-root *::before,.soul-root *::after,.soul-insp-root,.soul-insp-root *,.soul-insp-root *::before,.soul-insp-root *::after{box-sizing:border-box}',
      '.soul-root,.soul-insp-root{',
      '--soul-bg:var(--dsw-alias-bg-base,#f5f5f7);',
      '--soul-panel:var(--dsw-alias-bg-layer-1,#ffffff);',
      '--soul-layer2:var(--dsw-alias-bg-layer-2,#fafafb);',
      '--soul-layer3:var(--dsw-alias-bg-layer-3,#f2f3f5);',
      '--soul-line:var(--dsw-alias-border-l2,rgba(0,0,0,.1));',
      '--soul-line2:var(--dsw-alias-border-l3,rgba(0,0,0,.12));',
      '--soul-ink:var(--dsw-alias-label-primary,#202127);',
      '--soul-ink2:var(--dsw-alias-label-secondary,#565964);',
      '--soul-ink3:var(--dsw-alias-label-tertiary,#727580);',
      '--soul-accent:var(--dsw-alias-state-business-primary,#4176e6);',
      '--soul-accent-soft:rgba(65,118,230,.12);',
      '--soul-hover:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));',
      '--soul-ok:var(--dsw-alias-state-success-primary,#13795b);',
      '--soul-ok-bg:rgba(19,121,91,.13);',
      '--soul-warn:var(--dsw-alias-state-warn-primary,#946516);',
      '--soul-warn-bg:rgba(224,169,74,.14);',
      '--soul-danger:var(--dsw-alias-state-error-primary,#c83f49);',
      '--soul-danger-bg:rgba(200,63,73,.12);',
      '--soul-danger-line:rgba(200,63,73,.36);',
      '--soul-skel:var(--dsw-alias-bg-skeleton,#0000000a);',
      '--soul-switch-thumb:var(--dsw-alias-switch-thumb,#ffffff);',
      '--soul-brand:var(--dsw-alias-brand-primary,#0f1115);',
      '--soul-on-brand:var(--dsw-alias-label-primary-foreground,#ffffff);',
      '--soul-btn-fill:var(--dsw-alias-button-primary-fill,#0f1115);',
      '--soul-btn-fill-hover:var(--dsw-alias-button-primary-hover,#43454a);',
      '--soul-font:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif);',
      '--soul-code:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);',
      '--soul-r-xs:var(--dsw-radius-xs,4px);',
      '--soul-r-sm:var(--dsw-radius-sm,8px);',
      '--soul-r-md:var(--dsw-radius-md,12px);',
      '--soul-r-lg:var(--dsw-radius-lg,16px);',
      '--soul-r-panel:var(--dsw-radius-panel,28px);',
      '--soul-shadow:var(--dsw-elevation-prominent,0 0 0 .5px #00000029,0 3px 8px 0 #0000000a,0 0 20px 0 #0000000d);',
      '--soul-elev-soft:var(--dsw-elevation-soft,0 1px 2px 0 #0000000a);',
      '--soul-shadow-toast:var(--dsw-shadow-lv3,0 0 1px 0 #0003,0 0 4px 0 #00000005,0 12px 32px 0 #00000014);',
      '--soul-motion:var(--ds-transition-duration-fast,.15s);',
      '--soul-ease:cubic-bezier(.22,1,.36,1);',
      '--soul-s2:2px;--soul-s4:4px;--soul-s6:6px;--soul-s8:8px;--soul-s10:10px;--soul-s12:12px;--soul-s14:14px;--soul-s16:16px;--soul-s18:18px;--soul-s20:20px;--soul-s24:24px;--soul-s32:32px;',
      'height:100%;width:100%;min-height:0;display:flex;flex-direction:column;color:var(--soul-ink);font-family:var(--soul-font);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}',
      '.soul-root{background:var(--soul-bg);font:var(--dsw-font-s-14,400 14px/22px var(--soul-font))}',
      '.soul-insp-root{background:var(--soul-panel);font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));overflow:hidden}',
      ':where(.soul-root,.soul-insp-root) :where(button,input,textarea){font-family:inherit;color:inherit}',
      '.soul-root button:focus-visible,.soul-root input:focus-visible,.soul-root textarea:focus-visible,.soul-root [tabindex]:focus-visible,.soul-insp-root button:focus-visible,.soul-insp-root input:focus-visible{outline:2px solid var(--soul-accent);outline-offset:2px}',
      '.soul-root button:disabled,.soul-insp-root button:disabled{opacity:.38;cursor:not-allowed}',
      '.soul-root ::selection,.soul-insp-root ::selection{background:var(--soul-accent-soft);color:var(--soul-ink)}',
      '.soul-root mark{background:var(--soul-warn-bg);color:inherit;border-radius:var(--soul-r-xs);padding:0 3px}',
      // Host-aligned editorial buttons (Spec 5.1 — crisp hover, explicit transition properties)
      '.soul-btn{height:34px;padding:0 var(--soul-s14);border:0;box-shadow:inset 0 0 0 .5px var(--soul-line2);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink);display:inline-flex;align-items:center;justify-content:center;gap:var(--soul-s6);cursor:pointer;font:var(--dsw-font-xs-13,500 13px/18px var(--soul-font));font-weight:500;white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease),box-shadow var(--soul-motion) var(--soul-ease),opacity var(--soul-motion) var(--soul-ease)}',
      '.soul-btn:hover:not(:disabled){background:var(--soul-hover)}',
      '.soul-btn svg{width:14px;height:14px;flex:none}',
      '.soul-btn.primary{background:var(--soul-btn-fill);box-shadow:var(--soul-elev-soft);color:var(--soul-on-brand)}',
      '.soul-btn.primary:hover:not(:disabled){background:var(--soul-btn-fill-hover)}',
      '.soul-btn.ghost{background:transparent;box-shadow:none;color:var(--soul-ink2)}',
      '.soul-btn.ghost:hover:not(:disabled){background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-btn.danger{background:transparent;color:var(--soul-danger);box-shadow:inset 0 0 0 .5px var(--soul-danger-line)}',
      '.soul-btn.danger:hover:not(:disabled){background:var(--soul-danger-bg)}',
      '.soul-btn.danger-quiet{background:transparent;box-shadow:none;color:var(--soul-ink3)}',
      '.soul-btn.danger-quiet:hover:not(:disabled){background:var(--soul-danger-bg);color:var(--soul-danger)}',
      '.soul-btn.accent-quiet{background:var(--soul-accent-soft);color:var(--soul-accent);box-shadow:none}',
      '.soul-btn.accent-quiet:hover:not(:disabled){opacity:.88}',
      '.soul-btn.small{height:28px;padding:0 var(--soul-s10);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;border-radius:var(--soul-r-sm)}',
      // Switch (Spec 5.4 — refined accent track with crisp white thumb in both light & dark)
      '.soul-switch{width:38px;height:22px;border:0;border-radius:999px;corner-shape:round;background:var(--soul-line2);padding:3px;cursor:pointer;position:relative;flex:none;transition:background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-switch:after{content:"";display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--soul-switch-thumb);box-shadow:0 1px 2px rgba(0,0,0,.2);transition:transform var(--soul-motion) var(--soul-ease)}',
      '.soul-switch.on{background:var(--soul-accent)}',
      '.soul-switch.on:after{transform:translateX(16px);background:#ffffff}',
      '.soul-switch:disabled{opacity:.45;cursor:default}',
      // Sliding Segmented Control (Spec 5.3 — tactile recessed track + soft elevated thumb)
      '.soul-seg{position:relative;display:inline-grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;padding:3px;border-radius:var(--soul-r-md);background:var(--soul-hover);flex:none}',
      '.soul-seg.compact{border-radius:var(--soul-r-sm);padding:2px}',
      '.soul-seg-thumb{position:absolute;top:3px;left:3px;height:calc(100% - 6px);width:calc((100% - 6px - 2px * (var(--dsh-plugin-seg-count,2) - 1)) / var(--dsh-plugin-seg-count,2));border-radius:var(--soul-r-sm);background:var(--soul-panel);box-shadow:var(--soul-elev-soft);pointer-events:none;transform:translateX(calc(var(--dsh-plugin-seg-index,0) * (100% + 2px)));transition:transform .18s var(--soul-ease)}',
      '.soul-seg.compact .soul-seg-thumb{top:2px;left:2px;height:calc(100% - 4px);width:calc((100% - 4px - 2px * (var(--dsh-plugin-seg-count,2) - 1)) / var(--dsh-plugin-seg-count,2));border-radius:var(--soul-r-xs)}',
      '.soul-seg-btn{position:relative;z-index:1;height:26px;padding:0 var(--soul-s12);border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:4px;transition:color var(--soul-motion) var(--soul-ease)}',
      '.soul-seg.compact .soul-seg-btn{height:24px;padding:0 var(--soul-s8)}',
      '.soul-seg-btn:hover:not(:disabled){color:var(--soul-ink2)}',
      '.soul-seg-btn.active{color:var(--soul-ink);font-weight:600}',
      '.soul-seg-count{color:var(--soul-ink3);font-variant-numeric:tabular-nums;font-weight:400}',
      // Skeleton shimmer (Spec 6.3 & 12)
      '@keyframes soul-skel{0%{opacity:1}40%{opacity:.55}80%,to{opacity:1}}',
      '@keyframes soul-fade{from{opacity:0}to{opacity:1}}',
      '@keyframes soul-modal-in{from{opacity:0;transform:translateY(6px) scale(.99)}to{opacity:1;transform:none}}',
      '@keyframes soul-toast-in{from{opacity:0;transform:translate(-50%,-6px)}to{opacity:1;transform:translate(-50%,0)}}',
      '.soul-skel-wrap{display:flex;flex-direction:column;gap:var(--soul-s12);padding:var(--soul-s20) 0}',
      '.soul-skel-bar{height:12px;border-radius:var(--soul-r-xs);background:var(--soul-skel);animation:soul-skel 2s cubic-bezier(.36,0,.64,1) infinite}',
      // Status bar & inline error alert (Spec 5.8)
      '.soul-statusbar{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));display:flex;align-items:center;gap:var(--soul-s12);height:26px;flex:none;padding:0 var(--soul-s24);background:var(--soul-bg);border-bottom:.5px solid var(--soul-line);color:var(--soul-ink3);overflow:hidden;white-space:nowrap}',
      '.soul-st{display:inline-flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-st-warn{color:var(--soul-warn)}',
      '.soul-st-error{color:var(--soul-danger)}',
      '.soul-errbox{font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.6;padding:var(--soul-s10) var(--soul-s14);background:var(--soul-danger-bg);border:.5px solid var(--soul-danger-line);border-radius:var(--soul-r-sm);color:var(--soul-danger)}',
      // Top bar & primary tabs (Spec 6.1 — crisp Linear-grade masthead)
      '.soul-wb-topbar{height:48px;flex:none;padding:0 var(--soul-s24);background:var(--soul-panel);border-bottom:.5px solid var(--soul-line);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s16)}',
      '.soul-wb-tabs{display:inline-flex;align-items:center;gap:24px;height:100%;min-width:0;overflow-x:auto;scrollbar-width:none}',
      '.soul-wb-tabs::-webkit-scrollbar{display:none}',
      '.soul-wb-tab{position:relative;height:100%;padding:0 2px;border:0;background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xs-13,500 13px/18px var(--soul-font));font-weight:500;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;flex:none;transition:color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-tab:focus-visible{outline-offset:-3px}',
      '.soul-wb-tab:hover{color:var(--soul-ink2)}',
      '.soul-wb-tab.active{color:var(--soul-ink);font-weight:600}',
      '.soul-wb-tab.active::after{content:"";position:absolute;left:0;right:0;bottom:0;height:2px;border-radius:999px;corner-shape:round;background:var(--soul-ink)}',
      '.soul-wb-top-right{display:flex;align-items:center;gap:var(--soul-s8);flex:none}',
      '.soul-muse-status-pill{display:inline-flex;align-items:center;gap:var(--soul-s6);height:28px;padding:0 var(--soul-s10);border-radius:var(--soul-r-sm);border:0;background:var(--soul-hover);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;color:var(--soul-ink2);white-space:nowrap;flex:none;cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-muse-status-pill:hover:not(:disabled){background:var(--soul-layer3);color:var(--soul-ink)}',
      '.soul-muse-status-pill.paused{background:var(--soul-warn-bg);color:var(--soul-warn)}',
      '.soul-muse-status-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--soul-ok);box-shadow:0 0 0 2.5px var(--soul-ok-bg);flex:none}',
      '.soul-muse-status-pill.paused .soul-muse-status-dot{background:var(--soul-warn);box-shadow:0 0 0 2.5px var(--soul-warn-bg)}',
      '.soul-content{flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column}',
      // Docs 2-column editorial workbench
      '.soul-wb-split{flex:1;min-height:0;height:100%;display:grid;grid-template-columns:252px minmax(0,1fr);background:var(--soul-bg)}',
      '.soul-wb-nav{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-bg);border-right:.5px solid var(--soul-line)}',
      '.soul-wb-nav-search{flex:none;padding:var(--soul-s12) var(--soul-s12) var(--soul-s8)}',
      '.soul-wb-filter-box{height:32px;padding:0 var(--soul-s10);border:.5px solid transparent;border-radius:var(--soul-r-sm);background:var(--soul-layer3);display:flex;align-items:center;gap:var(--soul-s6);color:var(--soul-ink3);transition:border-color var(--soul-motion) var(--soul-ease),background-color var(--soul-motion) var(--soul-ease),box-shadow var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-filter-box:focus-within{background:var(--soul-panel);border-color:var(--soul-accent);box-shadow:0 0 0 2.5px var(--soul-accent-soft);color:var(--soul-ink2)}',
      '.soul-wb-filter-box svg{width:13px;height:13px;flex:none}',
      '.soul-wb-filter-box input{flex:1;min-width:0;height:100%;border:0;outline:0;background:transparent;color:var(--soul-ink);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font))}',
      '.soul-wb-filter-box input::placeholder{color:var(--soul-ink3)}',
      '.soul-wb-nav-scroll{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:var(--soul-s8) var(--soul-s10) var(--soul-s24);display:flex;flex-direction:column;gap:var(--soul-s20)}',
      '.soul-wb-nav-group{display:flex;flex-direction:column;gap:2px}',
      '.soul-wb-nav-title{display:flex;align-items:center;justify-content:space-between;padding:0 var(--soul-s10) var(--soul-s6);font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink3)}',
      '.soul-wb-nav-title-right{display:inline-flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-wb-nav-add{height:22px;padding:0 var(--soul-s6);border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:3px;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-nav-add:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-wb-nav-count{font-variant-numeric:tabular-nums;font-weight:500;color:var(--soul-ink3)}',
      '.soul-wb-nav-item{position:relative;width:100%;padding:8px var(--soul-s10);border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink2);text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:2px;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease),box-shadow var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-nav-item:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-wb-nav-item.active{background:var(--soul-panel);box-shadow:var(--soul-elev-soft);color:var(--soul-ink)}',
      '.soul-wb-nav-item.active::before{content:"";position:absolute;left:0;top:9px;bottom:9px;width:2.5px;border-radius:999px;corner-shape:round;background:var(--soul-accent)}',
      '.soul-wb-nav-item.topic{padding:5px var(--soul-s10) 5px 24px}',
      '.soul-wb-nav-item.topic.active::before{left:12px;top:6px;bottom:6px;background:var(--soul-accent)}',
      '.soul-wb-nav-row{display:flex;align-items:center;gap:var(--soul-s6);min-width:0}',
      '.soul-wb-nav-name{font:var(--dsw-font-xs-13,500 13px/18px var(--soul-font));font-weight:500;color:inherit;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}',
      '.soul-wb-nav-item.topic .soul-wb-nav-name{font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500}',
      '.soul-wb-nav-item.topic .soul-wb-nav-date{margin-left:auto;flex:none;font:var(--dsw-font-xxs-12,400 11px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-wb-topic-more{width:100%;padding:4px var(--soul-s10) 4px 24px;border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));text-align:left;cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-topic-more:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-wb-nav-item.active .soul-wb-nav-name{font-weight:600}',
      '.soul-wb-nav-meta{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-wb-nav-meta span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.soul-wb-nav-warn{color:var(--soul-warn);font-weight:600;font-variant-numeric:tabular-nums;flex:none;font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font))}',
      '.soul-wb-ws-block{display:flex;flex-direction:column;gap:2px}',
      '.soul-wb-ws-row-wrap{position:relative;display:flex;align-items:center}',
      '.soul-wb-ws-add-topic{position:absolute;right:6px;top:7px;width:22px;height:22px;padding:0;border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);cursor:pointer;display:grid;place-items:center;opacity:0;transition:opacity var(--soul-motion) var(--soul-ease),background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-ws-row-wrap:hover .soul-wb-ws-add-topic,.soul-wb-ws-add-topic:focus-visible{opacity:1}',
      '.soul-wb-ws-add-topic:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-wb-ws-caret{position:absolute;right:30px;top:7px;width:22px;height:22px;padding:0;border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);cursor:pointer;display:grid;place-items:center;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-ws-caret:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-wb-ws-caret svg{transition:transform var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-ws-caret[aria-expanded=true] svg{transform:rotate(90deg)}',
      '.soul-wb-ws-row-wrap.has-topics .soul-wb-nav-row{padding-right:46px}',
      '.soul-wb-nav-row .soul-wb-nav-count{flex:none;font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font))}',
      '.soul-wb-dot-live{width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--soul-ok);flex:none}',
      '.soul-wb-dot-dirty{width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--soul-warn);flex:none}',
      '.soul-wb-nav-empty{padding:var(--soul-s8) var(--soul-s10);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink3);line-height:1.6}',
      // Editor pane & toolbar
      '.soul-muse-editor-col{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-panel)}',
      '.soul-muse-editor-bar{flex:none;min-height:48px;padding:var(--soul-s8) var(--soul-s20);border-bottom:.5px solid var(--soul-line);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);flex-wrap:wrap}',
      '.soul-muse-editor-title{display:flex;align-items:center;gap:var(--soul-s8);min-width:0;flex:1 1 180px}',
      '.soul-crumb-btn{border:0;padding:2px 6px;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));cursor:pointer;white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-crumb-btn:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-crumb-sep{color:var(--soul-ink3);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font))}',
      '.soul-muse-file-pill{font:var(--dsw-font-xs-13,600 13px/18px var(--soul-font));font-weight:600;color:var(--soul-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-wb-budget{display:inline-flex;align-items:center;gap:var(--soul-s6);flex:none}',
      '.soul-wb-budget-track{width:40px;height:3px;border-radius:999px;corner-shape:round;background:var(--soul-hover);overflow:hidden;display:inline-block}',
      '.soul-wb-budget-fill{display:block;height:100%;border-radius:999px;corner-shape:round;background:var(--soul-ink3);transition:width var(--soul-motion) var(--soul-ease),background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-budget.near .soul-wb-budget-fill,.soul-wb-budget.over .soul-wb-budget-fill{background:var(--soul-warn)}',
      '.soul-muse-char-count{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.soul-muse-char-count.warn{color:var(--soul-warn);font-weight:600}',
      '.soul-muse-fmt-bar{flex:none;display:flex;align-items:center;gap:2px;padding:var(--soul-s6) var(--soul-s20);border-bottom:.5px solid var(--soul-line);background:var(--soul-bg);overflow-x:auto}',
      '.soul-muse-fmt-btn{height:26px;min-width:26px;padding:0 var(--soul-s8);border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));cursor:pointer;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-muse-fmt-btn:hover:not(:disabled){background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-muse-fmt-sep{width:1px;height:14px;background:var(--soul-line);margin:0 var(--soul-s4);flex:none}',
      '.soul-muse-editor-actions{display:flex;align-items:center;justify-content:flex-end;gap:var(--soul-s6);flex:none;flex-wrap:wrap}',
      '.soul-muse-dirty{font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));color:var(--soul-warn);font-weight:500;white-space:nowrap;padding:0 2px}',
      // Document sheet canvas & Split mode
      '.soul-muse-canvas{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:32px 40px 72px;display:flex;flex-direction:column;align-items:center}',
      '.soul-muse-sheet{width:100%;max-width:680px;display:flex;flex-direction:column;flex:1 0 auto}',
      '.soul-muse-sheet.split-wide{max-width:1180px}',
      '.soul-muse-sheet-head{display:flex;flex-direction:column;gap:var(--soul-s6);padding-bottom:var(--soul-s16);margin-bottom:var(--soul-s20);border-bottom:.5px solid var(--soul-line)}',
      '.soul-muse-sheet-top{display:flex;align-items:baseline;justify-content:space-between;gap:var(--soul-s12);flex-wrap:wrap}',
      '.soul-muse-sheet-title{margin:0;font:var(--dsw-font-l-20,600 20px/28px var(--soul-font));font-weight:600;letter-spacing:-.025em;color:var(--soul-ink)}',
      '.soul-muse-sheet-meta{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);min-width:0;flex-wrap:wrap}',
      '.soul-wb-path{font-family:var(--soul-code);font-size:11.5px;line-height:18px;color:var(--soul-ink3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;opacity:.85}',
      '.soul-wb-updated{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums;white-space:nowrap;flex:none}',
      '.soul-muse-about{width:100%;margin:var(--soul-s8) 0 0;padding:var(--soul-s8) var(--soul-s12);border-left:2px solid var(--soul-line2);border-radius:0 var(--soul-r-sm) var(--soul-r-sm) 0;background:var(--soul-bg);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.65}',
      '.soul-muse-about strong{color:var(--soul-ink);font-weight:600}',
      '.soul-about-details{width:100%;margin:var(--soul-s2) 0 0;font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-about-details summary{width:fit-content;cursor:pointer;padding:2px 0;color:var(--soul-ink3);font-weight:500;transition:color var(--soul-motion) var(--soul-ease)}',
      '.soul-about-details summary:hover{color:var(--soul-ink2)}',
      '.soul-welcome-banner{width:100%;max-width:680px;margin:0 0 var(--soul-s24);padding:var(--soul-s12) var(--soul-s16);border:0;border-left:2.5px solid var(--soul-accent);border-radius:var(--soul-r-sm);background:var(--soul-bg);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s16);flex:none}',
      '.soul-welcome-banner.split-wide{max-width:1180px}',
      '.soul-welcome-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}',
      '.soul-welcome-title{font:var(--dsw-font-xs-13,600 13px/18px var(--soul-font));font-weight:600;color:var(--soul-ink)}',
      '.soul-welcome-body{font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.6;color:var(--soul-ink2)}',
      '.soul-welcome-banner .soul-btn{flex:none}',
      '.soul-toc-bar{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:wrap;margin:0 0 var(--soul-s18);padding:var(--soul-s6) var(--soul-s8);border-radius:var(--soul-r-sm);background:var(--soul-bg)}',
      '.soul-toc-ico{display:inline-flex;align-items:center;color:var(--soul-ink3);flex:none;margin-right:2px}',
      '.soul-toc-btn{border:0;padding:4px var(--soul-s10);border-radius:var(--soul-r-xs);background:var(--soul-panel);box-shadow:0 0 0 .5px var(--soul-line);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease),box-shadow var(--soul-motion) var(--soul-ease)}',
      '.soul-toc-btn:hover{background:var(--soul-accent-soft);color:var(--soul-accent);box-shadow:0 0 0 .5px var(--soul-accent-soft)}',
      '.soul-toc-btn.more{background:transparent;box-shadow:none;color:var(--soul-ink3);font-weight:400}',
      '.soul-toc-btn.more:hover{background:var(--soul-hover);color:var(--soul-ink);box-shadow:none}',
      '.soul-split-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--soul-s24);flex:1 1 auto;min-height:420px;align-items:stretch}',
      '.soul-split-pane{min-width:0;display:flex;flex-direction:column}',
      '.soul-split-pane.preview{padding-left:var(--soul-s24);border-left:.5px solid var(--soul-line)}',
      // Markdown typography (editorial rhythm, strict 3-step body discipline)
      '.soul-muse-preview{width:100%;color:var(--soul-ink);cursor:text}',
      '.soul-muse-md-h1{margin:0 0 var(--soul-s14);font:var(--dsw-font-l-20,600 20px/28px var(--soul-font));font-weight:600;letter-spacing:-.025em;color:var(--soul-ink)}',
      '.soul-muse-md-h2{margin:28px 0 var(--soul-s10);padding-bottom:var(--soul-s6);border-bottom:.5px solid var(--soul-line);font:var(--dsw-font-s-14,600 14px/22px var(--soul-font));font-weight:600;letter-spacing:-.01em;color:var(--soul-ink)}',
      '.soul-muse-md-h3{margin:var(--soul-s18) 0 var(--soul-s6);font:var(--dsw-font-s-14,600 14px/22px var(--soul-font));font-weight:600;color:var(--soul-ink2)}',
      '.soul-muse-md-p{margin:0 0 var(--soul-s12);font:var(--dsw-font-s-14,400 14px/24px var(--soul-font));line-height:1.8;color:var(--soul-ink)}',
      '.soul-muse-md-ul{margin:0 0 var(--soul-s16);padding-left:20px;display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-muse-md-ul li{font:var(--dsw-font-s-14,400 14px/24px var(--soul-font));line-height:1.78;color:var(--soul-ink)}',
      '.soul-muse-md-quote{margin:0 0 var(--soul-s16);padding:var(--soul-s10) var(--soul-s14);border-left:2px solid var(--soul-ink3);background:var(--soul-bg);border-radius:0 var(--soul-r-sm) var(--soul-r-sm) 0;color:var(--soul-ink2)}',
      '.soul-muse-md-quote p{margin:0;font:var(--dsw-font-s-14,400 14px/24px var(--soul-font));line-height:1.75}',
      '.soul-md-pinned{padding:8px var(--soul-s12);border-left:2.5px solid var(--soul-accent);background:var(--soul-accent-soft);border-radius:0 var(--soul-r-sm) var(--soul-r-sm) 0}',
      '.soul-muse-md-ul li.soul-md-pinned{list-style:none;margin-left:-20px}',
      '.soul-muse-md-ul li.soul-md-task{list-style:none;margin-left:-18px}',
      '.soul-md-check{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;margin-right:6px;border:.5px solid var(--soul-line2);border-radius:var(--soul-r-xs);font-size:11px;vertical-align:-2px;color:var(--soul-ok)}',
      '.soul-md-check.done{border-color:var(--soul-ok);background:var(--soul-ok-bg)}',
      '.soul-md-codeblock{margin:0 0 var(--soul-s16);padding:var(--soul-s12) var(--soul-s14);border-radius:var(--soul-r-sm);border:0;background:var(--soul-bg);overflow-x:auto;font-family:var(--soul-code);font-size:12px;line-height:1.65;color:var(--soul-ink)}',
      '.soul-md-table-wrap{margin:0 0 var(--soul-s16);overflow-x:auto}',
      '.soul-md-table{width:100%;border-collapse:collapse;font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font))}',
      '.soul-md-table th,.soul-md-table td{padding:var(--soul-s8) var(--soul-s10);border-bottom:.5px solid var(--soul-line);text-align:left;vertical-align:top}',
      '.soul-md-table th{font-weight:600;color:var(--soul-ink2);border-bottom-color:var(--soul-line2)}',
      '.soul-md-topic-link{border:0;padding:0 2px;background:transparent;color:var(--soul-accent);font:inherit;font-weight:500;cursor:pointer;text-decoration:underline;text-underline-offset:3px}',
      '.soul-md-topic-link:hover{opacity:.8}',
      '.soul-md-link-text{color:var(--soul-ink2);text-decoration:underline;text-underline-offset:3px}',
      '.soul-muse-code{font-family:var(--soul-code);font-size:12px;padding:1.5px 6px;border-radius:var(--soul-r-xs);background:var(--soul-layer3);color:var(--soul-ink)}',
      '.soul-muse-md-empty{color:var(--soul-ink3);font:var(--dsw-font-s-14,400 14px/22px var(--soul-font));padding:var(--soul-s16) 0}',
      '.soul-muse-textarea{width:100%;flex:1 1 auto;min-height:420px;border:0;outline:0;resize:none;background:transparent;color:var(--soul-ink);font:var(--dsw-font-s-14,400 14px/24px var(--soul-font));line-height:1.82;caret-color:var(--soul-accent)}',
      // Quotes 2-column explorer
      '.soul-raws-split{flex:1;min-height:0;height:100%;display:grid;grid-template-columns:minmax(320px,388px) minmax(0,1fr);background:var(--soul-bg)}',
      '.soul-raws-pane{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-bg);border-right:.5px solid var(--soul-line)}',
      '.soul-raws-head{flex:none;padding:var(--soul-s12) var(--soul-s14);border-bottom:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-raws-search{height:32px;padding:0 var(--soul-s10);border:.5px solid transparent;border-radius:var(--soul-r-sm);background:var(--soul-layer3);display:flex;align-items:center;gap:var(--soul-s8);color:var(--soul-ink3);transition:border-color var(--soul-motion) var(--soul-ease),background-color var(--soul-motion) var(--soul-ease),box-shadow var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-search:focus-within{background:var(--soul-panel);border-color:var(--soul-accent);box-shadow:0 0 0 2.5px var(--soul-accent-soft);color:var(--soul-ink2)}',
      '.soul-raws-search svg{width:13px;height:13px;flex:none}',
      '.soul-raws-search input{flex:1;min-width:0;height:100%;border:0;outline:0;background:transparent;color:var(--soul-ink);font:var(--dsw-font-xs-13,400 13px/18px var(--soul-font))}',
      '.soul-raws-search input::placeholder{color:var(--soul-ink3)}',
      '.soul-raws-clear{flex:none;width:20px;height:20px;padding:0;border:0;border-radius:50%;corner-shape:round;background:transparent;color:var(--soul-ink3);font-size:15px;line-height:1;cursor:pointer;display:grid;place-items:center;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-clear:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-tabs{display:flex;align-items:center;flex-wrap:wrap;gap:2px;padding:2px;border-radius:var(--soul-r-sm);background:var(--soul-hover);align-self:stretch;width:100%}',
      '.soul-raws-tab{height:24px;padding:0 8px;border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;white-space:nowrap;flex:1 1 auto;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:4px;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-tab:hover{color:var(--soul-ink2)}',
      '.soul-raws-tab.active{background:var(--soul-panel);color:var(--soul-ink);font-weight:600;box-shadow:var(--soul-elev-soft)}',
      '.soul-raws-filter-left{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:nowrap;min-width:0;flex:1}',
      '.soul-raws-dd{flex:1;min-width:0;max-width:100%;position:relative}',
      '.soul-raws-dd .soul-raws-dd-trigger{width:100%;max-width:100%}',
      '.soul-raws-dd-menu{left:0;right:auto}',
      '.soul-tl-dd.soul-raws-status-dd{flex:none;position:relative}',
      '.soul-raws-status-tabs{position:absolute;top:calc(100% + 4px);right:0;min-width:136px;z-index:30;padding:var(--soul-s4);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-md);background:var(--dsw-menu-surface-fill,#fcfdfeb3);backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));box-shadow:var(--soul-shadow);display:flex;flex-direction:column;gap:2px}',
      '.soul-raws-status-tab{width:100%;height:28px;padding:0 var(--soul-s8);border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-status-tab:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-status-tab.active{background:var(--soul-panel);color:var(--soul-ink);font-weight:600}',
      '.soul-raws-top-row{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:nowrap;min-width:0}',
      '.soul-raws-top-row .soul-raws-search{flex:1;min-width:0}',
      '.soul-raws-top-row .soul-raws-top-action{flex:none;height:32px;padding:0 var(--soul-s10);background:transparent;font-variant-numeric:tabular-nums}',
      '.soul-raws-subbar{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:nowrap;min-width:0}',
      '.soul-raws-matchbar{display:flex;align-items:center;gap:var(--soul-s8)}',
      '.soul-raws-matchbar .soul-seg{flex:1;min-width:0}',
      '.soul-raws-action-btn{flex:none;height:28px;padding:0 var(--soul-s8);border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer;white-space:nowrap;margin-left:auto}',
      '.soul-raws-action-btn:hover:not(:disabled){background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-action-btn.danger{color:var(--soul-danger)}',
      '.soul-raws-scroll{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:var(--soul-s8) var(--soul-s10) var(--soul-s24);display:flex;flex-direction:column;gap:4px}',
      '.soul-raws-item{position:relative;width:100%;padding:10px var(--soul-s12);border:0;border-radius:var(--soul-r-sm);background:transparent;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:5px;transition:background-color var(--soul-motion) var(--soul-ease),box-shadow var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-item:hover{background:var(--soul-hover)}',
      '.soul-raws-item.active{background:var(--soul-panel);box-shadow:var(--soul-elev-soft)}',
      '.soul-raws-item.active::before{content:"";position:absolute;left:0;top:10px;bottom:10px;width:2.5px;border-radius:999px;corner-shape:round;background:var(--soul-accent)}',
      '.soul-raws-item-top{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s6);min-width:0}',
      '.soul-raws-role{font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink3)}',
      '.soul-raws-role.user{color:var(--soul-ink)}',
      '.soul-raws-time{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.soul-raws-snippet{font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));line-height:1.58;color:var(--soul-ink2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}',
      '.soul-raws-item.active .soul-raws-snippet{color:var(--soul-ink)}',
      '.soul-raws-section{min-height:36px;display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);padding:10px var(--soul-s12) 4px;border-top:.5px solid var(--soul-line)}',
      '.soul-raws-section-label{font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink2)}',
      '.soul-raws-section-count{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-raws-more{width:100%;margin-top:var(--soul-s8);height:32px;border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-more:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-more-stack{display:flex;flex-direction:column}',
      '.soul-raws-empty{padding:var(--soul-s32) var(--soul-s16);text-align:center;font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));color:var(--soul-ink3);line-height:1.65}',
      '.soul-raws-empty-action{margin-top:var(--soul-s10);height:30px;padding:0 var(--soul-s12);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-empty-action:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-reader{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-panel)}',
      '.soul-raws-reader-head{flex:none;min-height:48px;padding:var(--soul-s8) 28px;border-bottom:.5px solid var(--soul-line);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);flex-wrap:wrap}',
      '.soul-raws-reader-meta{display:flex;align-items:center;gap:var(--soul-s8);min-width:0}',
      '.soul-raws-speaker{font:var(--dsw-font-xs-13,600 13px/18px var(--soul-font));font-weight:600;color:var(--soul-ink2)}',
      '.soul-raws-speaker.user{color:var(--soul-ink)}',
      '.soul-raws-meta-sep{color:var(--soul-ink3);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));opacity:.6}',
      '.soul-raws-reader-date{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink2);font-variant-numeric:tabular-nums}',
      '.soul-raws-reader-rel{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-raws-reader-acts{display:flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-raws-trash-bar{min-height:28px;display:flex;align-items:center;justify-content:space-between;gap:4px;flex-wrap:wrap;padding:2px 0}',
      '.soul-raws-trash-bar .soul-btn.small{height:26px;padding:0 6px}',
      '.soul-raws-trash-bar-group{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap}',
      '.soul-raws-trash-sel-count{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums;padding:0 4px}',
      '.soul-raws-check{width:14px;height:14px;border-radius:var(--soul-r-xs);border:1px solid var(--soul-line2);display:inline-flex;align-items:center;justify-content:center;flex:none;background:var(--soul-panel);color:var(--soul-panel);margin-right:4px}',
      '.soul-raws-check.checked{background:var(--soul-accent);border-color:var(--soul-accent)}',
      '.soul-raws-check svg{width:10px;height:10px}',
      '.soul-raws-cited-tag{font:var(--dsw-font-xxs-12,500 11px/14px var(--soul-font));font-weight:500;color:var(--soul-warn);flex:none}',
      '.soul-raws-cited-list{display:flex;flex-direction:column;gap:4px;align-items:flex-start}',
      '.soul-raws-cited-link{padding:0;border:0;background:transparent;color:var(--soul-accent);font:var(--dsw-font-xxs-12,400 12px/17px var(--soul-font));text-align:left;cursor:pointer;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}',
      '.soul-raws-cited-link:hover{text-decoration:underline}',
      '.soul-trash-modal-body{display:flex;flex-direction:column;gap:var(--soul-s12);font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));color:var(--soul-ink2);line-height:1.55}',
      '.soul-trash-modal-warn{color:var(--soul-danger);font-weight:500}',
      '.soul-trash-modal-policy{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-trash-modal-check{display:flex;align-items:flex-start;gap:var(--soul-s8);cursor:pointer;color:var(--soul-ink);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font))}',
      '.soul-trash-modal-check input{margin-top:2px;flex:none}',
      '.soul-trash-modal-hint{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-warn)}',
      '.soul-trash-modal-err{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-danger)}',
      '.soul-raws-del-btn{height:28px;padding:0 var(--soul-s10);border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:var(--soul-s6);transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-del-btn svg{width:13px;height:13px}',
      '.soul-raws-del-btn:hover{color:var(--soul-danger);background:var(--soul-danger-bg)}',
      '.soul-raws-reader-body{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:36px 40px 72px;display:flex;flex-direction:column;align-items:center}',
      '.soul-raws-article{width:100%;max-width:680px;display:flex;flex-direction:column;gap:28px}',
      '.soul-raws-fulltext-wrap{position:relative}',
      '.soul-raws-fulltext{font:var(--dsw-font-s-14,400 14px/26px var(--soul-font));line-height:1.85;color:var(--soul-ink);white-space:pre-wrap;overflow-wrap:anywhere}',
      '.soul-raws-fulltext.clamped{max-height:280px;overflow:hidden}',
      '.soul-raws-fulltext-fade{position:absolute;left:0;right:0;bottom:0;height:64px;pointer-events:none;background:linear-gradient(to bottom,transparent,var(--soul-panel))}',
      '.soul-raws-fulltext-toggle{align-self:flex-start;margin-top:var(--soul-s8)}',
      '.soul-raws-dl{margin:0;padding:var(--soul-s14) var(--soul-s16);border-radius:var(--soul-r-md);background:var(--soul-bg);display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-raws-dl-row{display:grid;grid-template-columns:88px minmax(0,1fr);gap:var(--soul-s12);align-items:baseline}',
      '.soul-raws-dl-row dt{font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-raws-dl-row dd{margin:0;font:var(--dsw-font-xs-13,400 13px/18px var(--soul-font));color:var(--soul-ink2);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}',
      '.soul-raws-dd-trigger.active{color:var(--soul-ink);border-color:var(--soul-line2);font-weight:500}',
      '.soul-raws-dd-menu.has-dates{min-width:252px;max-width:276px;max-height:none;overflow:visible}',
      '.soul-raws-date-pop{padding:var(--soul-s8) var(--soul-s8) var(--soul-s6);display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-raws-date-pop-head{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s6)}',
      '.soul-raws-date-pop-title{font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;color:var(--soul-ink3)}',
      '.soul-raws-date-clear{border:0;background:transparent;color:var(--soul-ink3);cursor:pointer;font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));padding:0 var(--soul-s6);border-radius:var(--soul-r-xs);height:22px;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-date-clear:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-cal-range{display:flex;align-items:center;justify-content:center;gap:var(--soul-s6);padding:4px 8px;border-radius:var(--soul-r-sm);background:var(--soul-bg);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink2);font-variant-numeric:tabular-nums}',
      '.soul-raws-cal-nav{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s4)}',
      '.soul-raws-cal-month{font:var(--dsw-font-xs-13,600 13px/18px var(--soul-font));font-weight:600;color:var(--soul-ink);font-variant-numeric:tabular-nums}',
      '.soul-raws-cal-nav-btn{width:24px;height:24px;border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink2);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;font-size:13px;line-height:1;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-cal-nav-btn:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-cal-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:2px}',
      '.soul-raws-cal-wk{text-align:center;font:var(--dsw-font-xxs-12,500 11px/18px var(--soul-font));color:var(--soul-ink3);padding-bottom:2px}',
      '.soul-raws-cal-day{height:28px;border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));font-variant-numeric:tabular-nums;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-cal-day:hover{background:var(--soul-hover)}',
      '.soul-raws-cal-day.muted{color:var(--soul-ink3);opacity:.42}',
      '.soul-raws-cal-day.today{position:relative;color:var(--soul-accent);font-weight:600;box-shadow:inset 0 0 0 1px var(--soul-accent);background:var(--soul-accent-soft)}',
      '.soul-raws-cal-day.today::after{content:"";position:absolute;bottom:2px;left:50%;width:3px;height:3px;margin-left:-1.5px;border-radius:50%;corner-shape:round;background:currentColor}',
      '.soul-raws-cal-day.in-range{background:var(--soul-accent-soft);color:var(--soul-ink);border-radius:var(--soul-r-xs);opacity:1}',
      '.soul-raws-cal-day.selected{background:var(--soul-accent);color:var(--soul-on-brand);font-weight:600;opacity:1;box-shadow:none}',
      '.soul-raws-cal-day.selected:hover{background:var(--soul-accent);color:var(--soul-on-brand)}',
      '.soul-raws-pool-hint{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);margin-left:8px}',
      '.soul-raws-context-wrap{margin:0}',
      '.soul-raws-context-panel{margin-top:var(--soul-s8);padding:var(--soul-s12) var(--soul-s14);border:0;border-radius:var(--soul-r-md);background:var(--soul-bg);display:flex;flex-direction:column;gap:0}',
      '.soul-raws-context-list{display:flex;flex-direction:column;gap:0}',
      '.soul-raws-context-item{padding:var(--soul-s10) 0;border-bottom:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:var(--soul-s4)}',
      '.soul-raws-context-item:first-child{padding-top:0}',
      '.soul-raws-context-item:last-child{padding-bottom:0;border-bottom:0}',
      '.soul-raws-context-item.no-sep{border-bottom:0}',
      '.soul-raws-context-head{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8)}',
      '.soul-raws-context-role{font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink3)}',
      '.soul-raws-context-role.user{color:var(--soul-accent)}',
      '.soul-raws-context-time{font:var(--dsw-font-xxs-12,400 11px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-raws-context-body-wrap{position:relative}',
      '.soul-raws-context-text{font:var(--dsw-font-xs-13,400 13px/21px var(--soul-font));color:var(--soul-ink2);overflow-wrap:anywhere}',
      '.soul-raws-context-text.clamped{max-height:132px;overflow:hidden}',
      '.soul-raws-context-text .soul-quote-line{margin:0 0 4px}',
      '.soul-raws-context-text .soul-quote-line:last-child{margin-bottom:0}',
      '.soul-raws-context-text .soul-quote-heading{margin:6px 0 3px;color:var(--soul-ink);font-weight:600}',
      '.soul-raws-context-fade{position:absolute;left:0;right:0;bottom:0;height:44px;pointer-events:none;background:linear-gradient(to bottom,transparent,var(--soul-bg))}',
      '.soul-raws-context-more{align-self:flex-start;margin-top:var(--soul-s4)}',
      '.soul-raws-context-anchor{display:flex;align-items:center;gap:var(--soul-s8);padding:var(--soul-s6) 0}',
      '.soul-raws-context-anchor-line{flex:1;height:1px;background:var(--soul-line)}',
      '.soul-raws-context-anchor-label{font:var(--dsw-font-xxs-12,500 11px/16px var(--soul-font));font-weight:500;color:var(--soul-accent);flex:none}',
      '.soul-tl-src-tombstone{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);padding:var(--soul-s8) var(--soul-s12);border:.5px dashed var(--soul-line);border-radius:var(--soul-r-sm);color:var(--soul-ink3);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font))}',
      '.soul-tl-src-tombstone-badge{font-weight:500}',
      '.soul-raws-empty-reader{flex:1;display:grid;place-items:center;padding:var(--soul-s32);font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));color:var(--soul-ink3)}',
      // Settings page (Spec 4.2 PreferenceRow — focused 660px editorial column)
      '.soul-wb-settings{flex:1;min-height:0;height:100%;overflow-y:auto;scrollbar-gutter:stable;padding:36px var(--soul-s32) 72px;background:var(--soul-panel)}',
      '.soul-wb-settings-inner{max-width:660px;margin:0 auto;display:flex;flex-direction:column;gap:28px}',
      '.soul-wb-set-header{display:flex;flex-direction:column;gap:var(--soul-s4);padding-bottom:var(--soul-s16);border-bottom:.5px solid var(--soul-line)}',
      '.soul-wb-set-heading{margin:0;font:var(--dsw-font-l-20,600 20px/28px var(--soul-font));font-weight:600;letter-spacing:-.025em;color:var(--soul-ink)}',
      '.soul-wb-set-sub{margin:0;font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-wb-sec{display:flex;flex-direction:column}',
      '.soul-wb-sec-title{margin:0 0 var(--soul-s6);font:var(--dsw-font-xs-13,600 13px/18px var(--soul-font));font-weight:600;color:var(--soul-ink2);letter-spacing:-.01em}',
      '.soul-wb-set-row{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s16);padding:var(--soul-s14) 0;border-bottom:.5px solid var(--soul-line)}',
      '.soul-wb-set-row:last-child{border-bottom:0}',
      '.soul-wb-set-row.wrap{flex-wrap:wrap}',
      '.soul-wb-set-copy{flex:1;min-width:200px;padding-right:var(--soul-s16);display:flex;flex-direction:column;gap:3px}',
      '.soul-wb-set-name{font:var(--dsw-font-s-14,500 14px/20px var(--soul-font));font-weight:500;color:var(--soul-ink)}',
      '.soul-wb-set-desc{font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink3);line-height:1.58}',
      '.soul-wb-set-ctrl{display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap;flex:none}',
      '.soul-set-statusbar{display:flex;align-items:center;gap:var(--soul-s10);flex-wrap:wrap;padding:var(--soul-s10) var(--soul-s14);border:0;border-radius:var(--soul-r-md);background:var(--soul-bg);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.5}',
      '.soul-set-status-dot{width:7px;height:7px;border-radius:50%;corner-shape:round;background:var(--soul-ok);box-shadow:0 0 0 3px var(--soul-ok-bg);flex:none}',
      '.soul-set-statusbar.paused .soul-set-status-dot{background:var(--soul-warn);box-shadow:0 0 0 3px var(--soul-warn-bg)}',
      '.soul-set-status-copy{flex:1 1 240px;min-width:0;font-weight:500;color:var(--soul-ink)}',
      '.soul-set-status-session{color:var(--soul-ink3)}',
      '.soul-set-status-restore{height:26px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));cursor:pointer;white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-set-status-restore:hover:not(:disabled){background:var(--soul-hover)}',
      '.soul-wb-set-subrow{margin:4px 0 6px var(--soul-s12);border-left:1.5px solid var(--soul-line2);padding:2px 0 2px var(--soul-s14);border-bottom:0}',
      '.soul-wb-set-subrow .soul-wb-set-row{border-bottom:0;padding:var(--soul-s10) 0}',
      '.soul-wb-set-subrow.disabled{opacity:.55}',
      '.soul-set-card{display:flex;flex-direction:column;border-top:.5px solid var(--soul-line);border-bottom:0;padding-bottom:var(--soul-s6)}',
      '.soul-set-card .soul-wb-set-row{border-bottom:0;padding-bottom:var(--soul-s8)}',
      '.soul-set-inline-note{padding:0 0 var(--soul-s8);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.55;color:var(--soul-ink3)}',
      '.soul-set-inline-meta{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s10);flex-wrap:wrap;padding:var(--soul-s8) var(--soul-s12);margin:0 0 var(--soul-s8);border-radius:var(--soul-r-sm);background:var(--soul-bg);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-set-meta-info{display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap;min-width:0}',
      '.soul-set-meta-acts{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:wrap;flex:none}',
      '.soul-set-chip{display:inline-flex;align-items:center;min-height:22px;padding:0 var(--soul-s8);border-radius:var(--soul-r-xs);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;white-space:nowrap}',
      '.soul-set-chip.ok{color:var(--soul-ok);background:var(--soul-ok-bg)}',
      '.soul-set-chip.warn{color:var(--soul-warn);background:var(--soul-warn-bg);border:.5px solid var(--soul-warn);cursor:pointer}',
      '.soul-wb-inline-input{display:inline-flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-wb-num{width:72px;height:30px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-sm);background:var(--soul-layer3);color:var(--soul-ink);font:var(--dsw-font-xs-13,400 13px/18px var(--soul-font));font-variant-numeric:tabular-nums}',
      '.soul-wb-num:focus{border-color:var(--soul-accent)}',
      '.soul-wb-code-val{font-family:var(--soul-code);font-size:12px;line-height:18px;color:var(--soul-ink2);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-wb-status-ok{display:inline-flex;align-items:center;gap:var(--soul-s6);color:var(--soul-ok);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;white-space:nowrap}',
      '.soul-wb-status-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--soul-ok);flex:none}',
      // Modals (Spec 5.7 — 28px radius, bg-layer-2, zero border, independent scrolling body)
      '.soul-modal-root{position:fixed;inset:0;z-index:1000;background:var(--dsw-alias-bg-mask-1,#0000003d);display:flex;align-items:center;justify-content:center;padding:var(--soul-s24);animation:soul-fade .18s var(--soul-ease)}',
      '.soul-modal{width:min(440px,100%);max-height:min(88vh,calc(100dvh - 48px));overflow:hidden;display:flex;flex-direction:column;background:var(--soul-layer2);border:0;border-radius:var(--soul-r-panel);box-shadow:var(--soul-shadow);padding:0 0 var(--soul-s24);animation:soul-modal-in .2s var(--soul-ease)}',
      '.soul-modal:focus{outline:none}',
      '.soul-modal.wide{width:min(620px,100%)}',
      '.soul-modal-head{flex:none;display:flex;align-items:flex-start;justify-content:space-between;gap:var(--soul-s8);padding:22px var(--soul-s16) var(--soul-s12) var(--soul-s24)}',
      '.soul-modal-title{font:var(--dsw-font-base-16,600 16px/22px var(--soul-font));font-weight:600;letter-spacing:-.015em;margin:0;color:var(--soul-ink)}',
      '.soul-modal-sub{font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink3);margin-top:var(--soul-s4);line-height:1.55}',
      '.soul-modal-close{flex:none;width:28px;height:28px;border:0;background:transparent;border-radius:var(--soul-r-sm);color:var(--soul-ink3);cursor:pointer;display:grid;place-items:center;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-modal-close:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-modal-close svg{width:14px;height:14px}',
      '.soul-modal-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;padding:var(--soul-s8) var(--soul-s24) 0;display:flex;flex-direction:column;gap:var(--soul-s16)}',
      '.soul-modal-actions{flex:none;display:flex;align-items:center;justify-content:flex-end;gap:var(--soul-s8);padding:var(--soul-s20) var(--soul-s24) 0;flex-wrap:wrap}',
      '.soul-modal-actions .soul-btn{min-width:72px}',
      '.soul-modal-actions .right{margin-left:auto}',
      '.soul-raws-cleanup-samples{display:flex;flex-direction:column;gap:6px;margin-top:4px;padding:10px 12px;border:0;border-radius:var(--soul-r-sm);background:var(--soul-bg)}',
      '.soul-raws-cleanup-samples-title{font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));color:var(--soul-ink3);margin-bottom:2px}',
      '.soul-raws-cleanup-sample{display:flex;align-items:baseline;gap:8px;font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.5;color:var(--soul-ink2)}',
      '.soul-raws-cleanup-sample-tag{flex:none;padding:1px 6px;border-radius:var(--soul-r-xs);background:var(--soul-hover);color:var(--soul-ink2);font-size:11px;white-space:nowrap}',
      '.soul-raws-cleanup-sample-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-confirm-text{font:var(--dsw-font-xs-13,400 13px/21px var(--soul-font));line-height:1.7;color:var(--soul-ink2);overflow-wrap:anywhere}',
      '.soul-confirm-list{max-height:220px;overflow-y:auto;padding:var(--soul-s10) var(--soul-s12);background:var(--soul-bg);border-radius:var(--soul-r-sm);font:var(--dsw-font-xxs-12,400 12px/20px var(--soul-font));line-height:1.7;color:var(--soul-ink2)}',
      // Form fields inside modals (Spec 12 input)
      '.soul-form-field{display:flex;flex-direction:column;gap:var(--soul-s6)}',
      '.soul-form-label{font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;color:var(--soul-ink2)}',
      '.soul-form-input{height:34px;padding:0 var(--soul-s12);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-sm);background:var(--soul-layer3);color:var(--soul-ink);font:var(--dsw-font-xs-13,400 13px/18px var(--soul-font));transition:border-color var(--soul-motion) var(--soul-ease),background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-form-input:focus{border-color:var(--soul-accent);background:var(--soul-panel)}',
      '.soul-form-textarea{min-height:110px;padding:var(--soul-s10) var(--soul-s12);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-sm);background:var(--soul-layer3);color:var(--soul-ink);font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));line-height:1.6;resize:vertical;transition:border-color var(--soul-motion) var(--soul-ease),background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-form-textarea:focus{border-color:var(--soul-accent);background:var(--soul-panel)}',
      '.soul-form-hint{font-family:var(--soul-code);font-size:12px;color:var(--soul-ink3)}',
      // Consolidate dry-run preview layout (typographic grid, zero card cages)
      '.soul-cons-bar{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);flex-wrap:wrap}',
      '.soul-cons-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-top:.5px solid var(--soul-line);border-bottom:.5px solid var(--soul-line);padding:var(--soul-s12) 0;gap:var(--soul-s12)}',
      '.soul-cons-metric{display:flex;flex-direction:column;gap:2px}',
      '.soul-cons-metric-lbl{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-cons-metric-val{font:var(--dsw-font-s-14,600 14px/20px var(--soul-font));font-weight:600;color:var(--soul-ink);font-variant-numeric:tabular-nums}',
      '.soul-cons-sec{display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-cons-sec-title{font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink2)}',
      '.soul-cons-snapshots-toggle{align-self:flex-start;border:0;padding:0;background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px}',
      '.soul-cons-snapshots-toggle:hover{color:var(--soul-ink)}',
      '.soul-cons-diff{padding:var(--soul-s8) 0;border-bottom:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:4px}',
      '.soul-cons-diff:last-child{border-bottom:0}',
      '.soul-cons-diff-meta{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-cons-old{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);text-decoration:line-through;overflow-wrap:anywhere}',
      '.soul-cons-kept{font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));color:var(--soul-ink);overflow-wrap:anywhere}',
      '.soul-cons-shard-row{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);padding:var(--soul-s8) 0;border-bottom:.5px solid var(--soul-line);font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font))}',
      '.soul-cons-shard-row:last-child{border-bottom:0}',
      '.soul-cons-clean{padding:var(--soul-s12) 0;font:var(--dsw-font-xs-13,400 13px/21px var(--soul-font));color:var(--soul-ink2);line-height:1.65}',
      // Toast (Spec 5.8 — top center, host toast pair, dynamic hold)
      '.soul-toast{position:fixed;top:40px;left:50%;transform:translate(-50%,0);z-index:1100;background:var(--dsw-alias-toast-bg,#202127);color:var(--dsw-alias-toast-label,#ffffff);border-radius:var(--soul-r-lg);box-shadow:var(--soul-shadow-toast);padding:var(--soul-s10) var(--soul-s16);display:flex;align-items:center;gap:var(--soul-s10);font:var(--dsw-font-xs-13,500 13px/18px var(--soul-font));width:max-content;max-width:min(640px,calc(100vw - 48px));animation:soul-toast-in .16s var(--soul-ease)}',
      '.soul-toast button{border:0;background:transparent;color:var(--soul-accent);font-weight:600;cursor:pointer;padding:2px var(--soul-s4)}',
      '.soul-toast button.soul-toast-close{width:20px;height:20px;padding:0;opacity:.7;color:inherit;display:grid;place-items:center;flex:none}',
      '.soul-toast button.soul-toast-close:hover{opacity:1}',
      '.soul-toast button.soul-toast-close svg{width:14px;height:14px}',
      // Right-sidebar inspector (calm, low-noise editorial density)
      '.soul-insp-head{flex:none;min-height:46px;padding:var(--soul-s8) var(--soul-s14);border-bottom:.5px solid var(--soul-line);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8)}',
      '.soul-insp-head-left{display:flex;align-items:center;gap:var(--soul-s8);min-width:0;flex:1}',
      '.soul-insp-head-right{display:flex;align-items:center;gap:var(--soul-s4);flex:none}',
      '.soul-insp-icon-btn{flex:none;width:28px;height:28px;padding:0;border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink3);cursor:pointer;display:grid;place-items:center;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-icon-btn:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-insp-icon-btn svg{width:14px;height:14px}',
      '.soul-insp-ws-chip{flex:1;font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;color:var(--soul-ink2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.soul-insp-wb-btn{flex:none;height:28px;padding:0 var(--soul-s10);border:0;border-radius:var(--soul-r-sm);background:var(--soul-hover);color:var(--soul-ink);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;white-space:nowrap;cursor:pointer;display:inline-flex;align-items:center;gap:var(--soul-s4);transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-wb-btn:hover{background:var(--soul-layer3);color:var(--soul-ink)}',
      '.soul-insp-scroll{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable;padding:var(--soul-s14) var(--soul-s12) 24px;display:flex;flex-direction:column;gap:20px}',
      '.soul-insp-sec{display:flex;flex-direction:column;gap:var(--soul-s6)}',
      '.soul-insp-sec-head{display:flex;align-items:center;justify-content:space-between;padding:0 var(--soul-s4) var(--soul-s4);border-bottom:0;font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-insp-sec-head.toggle{width:100%;border:0;background:transparent;text-align:left;cursor:pointer;transition:color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-sec-head.toggle:hover{color:var(--soul-ink2)}',
      '.soul-insp-sec-left{display:inline-flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-insp-sec-caret{display:inline-flex;align-items:center;transition:transform var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-sec-head.toggle[aria-expanded=true] .soul-insp-sec-caret{transform:rotate(90deg);color:var(--soul-ink2)}',
      '.soul-insp-list{display:flex;flex-direction:column;gap:2px}',
      '.soul-insp-doc{border-bottom:0}',
      '.soul-insp-doc-row{display:flex;align-items:center;gap:var(--soul-s8);padding:7px var(--soul-s8);border-radius:var(--soul-r-sm);transition:background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-doc-row:hover{background:var(--soul-hover)}',
      '.soul-insp-doc-main{flex:1;min-width:0;border:0;padding:0;background:transparent;text-align:left;cursor:pointer;display:flex;align-items:center;gap:var(--soul-s8)}',
      '.soul-insp-doc-main:disabled{cursor:default;opacity:.5}',
      '.soul-insp-chev{flex:none;color:var(--soul-ink3);transition:transform var(--soul-motion) var(--soul-ease);display:inline-flex;align-items:center}',
      '.soul-insp-doc-main[aria-expanded=true] .soul-insp-chev{transform:rotate(90deg);color:var(--soul-ink)}',
      '.soul-insp-doc-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}',
      '.soul-insp-doc-name{font:var(--dsw-font-xs-13,500 13px/18px var(--soul-font));font-weight:500;color:var(--soul-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-insp-doc-sub{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-insp-fresh{flex:none;font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;color:var(--soul-accent);white-space:nowrap}',
      '.soul-insp-doc-stat{display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex:none}',
      '.soul-insp-doc-meta{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.soul-insp-doc-meta.warn{color:var(--soul-warn);font-weight:600}',
      '.soul-insp-bar{width:40px;height:3px;border-radius:999px;corner-shape:round;background:var(--soul-hover);overflow:hidden;display:block}',
      '.soul-insp-bar-fill{display:block;height:100%;border-radius:999px;corner-shape:round;background:var(--soul-ink3);transition:width var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-bar.warn .soul-insp-bar-fill{background:var(--soul-warn)}',
      '.soul-insp-edit-btn{flex:none;width:26px;height:26px;padding:0;border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink3);cursor:pointer;display:grid;place-items:center;opacity:0;transition:opacity var(--soul-motion) var(--soul-ease),background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-doc-row:hover .soul-insp-edit-btn,.soul-insp-edit-btn:focus-visible{opacity:1}',
      '.soul-insp-edit-btn:hover:not(:disabled){background:var(--soul-layer3);color:var(--soul-ink)}',
      '.soul-insp-edit-btn:disabled{opacity:.25;cursor:not-allowed}',
      '.soul-insp-preview{margin:var(--soul-s4) 0 var(--soul-s8);padding:var(--soul-s12) var(--soul-s14);border-radius:var(--soul-r-sm);border:0;background:var(--soul-bg);max-height:240px;overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable}',
      '.soul-insp-change-box{margin-bottom:var(--soul-s10);padding:var(--soul-s8);border-radius:var(--soul-r-xs);background:var(--soul-panel);border:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:var(--soul-s6);min-width:0}',
      '.soul-insp-change-box.reverted{opacity:.65}',
      '.soul-insp-change-head{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s6);font:var(--dsw-font-xxs-12,400 11.5px/16px var(--soul-font));color:var(--soul-ink2);min-width:0}',
      '.soul-insp-change-title{font-weight:500;color:var(--soul-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.soul-insp-change-meta{flex:none;color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-insp-change-foot{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s6);min-width:0}',
      '.soul-insp-change-err{font:var(--dsw-font-xxs-12,400 11px/15px var(--soul-font));color:var(--soul-danger);overflow-wrap:anywhere}',
      '.soul-insp-diff{display:flex;flex-direction:column;gap:2px;max-height:118px;overflow-y:auto;overflow-x:hidden;border-radius:var(--soul-r-xs);background:var(--soul-bg);padding:var(--soul-s4)}',
      '.soul-insp-diff-line{font:var(--dsw-font-xxs-12,400 11.5px/16px var(--soul-font));white-space:pre-wrap;overflow-wrap:anywhere;padding:1px var(--soul-s6);border-radius:var(--soul-r-xs)}',
      '.soul-insp-diff-line.add{color:var(--soul-ok);background:var(--soul-ok-bg)}',
      '.soul-insp-diff-line.del{color:var(--soul-danger);background:var(--soul-danger-bg)}',
      '.soul-insp-diff-more{font:var(--dsw-font-xxs-12,400 11px/15px var(--soul-font));color:var(--soul-ink3);padding:2px var(--soul-s6) 0}',
      '.soul-insp-preview .soul-muse-md-h1{font:var(--dsw-font-s-14,600 14px/20px var(--soul-font));font-weight:600;margin:0 0 var(--soul-s6)}',
      '.soul-insp-preview .soul-muse-md-h2{font:var(--dsw-font-xs-13,600 13px/18px var(--soul-font));font-weight:600;margin:var(--soul-s10) 0 var(--soul-s4);padding-bottom:0;border-bottom:0}',
      '.soul-insp-preview .soul-muse-md-h3{font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;margin:var(--soul-s8) 0 var(--soul-s4)}',
      '.soul-insp-preview .soul-muse-md-p,.soul-insp-preview .soul-muse-md-ul li{font:var(--dsw-font-xxs-12,400 12px/19px var(--soul-font));line-height:1.65;margin-bottom:var(--soul-s6)}',
      '.soul-insp-preview-foot{margin-top:var(--soul-s8);padding-top:var(--soul-s8);border-top:.5px solid var(--soul-line);display:flex;justify-content:flex-end}',
      '.soul-insp-link{border:0;padding:0;background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer;transition:color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-link:hover{color:var(--soul-ink);text-decoration:underline}',
      '.soul-insp-act{border-bottom:0}',
      '.soul-insp-act-btn{width:100%;padding:8px var(--soul-s8);border:0;border-radius:var(--soul-r-sm);background:transparent;text-align:left;cursor:pointer;display:flex;align-items:flex-start;gap:var(--soul-s8);transition:background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-act-btn:hover{background:var(--soul-hover)}',
      '.soul-insp-act-ico{flex:none;width:16px;height:16px;margin-top:2px;color:var(--soul-ink3);display:grid;place-items:center}',
      '.soul-insp-act-ico svg{width:13px;height:13px}',
      '.soul-insp-act-ico.search{color:var(--soul-accent)}',
      '.soul-insp-act-ico.guard{color:var(--soul-danger)}',
      '.soul-insp-act-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.soul-insp-act-title{font:var(--dsw-font-xs-13,500 13px/18px var(--soul-font));font-weight:500;color:var(--soul-ink);line-height:1.45;overflow-wrap:anywhere}',
      '.soul-insp-act-sub{font:var(--dsw-font-xxs-12,400 12px/17px var(--soul-font));color:var(--soul-ink3);line-height:1.45;overflow-wrap:anywhere}',
      '.soul-insp-act-time{flex:none;font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums;white-space:nowrap;margin-top:1px}',
      '.soul-insp-act-tag{flex:none;font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);white-space:nowrap}',
      '.soul-insp-act.reverted .soul-insp-act-title,.soul-insp-act.reverted .soul-insp-act-sub{color:var(--soul-ink3);text-decoration:line-through}',
      '.soul-insp-act-body{padding:var(--soul-s4) var(--soul-s4) var(--soul-s12) 26px;display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-insp-act-field{display:flex;flex-direction:column;gap:var(--soul-s4)}',
      '.soul-insp-act-label{font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-insp-act-pre{margin:0;padding:var(--soul-s8) var(--soul-s10);border-radius:var(--soul-r-sm);border:0;background:var(--soul-bg);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.6;color:var(--soul-ink);white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow-y:auto}',
      '.soul-insp-act-note{font:var(--dsw-font-xxs-12,400 12px/17px var(--soul-font));color:var(--soul-warn);line-height:1.5}',
      '.soul-insp-act-hit{display:flex;flex-direction:column;gap:2px;padding:var(--soul-s6) 0;border-bottom:.5px solid var(--soul-line)}',
      '.soul-insp-act-hit:last-child{border-bottom:0}',
      '.soul-insp-act-hit-meta{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-insp-act-hit-text{font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.55;color:var(--soul-ink);overflow-wrap:anywhere}',
      '.soul-insp-act-foot{display:flex;align-items:center;gap:var(--soul-s12)}',
      '.soul-insp-act-revert{height:24px;padding:0 var(--soul-s8);border:.5px solid var(--soul-line);border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));cursor:pointer;transition:border-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-act-revert:hover:not(:disabled){border-color:var(--soul-danger);color:var(--soul-danger)}',
      '.soul-insp-empty{padding:var(--soul-s10) 0;font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink3);line-height:1.6}',
      '.soul-insp-quick{flex:none;border-top:.5px solid var(--soul-line);background:var(--soul-panel)}',
      '.soul-insp-quick-err{padding:var(--soul-s8) var(--soul-s14) 0;font:var(--dsw-font-xxs-12,400 12px/17px var(--soul-font));line-height:1.5;color:var(--soul-danger)}',
      '.soul-insp-quick-row{padding:var(--soul-s8) var(--soul-s12)}',
      '.soul-insp-quick-bar{display:flex;align-items:center;height:36px;border:.5px solid var(--soul-line);border-radius:var(--soul-r-md);background:var(--soul-layer3);overflow:hidden;transition:border-color var(--soul-motion) var(--soul-ease),background-color var(--soul-motion) var(--soul-ease),box-shadow var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-quick-bar:focus-within{background:var(--soul-panel);border-color:var(--soul-accent);box-shadow:0 0 0 2.5px var(--soul-accent-soft)}',
      '.soul-insp-quick-target{flex:none;height:100%;padding:0 var(--soul-s10);border:0;border-right:.5px solid var(--soul-line);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;white-space:nowrap;cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-quick-target:hover:not(:disabled){background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-insp-quick-target:disabled{color:var(--soul-ink3);cursor:default}',
      '.soul-insp-quick-input{flex:1;min-width:0;height:100%;padding:0 var(--soul-s10);border:0;outline:0;background:transparent;color:var(--soul-ink);font:var(--dsw-font-xs-13,400 13px/18px var(--soul-font))}',
      '.soul-insp-quick-send{flex:none;height:26px;margin-right:5px;padding:0 var(--soul-s10);border:0;border-radius:var(--soul-r-sm);background:var(--soul-btn-fill);color:var(--soul-on-brand);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;white-space:nowrap;cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),opacity var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-quick-send:hover:not(:disabled){background:var(--soul-btn-fill-hover)}',
      '.soul-insp-quick-done{display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap;padding:0 var(--soul-s14) var(--soul-s10);font:var(--dsw-font-xxs-12,400 12px/17px var(--soul-font));line-height:1.5;color:var(--soul-ink2)}',
      '.soul-insp-quick-done-text{flex:1;min-width:0}',
      '.soul-insp-topics-block{padding:var(--soul-s8) var(--soul-s4) 0;display:flex;flex-direction:column;gap:var(--soul-s6)}',
      '.soul-insp-topics-lbl{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-insp-topics-row{display:flex;flex-wrap:wrap;gap:var(--soul-s6)}',
      '.soul-insp-topic-btn{height:24px;padding:0 var(--soul-s8);border:0;border-radius:var(--soul-r-sm);background:var(--soul-hover);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-topic-btn:hover{background:var(--soul-accent-soft);color:var(--soul-accent)}',
      '.soul-insp-tidy-btn{height:24px;padding:0 var(--soul-s8);border:0;border-radius:var(--soul-r-sm);background:var(--soul-warn-bg);color:var(--soul-warn);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:opacity var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-tidy-btn:hover{opacity:.85}',
      '.soul-insp-act-ico.consolidate{color:var(--soul-accent)}',
      // Quotes time window & engineering digests
      '.soul-raws-status-toggle{flex:none;height:28px;padding:0 var(--soul-s8);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));cursor:pointer;display:inline-flex;align-items:center;justify-content:space-between;gap:var(--soul-s6);white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease),border-color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-status-toggle:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-status-toggle.active{border-color:var(--soul-line2);color:var(--soul-ink);font-weight:600}',
      '.soul-digest-ents{display:flex;flex-wrap:wrap;gap:var(--soul-s6)}',
      '.soul-ent-btn{height:26px;padding:0 var(--soul-s10);border:0;border-radius:var(--soul-r-sm);background:var(--soul-bg);color:var(--soul-ink2);font-family:var(--soul-code);font-size:12px;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-ent-btn:hover{background:var(--soul-accent-soft);color:var(--soul-accent)}',
      '.soul-ent-rel{font-family:var(--soul-font);color:var(--soul-ink3);font-size:12px}',
      // Bi-Temporal Fact Timeline (2-column matching workbench grammar)
      '.soul-tl-split{flex:1;min-height:0;height:100%;display:grid;grid-template-columns:minmax(320px,388px) minmax(0,1fr);background:var(--soul-bg)}',
      '.soul-tl-pane{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-bg);border-right:.5px solid var(--soul-line)}',
      '.soul-tl-head{flex:none;padding:var(--soul-s12) var(--soul-s14);border-bottom:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-tl-head .soul-seg{width:100%}',
      '.soul-tl-top-row{display:flex;align-items:center;gap:var(--soul-s8)}',
      '.soul-tl-top-row .soul-raws-search{flex:1;min-width:0}',
      '.soul-tl-top-row .soul-btn{flex:none;height:32px}',
      '.soul-tl-item{position:relative;width:100%;padding:11px var(--soul-s12);border:0;border-radius:var(--soul-r-sm);background:transparent;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:4px;transition:background-color var(--soul-motion) var(--soul-ease),box-shadow var(--soul-motion) var(--soul-ease)}',
      '.soul-tl-item:hover{background:var(--soul-hover)}',
      '.soul-tl-item.active{background:var(--soul-panel);box-shadow:var(--soul-elev-soft)}',
      '.soul-tl-item.active::before{content:"";position:absolute;left:0;top:11px;bottom:11px;width:2.5px;border-radius:999px;corner-shape:round;background:var(--soul-accent)}',
      '.soul-tl-item.superseded .soul-tl-obj{color:var(--soul-ink3)}',
      '.soul-tl-item-top{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);min-width:0}',
      '.soul-tl-subj{font:var(--dsw-font-xs-13,600 13px/18px var(--soul-font));font-weight:600;color:var(--soul-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.soul-tl-meta{display:inline-flex;align-items:center;gap:var(--soul-s6);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums;flex:none}',
      '.soul-tl-pin-ico{color:var(--soul-accent);display:inline-flex;align-items:center}',
      '.soul-tl-obj{font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));line-height:1.55;color:var(--soul-ink2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}',
      '.soul-tl-item.active .soul-tl-obj{color:var(--soul-ink)}',
      '.soul-tl-detail{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-panel)}',
      '.soul-tl-detail-head{flex:none;min-height:56px;padding:var(--soul-s12) 28px;border-bottom:.5px solid var(--soul-line);display:flex;align-items:flex-start;justify-content:space-between;gap:var(--soul-s14);flex-wrap:nowrap}',
      '.soul-tl-detail-copy{flex:1;min-width:0}',
      '.soul-tl-detail-title{margin:0;font:var(--dsw-font-base-16,600 16px/22px var(--soul-font));font-weight:600;letter-spacing:-.015em;color:var(--soul-ink);overflow-wrap:anywhere}',
      '.soul-tl-detail-sub{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);margin-top:2px}',
      '.soul-tl-detail-acts{display:flex;align-items:center;gap:var(--soul-s6);flex:none;flex-wrap:nowrap}',
      '.soul-tl-revise{flex:none;padding:var(--soul-s12) 28px;border-bottom:.5px solid var(--soul-line);background:var(--soul-bg);display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap}',
      '.soul-tl-revise input{flex:1;min-width:200px;height:32px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink);font:var(--dsw-font-xs-13,400 13px/18px var(--soul-font))}',
      '.soul-tl-revise input:focus{border-color:var(--soul-accent)}',
      '.soul-tl-body{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:32px 40px 72px;display:flex;flex-direction:column;align-items:center}',
      '.soul-tl-sheet{width:100%;max-width:680px;display:flex;flex-direction:column;gap:32px}',
      '.soul-tl-sec{display:flex;flex-direction:column;gap:var(--soul-s14)}',
      '.soul-tl-sec-title{margin:0;font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink3);padding-bottom:var(--soul-s8);border-bottom:.5px solid var(--soul-line)}',
      '.soul-tl-rail{display:flex;flex-direction:column}',
      '.soul-tl-node{position:relative;display:grid;grid-template-columns:18px minmax(0,1fr);gap:var(--soul-s12);padding:0 0 22px}',
      '.soul-tl-node:last-child{padding-bottom:0}',
      '.soul-tl-node:not(:last-child)::before{content:"";position:absolute;left:4px;top:16px;bottom:2px;width:1px;background:var(--soul-line2)}',
      '.soul-tl-dot{width:9px;height:9px;margin-top:5px;border-radius:50%;corner-shape:round;border:1.5px solid var(--soul-ink3);background:var(--soul-panel);position:relative;z-index:1}',
      '.soul-tl-node.active .soul-tl-dot{border-color:var(--soul-accent);background:var(--soul-accent);box-shadow:0 0 0 3.5px var(--soul-accent-soft)}',
      '.soul-tl-node-main{min-width:0;display:flex;flex-direction:column;gap:6px}',
      '.soul-tl-node-head{display:flex;align-items:baseline;gap:var(--soul-s4) var(--soul-s10);flex-wrap:wrap;font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-tl-node-state{white-space:nowrap;font-weight:500}',
      '.soul-tl-node-time{color:var(--soul-ink3)}',
      '.soul-tl-node.active .soul-tl-node-state{color:var(--soul-accent);font-weight:600}',
      '.soul-tl-node-val{font:var(--dsw-font-s-14,400 14px/24px var(--soul-font));color:var(--soul-ink);line-height:1.75;overflow-wrap:anywhere}',
      '.soul-tl-node:not(.active) .soul-tl-node-val{color:var(--soul-ink2)}',
      '.soul-tl-src-row{padding:var(--soul-s10) 0;border-bottom:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:4px}',
      '.soul-tl-src-row:last-child{border-bottom:0}',
      '.soul-tl-src-meta{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-tl-src-text{font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));color:var(--soul-ink2);line-height:1.6;overflow-wrap:anywhere}',
      // Command Palette (Ctrl+K, Spec 5.5 glass surface + Spec 12 keycap)
      '.soul-cmdk-btn{height:28px;padding:0 6px 0 var(--soul-s10);border:0;border-radius:var(--soul-r-sm);background:var(--soul-hover);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));line-height:1;display:inline-flex;align-items:center;gap:var(--soul-s8);cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-cmdk-btn:hover{background:var(--soul-layer3);color:var(--soul-ink)}',
      '.soul-cmdk-btn svg{width:13px;height:13px;color:var(--soul-ink3);flex:none}',
      '.soul-cmdk-lbl{display:inline-flex;align-items:center;line-height:1}',
      '.soul-kbd{display:inline-flex;align-items:center;justify-content:center;height:18px;padding:1px 6px 0;border-radius:var(--soul-r-xs);background:var(--dsw-alias-tooltip-key-bg,rgba(38,49,72,.06));font-family:var(--soul-code);font-size:11px;color:var(--soul-ink3);line-height:1}',
      '.soul-cmdk-root{position:fixed;inset:0;z-index:1000;background:var(--dsw-alias-bg-mask-1,#0000003d);display:flex;align-items:flex-start;justify-content:center;padding:12vh var(--soul-s24) var(--soul-s24);animation:soul-fade .16s var(--soul-ease)}',
      '.soul-cmdk{width:min(560px,100%);max-height:min(70vh,calc(100dvh - 120px));display:flex;flex-direction:column;overflow:hidden;border:0;border-radius:var(--soul-r-lg);background:var(--dsw-menu-surface-fill,#fcfdfeb3);backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));box-shadow:var(--soul-shadow);animation:soul-modal-in .16s var(--soul-ease)}',
      '.soul-cmdk:focus{outline:none}',
      '.soul-cmdk-head{flex:none;display:flex;align-items:center;gap:var(--soul-s10);padding:var(--soul-s12) var(--soul-s16);border-bottom:.5px solid var(--soul-line);color:var(--soul-ink3)}',
      '.soul-cmdk-head svg{width:15px;height:15px;flex:none}',
      '.soul-cmdk-head input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:var(--soul-ink);font:var(--dsw-font-s-14,400 14px/20px var(--soul-font))}',
      '.soul-cmdk-head input::placeholder{color:var(--soul-ink3)}',
      '.soul-cmdk-list{flex:1 1 auto;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:var(--soul-s6)}',
      '.soul-cmdk-group{padding:var(--soul-s8) var(--soul-s10) 4px;font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink3)}',
      '.soul-cmdk-item{width:100%;min-height:34px;padding:6px var(--soul-s10);border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink);font:var(--dsw-font-xs-13,400 13px/18px var(--soul-font));text-align:left;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s10);transition:background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-cmdk-item:hover,.soul-cmdk-item.active{background:var(--soul-hover)}',
      '.soul-cmdk-item-sub{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);white-space:nowrap;flex:none}',
      '.soul-cmdk-empty{padding:var(--soul-s24);text-align:center;font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-check-row{display:inline-flex;align-items:center;gap:var(--soul-s8);font:var(--dsw-font-xs-13,400 13px/18px var(--soul-font));color:var(--soul-ink2);cursor:pointer}',
      // Phase 3 UI additions — session modes, recalled card, reminders
      '.soul-insp-session{flex:none;padding:var(--soul-s10) var(--soul-s14);border-bottom:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:6px}',
      '.soul-insp-session-lbl{font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;color:var(--soul-ink3)}',
      '.soul-insp-session-legend{font-size:11px;line-height:1.45;color:var(--soul-ink3);opacity:.82}',
      '.soul-insp-session .soul-seg{width:100%}',
      '.soul-insp-session .soul-seg-btn{font-size:11.5px;padding:0 4px}',
      '.soul-insp-global-confirm{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);flex-wrap:wrap;padding:var(--soul-s8) var(--soul-s14);background:var(--soul-warn-bg);border-bottom:.5px solid var(--soul-line)}',
      '.soul-insp-global-confirm-text{flex:1;min-width:180px;font:var(--dsw-font-xxs-12,400 12px/17px var(--soul-font));line-height:1.5;color:var(--soul-warn)}',
      '.soul-insp-global-confirm-actions{display:flex;align-items:center;gap:var(--soul-s6);flex:none}',
      '.soul-insp-confirm-btn{height:24px;padding:0 var(--soul-s8);border:.5px solid var(--soul-line);border-radius:var(--soul-r-xs);background:var(--soul-panel);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));cursor:pointer;white-space:nowrap}',
      '.soul-insp-confirm-btn.danger{color:var(--soul-danger);border-color:var(--soul-danger-line)}',
      '.soul-insp-notice{padding:var(--soul-s6) var(--soul-s14);font:var(--dsw-font-xxs-12,400 12px/17px var(--soul-font));line-height:1.5;color:var(--soul-ink2);background:var(--soul-hover);border-bottom:.5px solid var(--soul-line)}',
      '.soul-insp-recall-status{display:flex;align-items:center;gap:var(--soul-s8);padding:0 var(--soul-s4) var(--soul-s4);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-insp-recall-list{display:flex;flex-direction:column;gap:3px}',
      '.soul-insp-recall-item{display:flex;flex-direction:column;gap:2px;padding:6px var(--soul-s10);border:0;border-radius:var(--soul-r-sm);background:var(--soul-bg);transition:background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-recall-item.retired{opacity:.52}',
      '.soul-insp-recall-top{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s6);min-height:20px}',
      '.soul-insp-recall-actions{display:flex;align-items:center;gap:2px;flex:none;opacity:0;transition:opacity var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-recall-item:hover .soul-insp-recall-actions,.soul-insp-recall-item:focus-within .soul-insp-recall-actions,.soul-insp-recall-item.retired .soul-insp-recall-actions{opacity:1}',
      '.soul-insp-recall-meta{display:flex;align-items:center;gap:var(--soul-s6);min-width:0;flex:1;overflow:hidden}',
      '.soul-insp-recall-kind{font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-accent);background:transparent;padding:0;white-space:nowrap;flex:none}',
      '.soul-insp-recall-extra{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}',
      '.soul-insp-recall-text{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font:var(--dsw-font-xxs-12,400 12px/17px var(--soul-font));line-height:1.45;color:var(--soul-ink);overflow-wrap:anywhere}',
      '.soul-insp-recall-reason{font-size:11px;line-height:1.35;color:var(--soul-ink3);min-width:0;overflow-wrap:anywhere}',
      '.soul-insp-recall-btn{flex:none;height:20px;padding:0 5px;border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);font-size:11px;font-weight:500;line-height:16px;cursor:pointer;white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-recall-btn:hover:not(:disabled){color:var(--soul-warn);background:var(--soul-warn-bg)}',
      '.soul-insp-recall-mute-btn{flex:none;height:20px;padding:0 5px;border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);font-size:11px;font-weight:400;line-height:16px;cursor:pointer;white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-recall-mute-btn:hover:not(:disabled){color:var(--soul-accent);background:var(--soul-accent-soft)}',
      '.soul-insp-recall-tag{flex:none;font-size:11px;line-height:16px;color:var(--soul-ink3);white-space:nowrap}',
      '.soul-reminders{flex:none;display:flex;flex-direction:column;gap:var(--soul-s6);padding:var(--soul-s8) var(--soul-s24);background:var(--soul-warn-bg);border-bottom:.5px solid var(--soul-line)}',
      '.soul-reminder{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);flex-wrap:wrap;font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-warn)}',
      '.soul-reminder-msg{flex:1;min-width:180px;line-height:1.5}',
      '.soul-reminder-btn{flex:none;height:26px;padding:0 var(--soul-s10);border:0;border-radius:var(--soul-r-sm);background:var(--soul-panel);box-shadow:var(--soul-elev-soft);color:var(--soul-ink);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-reminder-btn:hover{background:var(--soul-hover)}',
      // Quotes inline metadata (typographic, zero repetitive grey pill clutter)
      '.soul-raws-item.retired{opacity:.66}',
      '.soul-raws-retired-tag{font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;color:var(--soul-warn);white-space:nowrap}',
      '.soul-raws-retired-tag::before{content:"·";margin-right:6px;color:var(--soul-ink3);font-weight:400}',
      '.soul-raws-match-tag{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-accent);white-space:nowrap}',
      '.soul-raws-match-tag::before{content:"·";margin-right:6px;color:var(--soul-ink3)}',
      '.soul-raws-project-tag{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);white-space:nowrap;max-width:130px;overflow:hidden;text-overflow:ellipsis}',
      '.soul-raws-project-tag::before{content:"·";margin-right:6px;opacity:.6}',
      '.soul-raws-session{font-variant-numeric:tabular-nums;word-break:break-all;font-family:var(--soul-code);font-size:12px}',
      '.soul-promo-preview{padding:var(--soul-s10) var(--soul-s12);border:0;border-radius:var(--soul-r-sm);background:var(--soul-bg);font:var(--dsw-font-xxs-12,400 12px/19px var(--soul-font));line-height:1.6;color:var(--soul-ink2);max-height:120px;overflow-y:auto;overflow-wrap:anywhere;white-space:pre-wrap}',
      '.soul-promo-row{display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap}',
      // Digests flattened list rows (zero nested card-in-card cages)
      '.soul-digest-card{width:100%;padding:0;border:0;border-radius:0;background:transparent;display:flex;flex-direction:column;gap:5px}',
      '.soul-digest-card.active{border-color:transparent;box-shadow:none}',
      '.soul-raws-item.soul-digest-item{padding:11px var(--soul-s12)}',
      '.soul-digest-proj{display:inline-flex;align-items:center;gap:4px;max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-accent)}',
      '.soul-digest-task{margin:0;font:var(--dsw-font-xs-13,600 13px/19px var(--soul-font));font-weight:600;color:var(--soul-ink);line-height:1.45;overflow-wrap:anywhere}',
      '.soul-raws-article .soul-digest-task{font:var(--dsw-font-l-20,600 18px/26px var(--soul-font));letter-spacing:-.02em}',
      '.soul-digest-snippet{font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.55;color:var(--soul-ink2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}',
      '.soul-digest-badges{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:wrap}',
      '.soul-digest-badge{font:var(--dsw-font-xxs-12,500 11.5px/16px var(--soul-font));border-radius:var(--soul-r-xs);padding:1px 6px;background:var(--soul-hover);color:var(--soul-ink2);white-space:nowrap}',
      '.soul-digest-badge.ok{color:var(--soul-ok);background:var(--soul-ok-bg)}',
      '.soul-digest-badge.fail{color:var(--soul-danger);background:var(--soul-danger-bg)}',
      '.soul-digest-badge.warn{color:var(--soul-warn);background:var(--soul-warn-bg)}',
      '.soul-digest-meta-line{display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap;font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-digest-section{padding:var(--soul-s14) var(--soul-s16);border:0;border-radius:var(--soul-r-md);background:var(--soul-bg);display:flex;flex-direction:column;gap:var(--soul-s10)}',
      '.soul-digest-section-title{margin:0;font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink2)}',
      '.soul-digest-turns{display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-digest-turn{width:100%;padding:10px var(--soul-s12);border:0;border-radius:var(--soul-r-sm);background:var(--soul-bg);text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:4px;transition:background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-digest-section .soul-digest-turn{background:var(--soul-panel)}',
      '.soul-digest-turn:hover{background:var(--soul-hover)}',
      '.soul-digest-turn.user{border-left:2px solid var(--soul-accent)}',
      '.soul-digest-turn-role{font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink2)}',
      '.soul-digest-turn-text{font:var(--dsw-font-xs-13,400 13px/21px var(--soul-font));line-height:1.65;color:var(--soul-ink);overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}',
      '.soul-quote-card{cursor:default}',
      '.soul-quote-card:hover{background:var(--soul-bg)}',
      '.soul-quote-card-head{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);width:100%}',
      '.soul-quote-card-meta{display:inline-flex;align-items:center;gap:var(--soul-s8);min-width:0}',
      '.soul-quote-card-time{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-quote-clamped{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}',
      '.soul-quote-open{display:block;-webkit-line-clamp:unset;overflow:visible}',
      '.soul-quote-line{margin:0 0 6px}',
      '.soul-quote-line:last-child{margin-bottom:0}',
      '.soul-quote-heading{font-weight:600;color:var(--soul-ink);margin:0 0 8px}',
      '.soul-quote-code-lang{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);margin:4px 0 0}',
      '.soul-quote-code-line{white-space:pre-wrap;font-family:var(--soul-code);font-size:12px;line-height:1.58;color:var(--soul-ink2)}',
      '.soul-quote-toggle{align-self:flex-start;margin-top:4px;padding:0;border:0;background:transparent;color:var(--soul-accent);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));font-weight:500;cursor:pointer}',
      '.soul-quote-toggle:hover{text-decoration:underline}',
      '.soul-digest-cmd-row{display:flex;align-items:flex-start;gap:var(--soul-s8);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.55;color:var(--soul-ink2);overflow-wrap:anywhere}',
      '.soul-digest-cmd-ok{color:var(--soul-ok);flex:none;font-weight:600}',
      '.soul-digest-cmd-fail{color:var(--soul-danger);flex:none;font-weight:600}',
      '.soul-digest-actions{display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap}',
      '.soul-digest-err-box{padding:var(--soul-s8) var(--soul-s12);border:.5px solid var(--soul-danger-line);border-radius:var(--soul-r-sm);background:var(--soul-danger-bg);color:var(--soul-danger);font:var(--dsw-font-xxs-12,400 12px/19px var(--soul-font));line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}',
      // Timeline humanized additions (harmonized dropdowns, zero blue pill clutter, semantic diffs)
      '.soul-tl-filter-row{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:nowrap;min-width:0}',
      '.soul-tl-dd{flex:1;min-width:0;position:relative}',
      '.soul-tl-dd.month{flex:none;position:relative}',
      '.soul-tl-dd.month .soul-tl-dd-trigger{width:auto}',
      '.soul-tl-dd-trigger{height:28px;width:100%;min-width:0;padding:0 var(--soul-s8);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s6);transition:background-color var(--soul-motion) var(--soul-ease),border-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-tl-dd-trigger:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-tl-dd-trigger:focus-visible{outline:none;border-color:var(--soul-accent);box-shadow:0 0 0 2px var(--soul-accent-soft)}',
      '.soul-tl-dd-value{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}',
      '.soul-tl-dd-arrow{flex:none;display:inline-flex;align-items:center;justify-content:center;color:var(--soul-ink3);transition:transform var(--soul-motion) var(--soul-ease)}',
      '.soul-tl-dd-arrow.open svg{transform:rotate(180deg)}',
      '.soul-tl-dd-menu{position:absolute;top:calc(100% + 4px);left:0;min-width:100%;max-width:260px;max-height:260px;overflow-y:auto;scrollbar-gutter:stable;z-index:100;padding:var(--soul-s4);border:0;border-radius:var(--soul-r-md);background:var(--dsw-menu-surface-fill,#fcfdfeb3);backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));box-shadow:var(--soul-shadow);display:flex;flex-direction:column;gap:2px}',
      '.soul-tl-dd.month .soul-tl-dd-menu,.soul-tl-dd-menu.align-right{left:auto;right:0;min-width:144px}',
      '.soul-tl-more-btn{padding:0 var(--soul-s8);min-width:28px;justify-content:center;font-size:15px;line-height:1}',
      '.soul-tl-dd-item{width:100%;height:28px;padding:0 var(--soul-s8);border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:left;display:flex;align-items:center;gap:var(--soul-s6);flex:none;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-tl-dd-item:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-tl-dd-item.active{background:var(--soul-panel);color:var(--soul-ink);font-weight:600}',
      '.soul-tl-dd-item-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-tl-dd-check{flex:none;display:inline-flex;align-items:center;justify-content:center;color:var(--soul-accent)}',
      '.soul-tl-dd-sep{height:.5px;margin:var(--soul-s4) 0;background:var(--soul-line);flex:none}',
      '.soul-tl-chip{height:26px;padding:0 var(--soul-s8);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));cursor:pointer;white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease),border-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-tl-chip:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-tl-chip.active{background:var(--soul-accent-soft);color:var(--soul-accent);font-weight:600;border-color:transparent}',
      '.soul-tl-filter-row .soul-tl-chip{flex:none;height:28px}',
      '.soul-tl-item-meta{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:wrap;font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-tl-ws-tag{color:var(--soul-ink3);font-weight:500;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-tl-ver-pill{color:var(--soul-accent);background:transparent;padding:0;font-weight:500;white-space:nowrap}',
      '.soul-tl-ver-pill::before{content:"·";margin-right:6px;color:var(--soul-ink3);font-weight:400}',
      '.soul-tl-ver-stale{color:var(--soul-warn);background:transparent;padding:0;font-weight:500;white-space:nowrap}',
      '.soul-tl-ver-stale::before{content:"·";margin-right:6px;color:var(--soul-ink3);font-weight:400}',
      '.soul-tl-revise textarea{flex:1;min-width:220px;min-height:72px;padding:var(--soul-s8) var(--soul-s10);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink);font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));line-height:1.6;resize:vertical}',
      '.soul-tl-revise textarea:focus{border-color:var(--soul-accent)}',
      '.soul-tl-revise-acts{display:flex;align-items:center;gap:var(--soul-s8);flex:none}',
      '.soul-tl-fact-md{font:var(--dsw-font-s-14,400 14px/24px var(--soul-font));line-height:1.78;color:var(--soul-ink);overflow-wrap:anywhere;white-space:pre-wrap}',
      '.soul-tl-diff-add{color:var(--soul-ok);background:var(--soul-ok-bg);border-radius:var(--soul-r-xs);padding:1px 4px}',
      '.soul-tl-diff-del{color:var(--soul-danger);background:var(--soul-danger-bg);text-decoration:line-through;border-radius:var(--soul-r-xs);padding:1px 4px;font-size:12.5px;opacity:.9}',
      '.soul-tl-node-val .soul-tl-fact-md{font-size:inherit}',
      '.soul-tl-hist-more{align-self:flex-start;height:28px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-tl-hist-more:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-tl-node-note{margin-top:var(--soul-s4);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-tl-audit{margin-top:var(--soul-s8);display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-tl-audit-list{display:flex;flex-direction:column;gap:var(--soul-s8);padding:var(--soul-s10) var(--soul-s12);border:0;border-radius:var(--soul-r-sm);background:var(--soul-bg)}',
      '.soul-tl-audit-row{display:flex;flex-direction:column;gap:2px}',
      '.soul-tl-audit-time{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-tl-audit-val{font:var(--dsw-font-xs-13,400 13px/20px var(--soul-font));color:var(--soul-ink2);line-height:1.55;overflow-wrap:anywhere}',
      '.soul-tl-src-row.clickable{cursor:pointer}',
      '.soul-tl-rel-pill{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-tl-release-tag{font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));color:var(--soul-warn)}',
      // Modal extras for fact modal, promote modal and filters
      '.soul-form-chips{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:wrap}',
      '.soul-form-chip{height:28px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-bg);color:var(--soul-ink2);font:var(--dsw-font-xxs-12,500 12px/16px var(--soul-font));cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),border-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-form-chip:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-form-chip.active{background:var(--soul-accent-soft);color:var(--soul-accent);border-color:var(--soul-accent);font-weight:600}',
      '.soul-form-suggest{display:flex;flex-direction:column;gap:2px;max-height:150px;overflow-y:auto}',
      '.soul-form-suggest-row{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);padding:5px var(--soul-s8);border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));text-align:left;cursor:pointer}',
      '.soul-form-suggest-row:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-form-note{font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.55;color:var(--soul-ink3)}',
      '.soul-form-update-note{padding:var(--soul-s8) var(--soul-s12);border-radius:var(--soul-r-sm);background:var(--soul-warn-bg);color:var(--soul-warn);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.55}',
      '.soul-form-textarea.tall{min-height:140px}',
      // Consolidation preview extras
      '.soul-cons-item{padding:var(--soul-s10) var(--soul-s12);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-panel);display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-cons-item.conflict{border-color:var(--soul-warn)}',
      '.soul-cons-item-head{display:flex;align-items:flex-start;gap:var(--soul-s8)}',
      '.soul-cons-item-head input{margin-top:3px;flex:none}',
      '.soul-cons-item-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}',
      '.soul-cons-kind{display:inline-flex;align-items:center;font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;border-radius:var(--soul-r-xs);padding:1px 6px;white-space:nowrap}',
      '.soul-cons-kind.duplicate{color:var(--soul-ok);background:var(--soul-ok-bg)}',
      '.soul-cons-kind.conflict{color:var(--soul-warn);background:var(--soul-warn-bg)}',
      '.soul-cons-item-meta{font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink3);line-height:1.5;overflow-wrap:anywhere}',
      '.soul-cons-compare{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--soul-s8)}',
      '.soul-cons-col{min-width:0;padding:var(--soul-s8) var(--soul-s10);border-radius:var(--soul-r-xs);background:var(--soul-bg);display:flex;flex-direction:column;gap:3px}',
      '.soul-cons-col-lbl{font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink3)}',
      '.soul-cons-col-body{font:var(--dsw-font-xxs-12,400 12px/19px var(--soul-font));line-height:1.6;color:var(--soul-ink);overflow-wrap:anywhere;white-space:pre-wrap}',
      '.soul-cons-col.old .soul-cons-col-body{color:var(--soul-ink3);text-decoration:line-through}',
      '.soul-cons-protected{padding:var(--soul-s10) var(--soul-s12);border-radius:var(--soul-r-sm);background:var(--soul-bg);display:flex;flex-direction:column;gap:var(--soul-s6);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink2);line-height:1.6}',
      '.soul-cons-protected-chips{display:flex;align-items:center;gap:var(--soul-s4);flex-wrap:wrap}',
      '.soul-cons-protected-chip{padding:1px 6px;border-radius:var(--soul-r-xs);background:var(--soul-panel);color:var(--soul-ink3)}',
      '.soul-cons-move-row{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s10);padding:var(--soul-s8) 0;border-bottom:.5px solid var(--soul-line);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink2);line-height:1.55}',
      '.soul-cons-snapshot-row{display:flex;flex-direction:column;gap:6px;padding:var(--soul-s8) 0;border-bottom:.5px solid var(--soul-line);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink2)}',
      '.soul-cons-snapshot-main{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--soul-s8)}',
      '.soul-cons-snapshot-copy{min-width:0;flex:1;overflow-wrap:anywhere;display:flex;flex-direction:column;gap:2px}',
      '.soul-cons-snapshot-top{color:var(--soul-ink2);font-variant-numeric:tabular-nums}',
      '.soul-cons-snapshot-kind{color:var(--soul-ink);font-weight:600;white-space:nowrap}',
      '.soul-cons-snapshot-note{color:var(--soul-ink3);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));overflow-wrap:anywhere}',
      '.soul-cons-snapshot-acts{flex:none;display:inline-flex;align-items:center;gap:var(--soul-s6);flex-wrap:wrap}',
      '.soul-snap-list{display:flex;flex-direction:column}',
      '.soul-snap-diff{background:var(--soul-bg);border-radius:var(--soul-r-sm);padding:var(--soul-s10) var(--soul-s12);display:flex;flex-direction:column;gap:var(--soul-s6);font-family:var(--soul-font);font-size:12px;line-height:18px;color:var(--soul-ink2)}',
      '.soul-snap-diff-head{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);flex-wrap:wrap}',
      '.soul-snap-diff-title{font-weight:600;color:var(--soul-ink)}',
      '.soul-snap-diff-dir{color:var(--soul-ink3);font-size:11.5px}',
      '.soul-snap-diff-legend{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:wrap;font-size:11.5px}',
      '.soul-snap-diff-swatch{display:inline-flex;align-items:center;padding:1px 6px;border-radius:var(--soul-r-xs);font-variant-numeric:tabular-nums}',
      '.soul-snap-diff-swatch.del{color:var(--soul-danger);background:var(--soul-danger-bg)}',
      '.soul-snap-diff-swatch.add{color:var(--soul-ok);background:var(--soul-ok-bg)}',
      '.soul-snap-diff-note{color:var(--soul-ink3);font-size:12px;line-height:1.5}',
      '.soul-snap-diff-warn{color:var(--soul-warn);font-size:12px;line-height:1.5}',
      '.soul-snap-diff-file{display:flex;flex-direction:column;gap:4px;padding-top:6px;border-top:.5px solid var(--soul-line)}',
      '.soul-snap-diff-file-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--soul-ink)}',
      '.soul-snap-diff-file-btn{width:100%;border:0;background:transparent;padding:3px 4px;margin:0 -4px;border-radius:var(--soul-r-xs);display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;cursor:pointer;font:inherit;font-size:12px;color:var(--soul-ink);transition:background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-snap-diff-file-btn:hover{background:var(--soul-hover)}',
      '.soul-snap-diff-file-title{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow-wrap:anywhere}',
      '.soul-snap-diff-file-caret{flex:none;width:12px;text-align:center;color:var(--soul-ink3);font-size:10px}',
      '.soul-snap-diff-file-status{font-weight:600;color:var(--soul-ink)}',
      '.soul-snap-diff-file-stats{display:inline-flex;align-items:center;gap:6px;font-family:var(--soul-code);font-size:12px;font-variant-numeric:tabular-nums;flex:none}',
      '.soul-snap-diff-stat-add{color:var(--soul-ok)}',
      '.soul-snap-diff-stat-del{color:var(--soul-danger)}',
      '.soul-snap-diff-scroll{max-height:240px;overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable;overscroll-behavior:contain;border-radius:var(--soul-r-xs);background:var(--soul-panel);font-family:var(--soul-code);font-size:12px;line-height:19px}',
      '.soul-snap-diff-hunk{padding:2px 8px;color:var(--soul-ink3);background:var(--soul-bg);white-space:pre-wrap;overflow-wrap:anywhere}',
      '.soul-snap-diff-line{display:flex;width:100%;align-items:flex-start}',
      '.soul-snap-diff-line.add{color:var(--soul-ok);background:var(--soul-ok-bg)}',
      '.soul-snap-diff-line.del{color:var(--soul-danger);background:var(--soul-danger-bg)}',
      '.soul-snap-diff-line.ctx{color:var(--soul-ink2)}',
      '.soul-snap-diff-gutter{flex:none;width:20px;text-align:center;user-select:none}',
      '.soul-snap-diff-ln{flex:none;width:34px;text-align:right;padding-right:8px;color:var(--soul-ink3);user-select:none;font-variant-numeric:tabular-nums}',
      '.soul-snap-diff-text{flex:1;min-width:0;padding-right:10px;white-space:pre-wrap;overflow-wrap:anywhere}',
      '.soul-snap-diff-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:4px;border-top:.5px solid var(--soul-line)}',
      '.soul-cons-applied{padding:var(--soul-s12) var(--soul-s14);border-radius:var(--soul-r-md);background:var(--soul-accent-soft);color:var(--soul-ink);font:var(--dsw-font-xs-13,400 13px/21px var(--soul-font));line-height:1.7;display:flex;flex-direction:column;gap:var(--soul-s6)}',
      '.soul-cons-applied-code{font-family:var(--soul-code);font-size:12px;color:var(--soul-ink2);overflow-wrap:anywhere}',
      // Settings redesign extras (refined disclosure bar, clean health metrics, Dream)
      '.soul-set-subsec{display:flex;flex-direction:column}',
      '.soul-set-subsec-title{margin:var(--soul-s14) 0 var(--soul-s4);font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink3)}',
      '.soul-set-advanced-toggle{width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;border:0;border-radius:var(--soul-r-md);padding:var(--soul-s12) var(--soul-s14);background:var(--soul-bg);cursor:pointer;color:var(--soul-ink2);text-align:left;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-set-advanced-toggle:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-set-advanced-toggle .soul-wb-sec-title{margin:0;color:inherit}',
      '.soul-set-advanced{display:flex;flex-direction:column;gap:28px;padding-top:var(--soul-s4)}',
      '.soul-set-health-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--soul-s10);padding:var(--soul-s8) 0 var(--soul-s12)}',
      '.soul-set-health-item{padding:var(--soul-s12) var(--soul-s14);border:0;border-radius:var(--soul-r-md);background:var(--soul-bg);display:flex;flex-direction:column;gap:4px}',
      '.soul-set-health-lbl{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-set-health-val{font:var(--dsw-font-s-14,600 14px/20px var(--soul-font));font-weight:600;color:var(--soul-ink);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}',
      '.soul-set-health-val.ok{color:var(--soul-ok)}',
      '.soul-set-health-val.warn{color:var(--soul-warn)}',
      '.soul-topic-health{margin-top:var(--soul-s4);margin-bottom:var(--soul-s8);padding:var(--soul-s12) var(--soul-s14);border:0;border-radius:var(--soul-r-md);background:var(--soul-bg);display:flex;flex-direction:column;gap:6px}',
      '.soul-topic-health-title{font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;color:var(--soul-ink2)}',
      '.soul-topic-health-list{margin:0;padding-left:var(--soul-s16);display:flex;flex-direction:column;gap:4px;font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.55;color:var(--soul-ink2);overflow-wrap:anywhere}',
      '.soul-topic-health-clean{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-topic-health-more{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-set-actions{display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap}',
      '.soul-set-notice{margin-top:var(--soul-s8);padding:var(--soul-s10) var(--soul-s14);border:0;border-radius:var(--soul-r-sm);background:var(--soul-bg);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.6;color:var(--soul-ink2);overflow-wrap:anywhere}',
      '.soul-set-notice code{font-family:var(--soul-code);font-size:12px;color:var(--soul-ink)}',
      '.soul-set-details{margin-top:var(--soul-s8);font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3)}',
      '.soul-set-details summary{cursor:pointer;padding:4px 0;color:var(--soul-ink3);transition:color var(--soul-motion) var(--soul-ease)}',
      '.soul-set-details summary:hover{color:var(--soul-ink2)}',
      '.soul-set-policy{padding:var(--soul-s10) var(--soul-s14);border-radius:var(--soul-r-sm);background:var(--soul-bg);border:0;font:var(--dsw-font-xxs-12,400 12px/19px var(--soul-font));line-height:1.65;color:var(--soul-ink2)}',
      '.soul-set-dir-row{display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap}',
      '.soul-dream-actions{display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap;margin-top:var(--soul-s10)}',
      '.soul-dream-badge{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;corner-shape:round;font:var(--dsw-font-xxs-12,600 12px/16px var(--soul-font));font-weight:600;border:0}',
      '.soul-dream-badge.pass{color:var(--soul-ok);background:var(--soul-ok-bg)}',
      '.soul-dream-badge.warn{color:var(--soul-warn);background:var(--soul-warn-bg)}',
      '.soul-dream-badge.fail{color:var(--soul-danger);background:var(--soul-danger-bg)}',
      '.soul-dream-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;background:currentColor;flex:none}',
      '.soul-dream-results{margin:6px 0 0;padding-left:var(--soul-s16);display:flex;flex-direction:column;gap:4px;font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));line-height:1.5;color:var(--soul-ink2)}',
      '.soul-dream-res-pass{color:var(--soul-ok)}',
      '.soul-dream-res-fail{color:var(--soul-danger)}',
      '.soul-dream-snaps{margin-top:var(--soul-s12);padding:var(--soul-s10) var(--soul-s12);border:0;border-radius:var(--soul-r-md);background:var(--soul-bg)}',
      '.soul-dream-snaps-summary{cursor:pointer;list-style:none;display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);font:var(--dsw-font-xs-13,500 13px/20px var(--soul-font));font-weight:500;color:var(--soul-ink2);user-select:none;transition:color var(--soul-motion) var(--soul-ease)}',
      '.soul-dream-snaps-summary::-webkit-details-marker{display:none}',
      '.soul-dream-snaps-summary:hover{color:var(--soul-ink)}',
      '.soul-dream-snaps-summary-left{display:inline-flex;align-items:center;gap:6px;min-width:0}',
      '.soul-dream-snaps-caret{display:inline-block;color:var(--soul-ink3);font-size:11px;line-height:1;transition:transform var(--soul-motion) var(--soul-ease)}',
      '.soul-dream-snaps[open] .soul-dream-snaps-caret{transform:rotate(90deg)}',
      '.soul-dream-snaps-count{font:var(--dsw-font-xxs-12,400 12px/16px var(--soul-font));color:var(--soul-ink3);font-variant-numeric:tabular-nums;flex:none}',
      '.soul-dream-snaps-body{margin-top:var(--soul-s8);padding-top:var(--soul-s8);border-top:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:8px}',
      '.soul-dream-snap-list{display:flex;flex-direction:column;padding-right:2px}',
      '.soul-dream-snap-row{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink2);flex-wrap:wrap;font-variant-numeric:tabular-nums}',
      '.soul-dream-note{font:var(--dsw-font-xxs-12,400 12px/18px var(--soul-font));color:var(--soul-ink3);line-height:1.55}',
      '.soul-dream-model-row{display:flex;align-items:center;justify-content:flex-end;gap:var(--soul-s8);flex-wrap:wrap}',
      '.soul-dream-dd{position:relative}',
      '.soul-dream-model-dd{min-width:190px;max-width:290px}',
      '.soul-dream-effort-dd{min-width:92px;max-width:136px}',
      '.soul-dream-dd-menu{position:absolute;top:calc(100% + 4px);right:0;min-width:160px;max-width:340px;max-height:240px;overflow:auto;z-index:100}',
      '.soul-dream-model-dd .soul-dream-dd-menu{min-width:240px}',
      // Command palette categories
      '.soul-cmdk-group{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8)}',
      '.soul-cmdk-group-count{font-weight:500;color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-cmdk-item-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      // Responsive, touch & motion accessibility (Spec Ch. 8 & 12)
      '@media(max-width:1100px){.soul-split-grid{grid-template-columns:1fr}.soul-split-pane.preview{padding-left:0;padding-top:var(--soul-s16);border-left:0;border-top:.5px solid var(--soul-line)}}',
      '@media(max-width:960px){.soul-wb-split{grid-template-columns:224px minmax(0,1fr)}.soul-cons-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '@media(max-width:760px){.soul-wb-topbar{padding:0 var(--soul-s16)}.soul-wb-split{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)}.soul-wb-nav{border-right:0;border-bottom:.5px solid var(--soul-line);max-height:230px}.soul-muse-canvas,.soul-wb-settings,.soul-raws-reader-body,.soul-tl-body{padding:var(--soul-s20) var(--soul-s16) var(--soul-s32)}.soul-wb-set-copy{padding-right:0}.soul-wb-code-val{max-width:100%}.soul-set-health-grid{grid-template-columns:1fr}.soul-welcome-banner{flex-direction:column;align-items:flex-start}.soul-raws-split,.soul-tl-split{grid-template-columns:1fr;grid-template-rows:minmax(220px,42vh) minmax(0,1fr)}.soul-raws-pane,.soul-tl-pane{border-right:0;border-bottom:.5px solid var(--soul-line)}.soul-cmdk-btn .soul-kbd{display:none}}',
      '@media(max-width:560px){.soul-wb-topbar{padding:0 var(--soul-s12);gap:var(--soul-s8)}.soul-wb-tabs{gap:var(--soul-s12)}.soul-wb-tab{padding:0 var(--soul-s4)}.soul-cmdk-btn{padding:0 var(--soul-s8)}.soul-cmdk-btn .soul-cmdk-lbl{display:none}.soul-muse-editor-bar,.soul-raws-reader-head,.soul-tl-detail-head{padding:var(--soul-s8) var(--soul-s14)}.soul-tl-detail-head{flex-wrap:wrap}}',
      '@media(hover:none){.soul-insp-edit-btn,.soul-wb-ws-add-topic,.soul-insp-recall-actions{opacity:1}}',
      '@media(pointer:coarse){.soul-wb-tab{min-width:44px}.soul-wb-nav-item,.soul-wb-topic-more,.soul-toc-btn,.soul-insp-topic-btn,.soul-raws-item,.soul-tl-item,.soul-cmdk-item,.soul-insp-doc-row,.soul-insp-act-btn{min-height:44px}}',
      '@media(prefers-reduced-motion:reduce){.soul-root *,.soul-root *::before,.soul-root *::after,.soul-insp-root *,.soul-insp-root *::before,.soul-insp-root *::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}}',
    ].join('')

    var ZH = {"soul":"记忆与人格","save":"保存","saving":"保存中…","enable_memory":"启用记忆","confirm":"确认","no_match":"没有符合条件的记忆","error_body":"读取记忆失败：连不上本地库。检查 mind.db 是否在、或稍后重试。","loading":"加载中…","action_failed":"操作失败：{0}","time_just_now":"刚刚","time_minutes":"{0} 分钟前","time_hours":"{0} 小时前","time_days":"{0} 天前","time_weeks":"{0} 周前","time_months":"{0} 个月前","never":"从未","err_secret_refused":"这段文本里有密钥，没有保存。去掉密钥再试。","status_vector_on":"向量路 开","status_vector_off":"关键词搜索可用 · 可选语义搜索未开启","status_vector_unknown":"向量路 未知","status_db_ok":"本地库 连上","status_db_error":"本地库 连不上","export_json":"导出文档与原话 (JSON)","export_done":"已导出","backup_done":"已保存备份","trash_keep_label":"自动清理：保留最近","trash_clear_btn":"确认清空","trash_confirm_text":"确认清空回收站？回收站里的原话将被永久删除，删了不可恢复。","trash_cleared":"已清空 {0} 条","trash_cleared_skipped":"已清空 {0} 条；另有 {1} 条仍被时间线里的现行结论引用，已保留。","trash_days_saved":"已设为保留 {0} 天","raw_search_placeholder":"搜索原话…","raw_delete":"删除","raw_delete_confirm_none":"这句没被任何记忆用到，删了不影响。","raw_delete_confirm_cited":"被 {0} 条记忆用到，删了那几条的出处会少一条。","raw_delete_ok":"删了，可以撤销。","raw_restore":"恢复","raw_restored":"恢复了。","raw_cleanup":"清理水话","raw_cleanup_action":"清理水话和过期原话","raw_cleanup_preview_text":"将移入回收站：寒暄或过程水话 {0} 条，旧工程摘要 {1} 条，超过 {2} 天且未被引用的 AI 长回复 {3} 条；被引用内容保留，可在回收站恢复。","raw_copy_full":"复制全文","raw_copied":"已复制原文。","raw_cleanup_preview_empty":"当前没有需要清理的水话或过期原话。","raw_cleanup_confirm_action":"确认清理","raw_cleanup_done":"清理了 {0} 条，可在「回收站」里恢复。","raw_cleanup_samples_title":"待清理示例","raw_cleanup_sample_noise":"水话","raw_cleanup_sample_expired":"超期长回复","raw_cleanup_sample_digest":"旧摘要","raw_load_more":"加载更多（还有 {0} 条）","raw_load_more_approx":"加载更多","cancel":"取消","close":"关闭","confirm_please":"请确认这一步","raw_deleted_empty":"回收站是空的","raw_detail_title":"原话详情","undo":"撤销","raw_keep_now":"立即清除","raw_keep_forever":"永久保留","raw_keep_now_confirm":"无引用原话会立即移入回收站；被记忆引用的出处保留。","raw_keep_now_action":"立即清除原话","raw_keep_cleaned":"已移入回收站 {0} 条","raw_keep_invalid":"保留天数须为大于等于 1 的整数","settings_saved":"设置已保存","forget_undo_done":"记忆及其原话已恢复","forget_undo_partial":"只撤回一部分：回来 {0} 项；已在别处删掉 {1} 项；已被清空 {2} 项；其他没回来 {3} 项","forget_undo_already":"这些条目本来就在，不用再撤","forget_undo_done_mixed":"已撤回：回来 {0} 项，另有 {1} 项本来就在","forget_undo_expired":"这个撤销已经失效，没法按它恢复","raw_delete_plain":"删了","toast_close":"关闭","settings_broken_hint":"设置文件读不出来：下面这些开关一律只读，改不动。修好文件（或删掉它重新初始化）再回来。","export_markdown_done":"已导出可读 Markdown 备份","muse_default_name":"助手","muse_status_on":"已启用","muse_status_off":"已暂停","muse_card_soul":"原则与风格","muse_card_global":"全体记忆","muse_card_workspace":"本项目记忆","muse_no_workspace":"当前未打开项目工作区","muse_chars":"字","muse_unsaved":"未保存","muse_saved":"已保存","muse_about_identity":"关于此文件：记录它的名字、对你的称呼、角色设定与风格气质。每轮对话都会读取；平时模型不主动修改，仅当你明确要求时按指示更新。此说明不会写入文件。","muse_about_soul":"关于此文件：定义它的核心原则、行为边界与语言表达习惯。每轮对话都会注入提示词；平时模型不主动修改，仅当你明确要求时按指示更新。此说明不会写入文件。","muse_about_global_memory":"关于此文件：跨工作区的长期记忆。「## 关于你」放个人偏好与背景，「## 跨项目记忆」放长期安排与重要结论。每轮作为背景注入，你和模型都可以直接更新。此说明不会写入文件。","muse_about_ws_memory":"关于此文件：当前项目工作区的专属记忆，存放在 ~/.dsh/mind/workspaces/ 下，不会污染项目 Git 仓库。每轮作为背景注入，你和模型都可以直接更新。此说明不会写入文件。","muse_guide_desc":"检视当前会话注入的人设与记忆文档及近期动态，并一键跳转工作台编辑。","muse_tab_docs":"文档","muse_tab_raws":"原话搜索","muse_tab_settings":"设置","muse_empty_activity":"模型更新记忆、检索原话或触发密钥拦截时，会显示在这里。","mind_right_tab":"记忆","mind_about_lead":"关于此文件：","mind_about_summary":"这是什么","mind_welcome_title":"欢迎使用记忆与人格","mind_welcome_body":"聊天时它会自动记下有用的信息；这里展示的是它会带进以后对话的记忆。现在直接开始聊天就行，想改助手名字或规矩时再点编辑。","mind_welcome_dismiss":"知道了","mind_group_global":"全局文档","mind_group_workspaces":"项目记忆","mind_ws_empty":"打开任意项目工作区后会自动显示在这里。","mind_ws_current":"当前","mind_ws_uncreated":"未创建","mind_ws_delete":"删除","mind_ws_delete_title":"删除项目记忆","mind_ws_delete_confirm":"确定删除「{0}」的项目记忆文件（MEMORY.md）吗？删除后无法恢复。","mind_ws_deleted":"已删除项目记忆","mind_budget_over":"超出常驻注入字数上限，超出部分将在提示词中截断","mind_mode_read":"阅读","mind_mode_edit":"编辑","mind_dblclick_edit":"双击进入编辑","mind_set_core_title":"核心与护栏","mind_set_enable_desc":"关闭后暂停长期记忆（MEMORY.md）的读取、记录与原话检索；人设与原则（IDENTITY/SOUL）继续生效，已有本地文件不会被删除。","mind_set_dir_title":"本地存储目录","mind_set_dir_desc":"所有 Markdown 文档与原话库均保存在本地，绝不写入项目 Git 仓库。","mind_set_secret_title":"密钥防泄漏护栏","mind_set_secret_desc":"写入文档或原话库前自动拦截 API Key、Token、私钥等敏感凭证。","mind_set_always_on":"始终开启","mind_set_raw_title":"原话记录保留策略（供 mind_memory_search 追溯）","raw_slim_label":"原话瘦身","raw_slim_desc":"自动过滤纯应答、寒暄等无信息短句，不落库。","raw_keep_label":"逐字原话保留时长","raw_keep_desc":"到期后未被引用的原话自动移入回收站。","raw_keep_days_opt":"按天保留","raw_keep_none":"立即清理","trash_days_label":"回收站保留天数","trash_days_desc":"0 表示永久保留，超过天数后自动彻底清理。","trash_days_unit":"天","mind_set_purge_desc":"彻底删除回收站里的原话，不可恢复；清空前可预览条数并选择是否连带清理被引用原话。","purge_trash":"清空回收站","mind_set_export_title":"备份与迁移","export_md":"导出 Markdown","mind_export_backup":"备份数据库 (mind.db)","mind_doc_identity_sub":"身份与称呼","mind_scope_global_session":"全局会话","mind_open_workbench":"工作台","mind_insp_injected_title":"本轮注入文档","mind_insp_activity_title":"近期动态","mind_edit_in_workbench":"在工作台编辑","mind_role_user":"你","mind_role_assistant":"助手","mind_raw_filter_user":"我说的","mind_raw_filter_all":"全部对话","mind_raw_filter_trash":"回收站","mind_raw_search_clear":"清除搜索","mind_raw_meta_time":"记录时间","mind_raw_meta_project":"所属项目","mind_raw_meta_session":"会话","mind_raw_meta_status":"状态","mind_raw_status_archived":"已存档（可随时搜索回溯）","mind_raw_status_deleted":"位于回收站（可随时恢复）","mind_raw_empty_pick":"在左侧选择一条原话以查看完整内容。","mind_raw_empty":"暂无原话记录。对话结束后会自动存档，供 mind_memory_search 随时回溯。","mind_set_page_desc":"记忆读写边界、状态反馈、日常维护与整包备份策略。","mind_export_md_desc":"导出所有人设、记忆文档与专题分片为单个可读 .md 文件。","mind_export_json_desc":"导出文档与原话为 JSON 文件；注意：后续导入 JSON 时仅恢复 Markdown 文档，原话、时间线和工程摘要不会导回。","mind_export_backup_desc":"热拷贝完整本地数据库文件（mind.db，含原话、时间线与工程摘要）；换机恢复请优先使用上方 .memora.gz 整包。","mind_export_btn":"导出","mind_backup_btn":"立即备份","mind_import_json":"从 JSON 恢复文档","mind_import_json_desc":"仅覆盖恢复 IDENTITY.md、SOUL.md、全体/项目 MEMORY.md 和专题；不会恢复原话、时间线、工程摘要或设置。","mind_import_btn":"选择文件","mind_import_title":"从 JSON 导入","mind_import_confirm":"导入会覆盖当前对应的 Markdown 文档（IDENTITY.md、SOUL.md、全体与各项目 MEMORY.md 及专题分片）。导入前会自动保存快照，之后可在整理快照里撤回。确定继续吗？","mind_import_invalid":"这个文件不是合法的 dsh-memora JSON 导出，没有导入。","mind_import_done":"已导入 {0} 份文档","mind_import_snapshot_saved":"已保存导入前快照，可随时撤回","mind_import_undo_btn":"撤回导入","err_settings_corrupt":"设置文件已损坏，请检查 panel-settings.json","mind_refresh":"刷新","mind_fresh_badge":"刚更新","mind_act_reverted":"已撤回","mind_act_before":"修改前","mind_act_after":"修改后","mind_act_section":"目标小节","mind_act_appended":"追加内容","mind_act_chars":"字数变化","mind_act_truncated":"超出常驻注入上限，末尾内容不会被注入。","mind_act_query":"搜索词","mind_act_days":"时间范围（{0}）","mind_act_hits":"命中 {0} 条","mind_act_guard_target":"被拦截目标","mind_act_guard_rule":"规则","mind_act_revert":"撤回","mind_act_reverting":"撤回中…","mind_quick_target_ws":"本项目","mind_quick_target_global":"全体","mind_quick_placeholder":"随手记一条约定，或 #专题名 归档专题…","mind_quick_placeholder_target":"记到{0}，支持 #专题名…","mind_quick_saved":"已记到{0}记忆","mind_quick_view":"查看","mind_quick_send":"写入","mind_quick_sending":"写入中…","mind_md_empty":"还没有内容，双击此处或切到编辑模式开始编写…","mind_fmt_bold":"加粗","mind_fmt_italic":"斜体","mind_fmt_h1":"一级标题","mind_fmt_h2":"二级标题","mind_fmt_h3":"三级标题","mind_fmt_ul":"列表项","mind_fmt_code":"行内代码","mind_fmt_bold_sample":"加粗文本","mind_fmt_italic_sample":"斜体文本","mind_fmt_code_sample":"代码","mind_mode_split":"分屏","mind_discard_draft":"放弃修改","mind_doc_filter_placeholder":"筛选文档与专题…","mind_doc_filter_empty":"没有匹配的文档或专题","mind_outline_label":"章节目录","mind_back_to_parent":"返回主文档","mind_pinned_hint":"已置顶：超预算时优先保留","mind_topics_label":"专题分片","mind_topic_expand":"展开专题分片","mind_topic_collapse":"收起专题分片","mind_topics_badge":"{0} 个专题分片","mind_topic_new":"新建专题","mind_topic_new_title":"新建专题分片","mind_topic_new_sub":"按主题独立归档，不挤占主 MEMORY.md 常驻字数。","mind_topic_scope_label":"归属范围","mind_topic_scope_global":"全局专题","mind_topic_scope_ws":"项目专题：{0}","mind_topic_name_label":"专题名称","mind_topic_name_placeholder":"例如：部署规范、数据库、代码风格","mind_topic_path_preview":"保存路径：topics/{0}.md","mind_topic_create_btn":"创建并编辑","mind_topic_created":"已创建专题 {0}.md","mind_topic_delete":"删除专题","mind_topic_delete_title":"删除专题分片","mind_topic_delete_confirm":"确定删除专题「{0}.md」吗？删除后无法恢复。","mind_topic_deleted":"已删除专题分片","mind_about_topic":"关于此文件：按主题拆分的 L1 专题分片（topics/*.md）。平时不占每轮常驻字数，仅在对话相关或调用 mind_memory_search 时按需检索。此说明不会写入文件。","err_invalid_topic":"专题名称无效，请输入字母、数字或中文名称。","mind_consolidate_btn":"整理记忆","mind_consolidate_slim_btn":"整理瘦身","mind_consolidate_title":"记忆整理预览","mind_consolidate_sub":"纯本地确定性整理，不消耗任何模型额度；合并的旧条目会保留在时间线历史里，随时可撤回。","mind_consolidate_scope_current":"当前范围","mind_consolidate_scope_all":"全部工作区","mind_consolidate_stat_chars":"预计字数","mind_consolidate_stat_dedup":"合并重复","mind_consolidate_stat_shards":"拆出专题","mind_consolidate_stat_facts":"同步事实","mind_consolidate_retired_title":"将被合并归档的重复条目","mind_consolidate_shards_title":"超限章节将拆入专题分片","mind_consolidate_clean":"当前记忆结构很整洁，暂无重复条目或超限章节。仍可执行一次事实同步与本地索引优化。","mind_consolidate_over_budget_remaining":"{0} 仍接近或超出预算上限，但剩余条目属于置顶/受保护内容或条数较少无法自动拆出，建议直接手动精简或移入专题。","mind_consolidate_confirm":"确认执行整理","mind_consolidate_confirm_no_changes":"同步事实并检查索引","mind_consolidate_running":"整理中…","mind_consolidate_done":"整理完成：去重 {0} 条，拆片 {1} 个，同步事实 {2} 条","mind_consolidate_noop":"已完成索引优化与事实检查，文档无需变动","mind_consolidate_old":"归档旧句","mind_consolidate_kept":"保留新句","muse_tab_timeline":"时间线","mind_tl_search_placeholder":"搜索主题、属性或结论…","mind_tl_filter_active":"现行","mind_tl_filter_superseded":"历史","mind_tl_filter_all":"全部","mind_tl_scope_all":"全部项目","mind_tl_scope_global":"全体记忆","mind_tl_scope_ws":"项目","mind_tl_updated":"已更新结论，旧版本已保留。","mind_tl_revise_btn":"更新结论","mind_tl_revise_placeholder":"输入新的结论，支持多行；保存后会保留旧版本…","mind_tl_pin_btn":"置顶","mind_tl_unpin_btn":"取消置顶","mind_tl_pinned_tag":"已置顶","mind_tl_versions":"{0} 版","mind_tl_status_active":"现行有效","mind_tl_status_superseded":"已被替代","mind_tl_valid_from":"生效于 {0}","mind_tl_valid_range":"{0} ～ {1}","mind_tl_rail_title":"历史版本","mind_tl_sources_title":"关联原话出处","mind_tl_jump_raw":"在原话中查看","mind_tl_src_expand":"展开全文","mind_tl_src_collapse":"收起","mind_tl_empty":"还没有长期结论。在对话里记录或在文档里整理后会自动沉淀到这里。","mind_tl_empty_history":"暂无历史变更记录。更新某条结论或将其标为过时后，旧版本会自动保留在这里。","mind_tl_empty_filtered":"当前筛选条件下没有符合的结论，试试切换月份或取消「仅看有变更」。","mind_tl_empty_pick":"在左侧选一条结论，查看它的历史版本和对话出处。","mind_raw_filter_digests":"工程摘要","mind_raw_days_all":"不限时间","mind_raw_days_7":"近 7 天","mind_raw_days_30":"近 30 天","mind_raw_meta_match":"召回依据","mind_raw_match_keyword":"分词关键词命中","mind_raw_match_semantic":"本地语义向量","mind_raw_match_hybrid":"关键词 + 语义多路融合","mind_raw_scope_label":"搜索结果分组","mind_raw_scope_exact":"直接提到","mind_raw_scope_related":"意思相关","mind_raw_scope_all":"全部命中","mind_raw_scope_loading":"语义搜索中…","mind_raw_search_placeholder_digest":"搜索摘要、文件或命令…","mind_raw_scope_exact_empty":"没有精确命中。","mind_raw_scope_related_empty":"没有语义相关结果。","mind_raw_show_related":"查看 {0} 条语义相关结果","raw_search_placeholder_scope":"正在搜：{0}…","raw_search_placeholder_trash":"搜索回收站…","raw_search_placeholder_retired":"搜索已过时原话…","mind_raw_also_search_assistant":"也搜助手说过的话","mind_raw_load_related_more":"加载更多语义相关结果","mind_raw_mode_exact":"精确","mind_raw_mode_hybrid":"混合","mind_raw_hybrid_pool_hint":"混合相关性排序（候选池分页）","mind_raw_try_hybrid":"改用混合搜索","mind_raw_since_label":"起始日期","mind_raw_until_label":"结束日期","mind_raw_date_custom":"自定义范围","mind_raw_date_clear":"清除日期范围","mind_raw_context_expand":"展开前后 ±2 条","mind_raw_context_collapse":"收起上下文","mind_raw_context_current":"当前这条","mind_raw_context_empty":"没有相邻上下文。","mind_tl_src_tombstone_deleted":"原话已删除","mind_tl_src_tombstone_retired":"原话已归档","mind_tl_src_tombstone_missing":"原话已清理","mind_digest_empty":"暂无工程操作摘要。模型修改文件、执行命令或定位报错后会自动沉淀于此。","mind_digest_empty_pick":"在左侧选择一条工程摘要以查看涉及的文件与实体。","mind_digest_entities":"关联实体与文件","mind_digest_search_entity":"检索该实体","mind_cmdk_trigger":"快速跳转","mind_cmdk_placeholder":"搜索文档、专题、时间线结论、原话、工程摘要，或执行操作…","mind_cmdk_empty":"没有匹配的结果或快捷操作","mind_cmdk_group_actions":"快捷操作","mind_cmdk_group_docs":"文档与专题","mind_cmdk_group_nav":"页面切换","mind_set_proactive_label":"主动历史召回","mind_set_proactive_desc":"聊到以前提过的话题时，按需调出相关的专题与长期结论；内置相关性门控，无关话题不会强行打断。","mind_set_maint_title":"记忆整理与索引状态","mind_set_consolidate_label":"记忆整理与瘦身","mind_set_consolidate_desc":"纯本地零模型去重、将超限章节自动拆入专题分片，并优化 SQLite 统计。","mind_set_consolidate_btn":"整理文档","mind_set_actions_hint":"清理旧表：先自动备份再清理旧版本残留空表；立即维护：同步账本、补齐搜索索引并执行一次常规维护。","mind_set_tools_label":"记忆工具","mind_set_tools_ok":"模型可用的记忆工具已注册（{0}/{1}）","mind_set_tools_off":"记忆工具未完整注册（{0}/{1}），模型无法写入记忆","mind_set_tools_unknown":"读不到记忆工具状态","mind_insp_topics_title":"当前专题分片","mind_insp_tidy_btn":"整理","mind_insp_view_timeline":"在时间线查看","mind_act_cons_summary":"整理明细","mind_act_cons_shards":"已拆出专题","mind_act_fact_value":"事实结论","mind_act_import_summary":"导入结果","mind_act_delete_target":"已删除目标","mind_session_mode_label":"本会话记忆模式","mind_session_mode_normal":"正常","mind_session_mode_read_only":"只读不写","mind_session_mode_no_recall":"只记不翻","mind_session_mode_paused":"暂停","mind_session_mode_hint":"正常＝照常记录并回想；只读不写＝继续读取与召回，但不新增记录和模型写入；只记不翻＝继续记录但不主动翻旧记忆；暂停＝本会话不记也不翻。","mind_session_mode_saved":"本会话已切换为「{0}」","mind_session_mode_legend":"只读不写＝只读取与召回；只记不翻＝继续记录但不主动翻旧记忆；暂停＝本会话不记也不翻","mind_disable_global_confirm_title":"暂停全部会话的记忆？","mind_disable_global_confirm_text":"关闭后，所有项目和会话都会停止记住新内容与调用旧记忆。若只想临时关闭当前对话，请使用右侧栏的「本会话记忆模式」。","mind_disable_global_confirm_btn":"确认全局暂停","mind_global_enabled_toast":"已启用全局记忆","mind_global_paused_toast":"已暂停全部项目的记忆读取与写入，已有本地文件完好无损","mind_insp_recalled_title":"本轮想起了哪几条旧记忆","mind_insp_recalled_empty":"这一轮还没有想起旧记忆。","mind_insp_recalled_retired":"已下架","mind_recall_mark_stale":"已过时","mind_insp_recall_kind_raw":"原话","mind_insp_recall_kind_fact":"长期结论","mind_insp_recall_kind_digest":"工程摘要","mind_insp_recall_kind_topic":"专题","mind_recall_retired_done":"已标为过时，下一轮不会再采用。","mind_reminders_tidy":"预览并整理","mind_reminders_multi":"{0} 已用 {1}% 预算，等 {2} 份文档已超整理线，可预览后整理","mind_raw_filter_active":"正常","mind_raw_filter_retired":"已过时","mind_raw_status_filter":"状态筛选","raw_retired_empty":"没有已过时的原话。","raw_retire_btn":"标为过时","raw_unretire_btn":"恢复","raw_retire_done":"已标为过时，搜索不再采用它。","raw_unretire_done":"已恢复这条原话。","raw_promote_btn":"收进记忆","raw_promote_title":"收进记忆","raw_promote_sub":"把这条原话存进记忆文档、专题或时间线结论。","raw_promote_target_label":"存到","raw_promote_target_global":"全体记忆","raw_promote_target_workspace":"当前项目记忆","raw_promote_target_topic":"专题","raw_promote_target_timeline":"时间线结论","raw_promote_topic_label":"专题名称","raw_promote_topic_ph":"例如：部署规范、沟通偏好","raw_promote_topic_scope_label":"专题归属","raw_promote_topic_global":"全体专题","raw_promote_topic_workspace":"项目专题：{0}","raw_promote_subject_label":"主题","raw_promote_predicate_label":"结论名","raw_promote_predicate_ph":"例如：长期结论、部署规范","raw_promote_submit":"收进记忆","raw_promote_done":"已收进记忆。","raw_promote_done_timeline":"已收进时间线结论，并挂上这条出处。","raw_promote_need_topic":"请填写专题名称。","raw_promote_need_workspace":"当前没有打开项目工作区，无法存入项目记忆。","raw_promote_preview":"将写入：{0}","raw_cleanup_done_detail":"清理了 {0} 条：过程水话与旧空壳 {1} 条，超期未引用 AI 长回复 {2} 条。可在「回收站」里恢复。","mind_raw_status_retired":"已标为过时（不会进入搜索，可恢复）","mind_digest_scope_current":"当前项目","mind_digest_scope_all":"全部项目","mind_digest_files_count":"{0} 个文件","mind_digest_badge_tests_ok":"测试通过","mind_digest_badge_tests_fail":"测试失败","mind_digest_badge_build_ok":"构建通过","mind_digest_badge_build_fail":"构建失败","mind_digest_badge_fixed":"已修复","mind_digest_badge_retired":"已过时","mind_digest_badge_errors":"{0} 个报错","mind_digest_turns_title":"触发本轮的对话","mind_digest_turns_hint":"点一条可跳回原话详情","mind_digest_commands_title":"执行过的关键命令","mind_digest_deliverables_title":"交付成果","mind_digest_errors_title":"遇到的问题","mind_digest_files_title":"涉及的文件","mind_digest_save_memory":"收进项目记忆","mind_digest_save_memory_global":"收进全体记忆","mind_digest_save_memory_done":"已收进记忆文档。","mind_digest_save_memory_other":"这条摘要属于其他项目，先切换到对应项目再收进记忆。","mind_digest_retire_btn":"标为过时","mind_digest_unretire_btn":"恢复","mind_digest_retired_done":"已标为过时。","mind_digest_unretired_done":"已恢复。","mind_digest_delete_title":"删除工程摘要","mind_digest_delete_confirm":"确定删除这条工程摘要吗？删除后无法恢复。","mind_digest_deleted_done":"已删除工程摘要。","mind_tl_only_changed":"仅看有变更","mind_tl_month_all":"全部月份","mind_tl_show_older":"展开更早的 {0} 个版本","mind_tl_hide_older":"收起更早的版本","mind_tl_retract_btn":"标为过时","mind_tl_restore_btn":"恢复","mind_tl_retract_confirm_title":"将这条结论标为过时？","mind_tl_retract_confirm_docs":"将同步从以下文档移除对应条目（恢复时会一并还原）：{0}","mind_tl_retract_confirm_no_docs":"仅在时间线中标为过时，不改动任何记忆文档。","mind_tl_retract_sync_docs_chk":"同时从记忆文档中移除对应条目","mind_tl_retracted_doc_done":"已标为过时，并从 {0} 份文档移除；可在「历史」里一并恢复。","mind_tl_restored_doc_done":"已恢复这条结论，并还原了对应文档条目。","mind_tl_retracted_done":"已标为过时；需要时可在「历史」里恢复。","mind_tl_restored_done":"已恢复这条结论。","mind_tl_open_doc_btn":"打开来源文档 →","mind_tl_more_actions":"更多操作","mind_tl_versions_total":"共 {0} 版","mind_tl_merged_versions":"另有 {0} 条内容相同的自动记录，已折叠显示","mind_tl_show_raw_history":"查看原始审计记录（共 {0} 条）","mind_tl_hide_raw_history":"收起原始审计记录","mind_tl_write_doc":"同时写入记忆文档","mind_tl_scope_label":"归属","mind_tl_subject_suggest_label":"从当前文档章节里选","mind_tl_predicate_suggest_label":"已有事项","mind_tl_update_hint":"已有相同结论；保存后更新为第 {0} 版，旧版本会保留。","mind_consolidate_kind_duplicate":"重复 · 默认合并","mind_consolidate_kind_conflict":"疑似冲突 · 请确认","mind_consolidate_check_label":"合并这条旧句","mind_consolidate_trash_retired":"同时将已标为过时的 {0} 条旧原话移入回收站（可从回收站恢复）","mind_consolidate_trash_done":"已把 {0} 条过时原话移入回收站","mind_consolidate_protected":"已保护跳过 {0} 条，不会自动改动。","mind_consolidate_protected_labels":"受保护标签：{0}","mind_consolidate_moves_title":"将搬入专题的条目","mind_consolidate_move_line":"{0} 行 · {1} 字","mind_consolidate_move_target":"搬往 {0} → topics/{1}.md","mind_consolidate_snapshots_title":"可撤回的整理快照","mind_consolidate_snapshots_toggle":"可撤回的最近记录（{0} 条）","mind_consolidate_snapshots_empty":"还没有整理快照。","mind_consolidate_undo_btn":"撤回这次整理","mind_consolidate_undo_older":"撤回这次快照","mind_consolidate_undo_done":"已撤回整理，文档恢复到整理前的样子。","mind_snapshot_kind_consolidate":"整理瘦身","mind_snapshot_kind_dream":"Deep Dream","mind_snapshot_kind_import":"JSON 导入恢复","mind_snapshot_kind_pre_undo":"撤回前自动备份","mind_snapshot_scope_global":"全局记忆","mind_snapshot_scope_project":"项目：{0}","mind_snapshot_files_more":"{0} 等 {1} 个文件","mind_snapshot_dream_summary_ops":"执行 {0} 项校对更新","mind_snapshot_files_count":"涉及 {0} 个文件","mind_snapshot_pre_undo_summary":"恢复至撤回前状态","mind_snapshot_pre_undo_target":"恢复至撤回前状态 · 原记录 {0}","mind_snapshot_inspect_btn":"查看变化","mind_snapshot_inspect_hide":"收起变化","mind_snapshot_inspect_loading":"正在计算逐行差异…","mind_snapshot_inspect_error":"加载变化失败：{0}","mind_snapshot_inspect_retry":"重试","mind_snapshot_diff_title":"撤回后将发生的变化","mind_snapshot_diff_dir":"对比方向：当前文件 → 快照保存的内容","mind_snapshot_diff_legend_del":"- 撤回后删除（当前内容）","mind_snapshot_diff_legend_add":"+ 撤回后恢复（快照内容）","mind_snapshot_diff_scope_note":"整份恢复文件，非仅撤销单次修改；撤回前会自动备份当前文件。","mind_snapshot_diff_risk_warn":"这份快照之后相同文件又被修改过，撤回会一并覆盖这些后续修改（撤回前会自动备份当前文件）。","mind_snapshot_diff_unchanged":"内容已与快照一致，撤回不会改动此文件","mind_snapshot_diff_unchanged_missing":"文件已不存在，无需撤回","mind_snapshot_diff_skipped_large":"文件较大，未显示逐行对比；撤回仍将按上述操作处理。","mind_snapshot_diff_skipped_unreadable":"当前文件无法读取，未显示逐行对比；撤回仍将按上述操作处理。","mind_snapshot_diff_skipped_budget":"本次变更内容较多，未显示此文件的逐行对比；撤回仍将对完整文件生效。","mind_snapshot_diff_truncated":"部分变更未显示（省略 {0} 行），确认撤回仍会对完整文件生效。","mind_snapshot_diff_confirm_btn":"确认撤回此快照","mind_snapshot_diff_empty":"该快照没有需要变动的文件。","mind_snapshot_status_overwrite":"覆盖恢复","mind_snapshot_status_delete":"删除文件","mind_snapshot_status_recreate":"重新创建文件","mind_snapshot_status_unchanged":"无变化","mind_snapshot_undo_confirm_title":"撤回这次快照？","mind_snapshot_undo_confirm_note":"撤回会把列出的文件整份恢复到该快照保存时的内容，而不是只撤销这一次改动。快照之后对同一文件的手动修改或其他整理/校对改动也会一起被覆盖。撤回前会自动备份当前文件，可通过「撤回前自动备份」记录恢复。","mind_snapshot_undo_confirm_note_dream":"撤回会把列出的文件整份恢复到这次 Deep Dream 之前的内容，之后对这些文件的其他修改也会被覆盖。撤回前会自动备份当前文件。注意：Deep Dream 的校对进度水位不会随文件回退，已核对过的原话不会再次自动校对。","mind_snapshot_action_overwrite":"覆盖恢复","mind_snapshot_action_delete":"删除文件","mind_snapshot_undo_confirm_btn":"确认撤回","mind_consolidate_applied_title":"整理已应用","mind_consolidate_snapshot_id":"快照编号：{0}","mind_consolidate_snapshot_summary":"合并 {0} 条 · 拆片 {1} 个 · 同步事实 {2} 条 · {3} 个文件","mind_consolidate_snapshot_import":"导入前快照 · {0} 个文件","mind_consolidate_no_snapshot":"本次没有生成快照（文档可能没有变化）。","mind_consolidate_close":"完成","mind_consolidate_conflict_note":"疑似冲突默认不勾选，确认后再合并。","mind_set_daily_title":"日常开关","mind_set_basic_title":"常用设置","mind_set_archive_title":"整包备份与换机恢复","mind_set_advanced_title":"高级与诊断","mind_set_auto_consolidate_label":"自动整理","mind_set_auto_consolidate_desc":"空闲时仅执行低风险确定性整理（合并安全重复、拆分超长章节并维护本地索引），不调用模型，且永不自动改动冲突、置顶或受保护条目。","mind_set_snapshots_count":"最近可撤回记录（{0} 条）","mind_archive_export":"一键整包备份 (.memora.gz)","mind_archive_export_desc":"打包全部 Markdown、专题与 mind.db 为一个 .memora.gz 文件，适合换机或长期存档。","mind_archive_export_btn":"一键备份","mind_archive_import":"从整包恢复 (.memora.gz)","mind_archive_import_desc":"选择整包文件覆盖当前文档与数据库；恢复前会自动备份当前数据目录。","mind_archive_import_btn":"选择整包文件","mind_archive_export_done":"整包备份已保存","mind_archive_import_title":"从整包恢复","mind_archive_import_confirm":"恢复会覆盖当前全部文档与本地数据库；恢复前会自动备份当前数据目录。确定继续吗？","mind_archive_import_done":"已恢复 {0} 份文档","mind_archive_backup_notice":"恢复前备份：{0}","mind_archive_invalid":"这个文件不是合法的 .memora.gz 整包备份，没有恢复。","mind_archive_busy":"恢复中…","mind_set_idle_label":"空闲自动静默维护","mind_set_idle_desc":"空闲时后台做静默维护（同步账本、整理索引与过期清理）；是否自动整理文档由上方「自动整理」开关控制。","mind_set_dir_open":"打开文件夹","mind_set_dir_copy":"复制路径","mind_set_dir_opened_hint":"请在文件管理器中打开：{0}","mind_set_dir_opened":"已在文件管理器中打开记忆目录。","mind_set_path_copied":"已复制本地目录路径。","mind_set_copy_fallback":"复制不可用，请手动复制路径：{0}","mind_set_slim_title":"自动瘦身","mind_set_ai_slim_label":"AI 长回复瘦身天数","mind_set_ai_slim_desc":"超过这个天数的 AI 长回复，只卸载未被引用的部分。","mind_set_ai_slim_policy":"你说的话、工程摘要和被引用的原话永久保留；超期仅卸载未被引用的 AI 长回复。","mind_set_ai_slim_saved":"已设为 {0} 天，之后只卸载超期且未被引用的 AI 长回复。","mind_set_health_title":"健康体检","mind_set_health_storage":"已占硬盘","mind_set_health_storage_desc":"本地模型、原话库与索引都在这里。","mind_set_health_records":"记录条数","mind_set_health_records_val":"原话 {0} 条 · 工程摘要 {1} 条 · 现行结论 {2} 条","mind_set_health_search":"本地语义搜索","mind_set_health_search_ready":"已就绪","mind_set_health_search_loading":"准备中","mind_set_health_search_off":"未就绪","mind_set_health_search_unknown":"未知","mind_set_health_last_maint":"上次静默维护：{0}","mind_set_health_never":"还没有运行过","mind_set_health_topics":"专题体检","mind_set_health_topics_clean":"未发现失效链接、长期未使用、相似或臃肿专题","mind_set_health_topics_more":"另有 {0} 项专题提示未展开","mind_set_health_topics_global":"全体记忆","mind_set_health_topic_broken":"{0}的 {1} 第 {2} 行存在失效专题链接：{3}","mind_set_health_topic_orphan":"{0}存在长期未链接且近 30 天未命中的专题：「{1}」（已 {2} 天未更新）","mind_set_health_topic_similar":"{0}存在名称高度相似的专题：「{1}」与「{2}」（相似度 {3}%）","mind_set_health_topic_bloat_size":"{0}的专题「{1}」超过 {2} 字（当前 {3} 字）","mind_set_health_topic_bloat_duplicates":"{0}的专题「{1}」同节存在 {2} 条完全重复条目","mind_set_health_topic_bloat_both":"{0}的专题「{1}」超过 {2} 字（当前 {3} 字），且同节存在 {4} 条完全重复条目","mind_set_cleanup_legacy_btn":"清理旧版残留表","mind_set_cleanup_legacy_confirm_title":"清理旧版本废弃表","mind_set_cleanup_legacy_confirm":"会先自动备份再清理旧版本留下的废弃表，并压缩空闲空间；不影响现有记忆。继续吗？","mind_set_cleanup_legacy_done":"大扫除完成，释放了 {0}。","mind_set_cleanup_legacy_nothing":"没有需要清理的旧表。","mind_set_cleanup_backup_path":"清理前备份：{0}","mind_set_maintenance_btn":"立即维护","mind_set_maintenance_done":"已补齐索引并刷新健康状态。","mind_set_maintenance_running":"维护中…","mind_set_cleanup_running":"清理中…","mind_set_export_human":"导出给人看","mind_set_export_backup_sec":"整库备份 / 导入恢复","mind_set_export_docs_sec":"导出与恢复文档 (JSON)","mind_set_export_db_sec":"整库备份 (mind.db)","mind_set_import_snapshot_hint":"导入前会自动保存恢复快照，可随时撤回。","mind_cmdk_group_timeline":"时间线结论","mind_cmdk_group_raws":"原话","mind_cmdk_group_digests":"工程摘要","mind_cmdk_searching":"正在搜索全库…","mind_cmdk_hint":"输入关键词，同时搜索文档、专题、时间线、原话和工程摘要","mind_set_cleanup_legacy_confirm_action":"确认大扫除","mind_digest_badge_failed":"有失败项","mind_digest_badge_ok":"已完成","mind_digest_badge_episode_turns":"{0} 轮","mind_digest_badge_resolved_later":"后续已修复","mind_digest_badge_partially_fixed":"部分修复","mind_digest_badge_passed_without_edit":"未改代码通过","mind_digest_badge_reopened_later":"后续回归","mind_digest_badge_code_drifted":"代码已变动","mind_digest_code_drifted_title":"自该摘要记录后已修改：{0}","mind_digest_fix_pairs_title":"报错与修复配对","mind_digest_fix_pair_files":"修改 {0}","mind_digest_badge_superseded_newer":"已被新记录替代","mind_set_db_maint_title":"数据库与索引维护","mind_set_auto_record_label":"允许模型自动记录新记忆","mind_set_auto_record_desc":"开启后会记录新对话并允许模型维护 MEMORY.md；关闭后仅保留读取，不新增记录；模型只在你明确要求时才写入，你仍可在工作台手动编辑。","mind_set_disabled_by_master":"已随「启用记忆」暂停，重新开启后恢复原设置。","mind_set_config_frozen":"设置文件当前不可用，这些开关保持可见但只读。","mind_set_recall_preset_label":"召回风格","mind_set_recall_preset_desc":"只调整相关性门控的宽严，具体阈值仍由内部自适应。","mind_set_recall_preset_restrained":"克制 · 仅高度相关","mind_set_recall_preset_balanced":"平衡（默认）","mind_set_recall_preset_active":"积极 · 多关联","mind_set_recall_preset_saved":"召回风格已保存","mind_set_embed_rebuilding":"索引重建中（{0}/{1}）· 已暂降级关键词检索","mind_set_rerank_label":"跨语精排裁判","mind_set_rerank_desc":"对主动召回候选做本地二阶段细读精排（约 36 MB），大幅提升中英跨语与口语改写命中率并压低误插；未就绪时自动回退基础门控。","mind_set_rerank_status_ready":"本地精排模型已就绪","mind_set_rerank_status_loading":"精排模型加载或下载中 · 当前暂走基础门控","mind_set_rerank_status_idle":"精排模型待命（按需唤醒，空闲 30 分钟自动回收内存）","mind_set_rerank_status_off":"精排未启用或不可用 · 当前走基础门控","mind_set_recall_muted":"已屏蔽 {0} 条主动召回","mind_set_recall_muted_clear":"恢复已屏蔽召回","mind_set_recall_mutes_cleared":"已恢复所有被屏蔽的主动召回","mind_set_status_running":"记忆运行中","mind_set_status_paused":"记忆已暂停 · 已有本地数据完好","mind_set_status_auto_record":"自动记录开启","mind_set_status_read_only":"只读不写","mind_set_status_project":"当前项目：{0}","mind_set_status_global_only":"当前未打开项目","mind_set_status_session_override":"当前会话：{0}（覆盖全局）","mind_set_status_session_normal":"当前会话：正常","mind_set_status_restore_global":"恢复跟随全局","mind_set_status_restored":"当前会话已恢复跟随全局","mind_set_consolidation_last":"上次整理：{0}","mind_set_consolidation_safe_changes":"{0} 项低风险整理可执行","mind_set_consolidation_conflicts":"{0} 项冲突待你拍板","mind_set_consolidation_clean":"当前没有待拍板冲突","mind_set_consolidation_empty":"暂无可整理内容——正常对话即可开始沉淀记忆","mind_set_consolidation_preview_btn":"预览冲突","mind_set_recall_index_ready":"本地语义索引就绪","mind_set_recall_index_loading":"本地语义模型准备中 · 当前使用关键词检索","mind_set_recall_index_off":"语义索引未就绪 · 当前使用关键词检索","mind_set_recall_index_unknown":"语义索引状态未知","mind_insp_recall_reason_hybrid":"关键词与语义同时命中","mind_insp_recall_reason_semantic":"语义相近","mind_insp_recall_reason_keyword":"命中关键词：{0}","mind_insp_recall_reason_rerank":"跨语精排召回","mind_insp_recall_reason_rerank_confirmed":"精排确认","mind_insp_recall_reason_section":"命中「{0}」小节","mind_insp_recall_mute":"不再自动提及","mind_insp_recall_muted":"已屏蔽，后续不会主动召回此条","mind_dream_title":"Deep Dream","mind_dream_desc":"使用所选模型在空闲时对新增原话做轻量记忆校对（修正错误、覆盖过时结论、折算相对日期），每次改动前自动创建快照并可一键撤回。","mind_dream_model_label":"校对模型","mind_dream_model_off":"关闭（不启用）","mind_dream_model_unavailable":"当前宿主未提供可用的 LLM 服务","mind_dream_effort_label":"思考强度","mind_dream_effort_auto":"自动默认","mind_dream_auto_label":"空闲自动 Deep Dream","mind_dream_auto_desc":"开启后，在满 24 小时且有 ≥15 条新增原话时自动执行一次校对（失败退避 1 小时）。","mind_dream_test_btn":"测试模型（6 题体检）","mind_dream_testing":"体检中…","mind_dream_run_btn":"立即运行","mind_dream_running":"校对中…","mind_dream_status_pass":"绿灯 {0}/{1}","mind_dream_status_warn":"黄灯 {0}/{1}","mind_dream_status_fail":"红灯 {0}/{1}","mind_dream_snapshots_title":"最近可撤回的 Deep Dream 快照","mind_dream_snapshots_hint":"快照保留最近 14 天，所有类型合计最多 25 份；撤回会整份恢复文件。","mind_dream_snapshots_empty":"暂无可撤回的 Deep Dream 快照。","mind_dream_undo_btn":"撤回","mind_dream_undo_done":"已撤回 Deep Dream 修改并恢复原文件","mind_dream_run_done":"Deep Dream 完成：{0}","mind_dream_saved":"Deep Dream 设置已保存","mind_dream_detail_toggle":"查看 6 题明细","mind_dream_safety_veto":"安全红线未通过（一票否决）","mind_dream_usage_in":"输入 {0}","mind_dream_usage_out":"输出 {0}","mind_dream_usage_cache":"缓存命中 {0}","mind_dream_usage_total":"总计 {0} tokens","mind_act_dream_summary":"校对结果","mind_act_dream_tokens":"Token 消耗","mind_topic_show_more":"展开其余 {0} 条","mind_topic_show_less":"收起其余专题","mind_insp_topics_more":"+{0} 更多","mind_insp_topics_less":"收起","mind_act_created":"新建","mind_act_diff_title":"行级变动","mind_act_diff_summary":"+{0} / -{1} 行","mind_act_diff_more":"还有 {0} 行未展开","mind_insp_recent_change":"最近写入","mind_insp_actor_model":"助手","mind_insp_actor_user":"手动","purge_trash_all_count":"清空全部 {0} 条","trash_modal_title_all":"清空回收站","trash_modal_title_batch":"彻底删除已选原话","trash_modal_title_single":"彻底删除原话","trash_modal_title_restore_all":"恢复全部原话","trash_modal_summary_all":"回收站共 {0} 条，默认可清空 {1} 条，永久删除后不可恢复。","trash_modal_summary_all_cited":"回收站共 {0} 条：默认可清空 {1} 条；另有 {2} 条正被时间线现行结论引用。","trash_modal_summary_batch":"已选 {0} 条，默认可彻底删除 {1} 条，永久删除后不可恢复。","trash_modal_summary_batch_cited":"已选 {0} 条：默认可彻底删除 {1} 条；另有 {2} 条正被时间线现行结论引用。","trash_modal_summary_single":"将彻底删除这条原话，删除后不可恢复。","trash_modal_summary_single_cited":"该原话正被 {0} 条现行结论引用；彻底删除后结论本身保留，原话出处会显示为已清理。","trash_modal_policy_days":"当前保留策略：超过 {0} 天自动彻底清理（可在设置 → 高级与诊断调整）。","trash_modal_policy_forever":"当前保留策略：永久保留，不会自动清理。","trash_modal_policy_broken":"当前保留策略：设置文件不可读，请先修复设置文件。","trash_modal_force_label":"强制连带清空这 {0} 条被引用原话（结论本身保留，原话出处会显示为已清理）","trash_modal_all_cited_hint":"全部条目均被现行结论引用，勾选上方强制清空后可继续。","trash_modal_confirm_all":"确认清空（{0} 条）","trash_modal_confirm_partial":"清空 {0} 条","trash_modal_confirm_force_all":"强制清空全部 {0} 条","trash_modal_confirm_force_only":"强制清空 {0} 条","trash_modal_confirm_single":"确认彻底删除","trash_modal_confirm_single_cited":"仍要彻底删除","trash_modal_confirm_restore_all":"恢复全部（{0} 条）","trash_modal_restore_all_text":"将把回收站里的全部 {0} 条原话恢复回原话库。","trash_restored_all":"已恢复 {0} 条原话","trash_restored_batch":"已恢复 {0} 条原话","trash_select_btn":"多选","trash_select_done":"完成","trash_select_all":"全选","trash_unselect_all":"取消全选","trash_select_count_title":"已选 {0} / 已加载 {1} 条","trash_restore_all_btn":"全部恢复","trash_purge_selected_btn":"彻底删除","trash_cited_tag":"被引用","trash_cited_row_title":"正被 {0} 条时间线现行结论引用","trash_cited_meta_label":"被现行结论引用","trash_cited_jump_title":"点击跳转到时间线查看该结论"}
    var EN = {"soul":"Memory & Persona","save":"Save","saving":"Saving…","enable_memory":"Enable memory","confirm":"Confirm","no_match":"No matching memory","error_body":"Could not read memory: the local database is unreachable. Check whether mind.db exists, or try again later.","loading":"Loading…","action_failed":"Action failed: {0}","time_just_now":"just now","time_minutes":"{0}m ago","time_hours":"{0}h ago","time_days":"{0}d ago","time_weeks":"{0}w ago","time_months":"{0}mo ago","never":"never","err_secret_refused":"That text looks like a credential, so it was not saved. Remove it and try again.","status_vector_on":"Vector on","status_vector_off":"Keyword search ready · Optional semantic search off","status_vector_unknown":"Vector unknown","status_db_ok":"Database connected","status_db_error":"Database unreachable","export_json":"Export docs & raws (JSON)","export_done":"Exported","backup_done":"Backup saved","trash_keep_label":"Auto-clean: keep last","trash_clear_btn":"Empty bin now","trash_confirm_text":"Empty the recycle bin? All recycled fragments will be permanently removed; this cannot be undone.","trash_cleared":"Removed {0}","trash_cleared_skipped":"Removed {0}; kept {1} still cited by active timeline conclusions.","trash_days_saved":"Now keeping {0} days","raw_search_placeholder":"Search quotes…","raw_delete":"Delete","raw_delete_confirm_none":"No memory uses this one; deleting it changes nothing else.","raw_delete_confirm_cited":"Used by {0} memories; deleting it leaves them one source short.","raw_delete_ok":"Deleted. You can undo.","raw_restore":"Restore","raw_restored":"Restored.","raw_cleanup":"Clean filler","raw_cleanup_action":"Clean filler and expired quotes","raw_cleanup_preview_text":"Will move to Recycle Bin: {0} filler quotes, {1} legacy digests, {3} unreferenced AI long replies older than {2} days. Cited items are kept and all cleaned items can be restored.","raw_copy_full":"Copy full text","raw_copied":"Copied to clipboard.","raw_cleanup_preview_empty":"Nothing to clean right now.","raw_cleanup_confirm_action":"Clean now","raw_cleanup_done":"Cleaned {0}; restore them from the recycle bin.","raw_cleanup_samples_title":"Sample items","raw_cleanup_sample_noise":"Filler","raw_cleanup_sample_expired":"Expired AI","raw_cleanup_sample_digest":"Digest","raw_load_more":"Load more ({0} left)","raw_load_more_approx":"Load more","cancel":"Cancel","close":"Close","confirm_please":"Please confirm this step","raw_deleted_empty":"The trash is empty","raw_detail_title":"Quote detail","undo":"Undo","raw_keep_now":"Clear now","raw_keep_forever":"Keep forever","raw_keep_now_confirm":"Uncited quotes will enter the recycle bin now; cited sources remain.","raw_keep_now_action":"Clear quotes now","raw_keep_cleaned":"Moved {0} quotes to the recycle bin","raw_keep_invalid":"Days must be an integer of at least 1","settings_saved":"Settings saved","forget_undo_done":"Memory and its quotes restored","forget_undo_partial":"Only part came back: {0} restored, {1} deleted elsewhere, {2} purged, {3} other items missing","forget_undo_already":"These are already back, nothing to undo","forget_undo_done_mixed":"Undone: {0} restored, {1} were already back","forget_undo_expired":"This undo has expired; nothing can be restored with it","raw_delete_plain":"Deleted","toast_close":"Close","settings_broken_hint":"The settings file cannot be read: the switches below are read-only until it is fixed (or removed to re-initialise).","export_markdown_done":"Readable Markdown backup exported","muse_default_name":"Assistant","muse_status_on":"Active","muse_status_off":"Paused","muse_card_soul":"Principles & Style","muse_card_global":"Global Memory","muse_card_workspace":"Workspace Memory","muse_no_workspace":"No active workspace","muse_chars":"chars","muse_unsaved":"Unsaved","muse_saved":"Saved","muse_about_identity":"About this file: Records its name, how it calls you, role, and style. Read every turn; edited only by you or when you explicitly ask. This note is not part of the file.","muse_about_soul":"About this file: Defines core principles, boundaries, and communication style. Injected every turn; edited only by you or when you explicitly ask. This note is not part of the file.","muse_about_global_memory":"About this file: Cross-workspace long-term memory. Put personal preferences under '## 关于你' and cross-project decisions under '## 跨项目记忆'. Injected as background every turn. This note is not part of the file.","muse_about_ws_memory":"About this file: Memory scoped to this workspace, stored under ~/.dsh/mind/workspaces/ so it never pollutes your Git repo. Injected as background every turn. This note is not part of the file.","muse_guide_desc":"Inspect persona & memory files injected for this session and recent activity.","muse_tab_docs":"Documents","muse_tab_raws":"Quotes","muse_tab_settings":"Settings","muse_empty_activity":"Model memory writes, quote searches and secret blocks show up here.","mind_right_tab":"Memory","mind_about_lead":"About this file: ","mind_about_summary":"What is this file?","mind_welcome_title":"Welcome to Memory & Persona","mind_welcome_body":"Useful details from your chats are saved automatically. This page shows what carries into future chats—just start chatting, and edit name or rules whenever you like.","mind_welcome_dismiss":"Got it","mind_group_global":"Global documents","mind_group_workspaces":"Workspace memories","mind_ws_empty":"Open any project workspace to manage its MEMORY.md here.","mind_ws_current":"Active","mind_ws_uncreated":"Not created","mind_ws_delete":"Delete","mind_ws_delete_title":"Delete project memory","mind_ws_delete_confirm":"Delete the project memory file (MEMORY.md) for \"{0}\"? This cannot be undone.","mind_ws_deleted":"Project memory deleted","mind_budget_over":"Exceeds standing prompt budget; extra text will be clipped","mind_mode_read":"Read","mind_mode_edit":"Edit","mind_dblclick_edit":"Double-click to edit","mind_set_core_title":"Core & Guardrails","mind_set_enable_desc":"Turning it off pauses long-term memory (MEMORY.md) loading, recording, and history search; persona and principles (IDENTITY/SOUL) remain active, and existing local files stay intact.","mind_set_dir_title":"Local storage directory","mind_set_dir_desc":"All Markdown files and verbatim logs live locally and never pollute your Git repos.","mind_set_secret_title":"Secret guardrails","mind_set_secret_desc":"Automatically blocks API keys, tokens, and private keys before any write.","mind_set_always_on":"Always on","mind_set_raw_title":"Verbatim quote retention (for mind_memory_search)","raw_slim_label":"Slim quotes","raw_slim_desc":"Automatically skip filler acknowledgements and greetings on write.","raw_keep_label":"Quote retention","raw_keep_desc":"Expired uncited quotes automatically move to the recycle bin.","raw_keep_days_opt":"By days","raw_keep_none":"Clear now","trash_days_label":"Recycle bin retention (days)","trash_days_desc":"0 keeps forever; older entries are purged automatically.","trash_days_unit":"days","mind_set_purge_desc":"Permanently removes quotes in the recycle bin; previews counts and cited items before clearing.","purge_trash":"Empty recycle bin","mind_set_export_title":"Backup & migration","export_md":"Export Markdown","mind_export_backup":"Backup database (mind.db)","mind_doc_identity_sub":"Identity & addressing","mind_scope_global_session":"Global session","mind_open_workbench":"Workbench","mind_insp_injected_title":"Injected documents","mind_insp_activity_title":"Recent activity","mind_edit_in_workbench":"Edit in workbench","mind_role_user":"You","mind_role_assistant":"Assistant","mind_raw_filter_user":"Mine","mind_raw_filter_all":"All chats","mind_raw_filter_trash":"Bin","mind_raw_search_clear":"Clear search","mind_raw_meta_time":"Recorded","mind_raw_meta_project":"Project","mind_raw_meta_session":"Session","mind_raw_meta_status":"Status","mind_raw_status_archived":"Archived (searchable anytime)","mind_raw_status_deleted":"In recycle bin (restorable)","mind_raw_empty_pick":"Select a quote on the left to read it in full.","mind_raw_empty":"No verbatim quotes yet. Finished turns are archived here for mind_memory_search.","mind_set_page_desc":"Memory read/write boundaries, status feedback, daily maintenance, and full-archive backups.","mind_export_md_desc":"Export all persona, memory documents, and topic shards into a single readable .md file.","mind_export_json_desc":"Exports documents and raws as JSON. Note: importing JSON only restores Markdown documents (not raws, timeline, or digests).","mind_export_backup_desc":"Creates a consistent copy of mind.db (raws, timeline, digests); use the .memora.gz archive above for one-click migration restore.","mind_export_btn":"Export","mind_backup_btn":"Back up","mind_import_json":"Restore documents from JSON","mind_import_json_desc":"Restores Markdown documents & topics only; does not restore raws, timeline, digests, or settings.","mind_import_btn":"Choose file","mind_import_title":"Import from JSON","mind_import_confirm":"Importing overwrites the matching Markdown documents (IDENTITY.md, SOUL.md, global and project MEMORY.md files, and topic shards). A pre-import snapshot is saved first, so you can undo it from consolidation snapshots. Continue?","mind_import_invalid":"That file is not a valid dsh-memora JSON export, so nothing was imported.","mind_import_done":"Imported {0} documents","mind_import_snapshot_saved":"Pre-import snapshot saved; undo any time","mind_import_undo_btn":"Undo import","err_settings_corrupt":"The settings file is corrupt; check panel-settings.json","mind_refresh":"Refresh","mind_fresh_badge":"Just updated","mind_act_reverted":"Reverted","mind_act_before":"Before","mind_act_after":"After","mind_act_section":"Target section","mind_act_appended":"Appended","mind_act_chars":"Length change","mind_act_truncated":"Over the standing injection budget; the tail is not injected.","mind_act_query":"Query","mind_act_days":"Range ({0})","mind_act_hits":"{0} hits","mind_act_guard_target":"Blocked target","mind_act_guard_rule":"Rule","mind_act_revert":"Revert","mind_act_reverting":"Reverting…","mind_quick_target_ws":"This project","mind_quick_target_global":"Global","mind_quick_placeholder":"Jot down a rule, or #topic note to file a shard…","mind_quick_placeholder_target":"Note to {0}, or #topic…","mind_quick_saved":"Saved to {0} memory","mind_quick_view":"View","mind_quick_send":"Save","mind_quick_sending":"Saving…","mind_md_empty":"Nothing here yet. Double-click or switch to Edit to start writing…","mind_fmt_bold":"Bold","mind_fmt_italic":"Italic","mind_fmt_h1":"Heading 1","mind_fmt_h2":"Heading 2","mind_fmt_h3":"Heading 3","mind_fmt_ul":"Bullet list","mind_fmt_code":"Inline code","mind_fmt_bold_sample":"bold text","mind_fmt_italic_sample":"italic text","mind_fmt_code_sample":"code","mind_mode_split":"Split","mind_discard_draft":"Discard","mind_doc_filter_placeholder":"Filter docs and topics…","mind_doc_filter_empty":"No matching documents or topics","mind_outline_label":"Outline","mind_back_to_parent":"Back to MEMORY.md","mind_pinned_hint":"Pinned: preserved first when trimming","mind_topics_label":"Topic shards","mind_topic_expand":"Expand topic shards","mind_topic_collapse":"Collapse topic shards","mind_topics_badge":"{0} topic shards","mind_topic_new":"New topic","mind_topic_new_title":"New topic shard","mind_topic_new_sub":"Stored separately under topics/ so it never crowds standing MEMORY.md.","mind_topic_scope_label":"Scope","mind_topic_scope_global":"Global topic","mind_topic_scope_ws":"Project topic: {0}","mind_topic_name_label":"Topic name","mind_topic_name_placeholder":"e.g. deployment, database, style-guide","mind_topic_path_preview":"File path: topics/{0}.md","mind_topic_create_btn":"Create and edit","mind_topic_created":"Created topic {0}.md","mind_topic_delete":"Delete topic","mind_topic_delete_title":"Delete topic shard","mind_topic_delete_confirm":"Delete topic shard \"{0}.md\"? This cannot be undone.","mind_topic_deleted":"Topic shard deleted","mind_about_topic":"About this file: An L1 topic shard under topics/*.md. It does not consume standing prompt budget every turn and is retrieved on demand. This note is not part of the file.","err_invalid_topic":"Invalid topic name. Enter letters, numbers, or words.","mind_consolidate_btn":"Consolidate","mind_consolidate_slim_btn":"Slim & tidy","mind_consolidate_title":"Memory consolidation preview","mind_consolidate_sub":"100% local deterministic cleanup with zero model tokens. Merged old lines stay in timeline history and can be undone at any time.","mind_consolidate_scope_current":"Current scope","mind_consolidate_scope_all":"All workspaces","mind_consolidate_stat_chars":"Projected chars","mind_consolidate_stat_dedup":"Deduplicated","mind_consolidate_stat_shards":"Sharded topics","mind_consolidate_stat_facts":"Facts synced","mind_consolidate_retired_title":"Duplicate lines to retire","mind_consolidate_shards_title":"Oversized sections to shard","mind_consolidate_clean":"Memory files are already clean with no duplicates or oversized sections. You can still run fact sync and local index optimization.","mind_consolidate_over_budget_remaining":"{0} is still near or over the budget limit, but the remaining entries are pinned/protected or too few to split out automatically. Manually trim them or move them into a topic.","mind_consolidate_confirm":"Apply consolidation","mind_consolidate_confirm_no_changes":"Sync facts and check index","mind_consolidate_running":"Consolidating…","mind_consolidate_done":"Consolidated: {0} deduplicated, {1} sharded, {2} facts synced","mind_consolidate_noop":"Index optimization and fact check complete; documents unchanged","mind_consolidate_old":"Retired","mind_consolidate_kept":"Kept","muse_tab_timeline":"Timeline","mind_tl_search_placeholder":"Search subject, attribute, or decision…","mind_tl_filter_active":"Active","mind_tl_filter_superseded":"History","mind_tl_filter_all":"All","mind_tl_scope_all":"All projects","mind_tl_scope_global":"Global memory","mind_tl_scope_ws":"Project","mind_tl_updated":"Conclusion updated; older versions are kept.","mind_tl_revise_btn":"Update","mind_tl_revise_placeholder":"Enter the new conclusion (multi-line supported); older versions are kept…","mind_tl_pin_btn":"Pin","mind_tl_unpin_btn":"Unpin","mind_tl_pinned_tag":"Pinned","mind_tl_versions":"{0} versions","mind_tl_status_active":"Active","mind_tl_status_superseded":"Superseded","mind_tl_valid_from":"Valid since {0}","mind_tl_valid_range":"{0} to {1}","mind_tl_rail_title":"Version history","mind_tl_sources_title":"Source verbatim quotes","mind_tl_jump_raw":"Open in Quotes","mind_tl_src_expand":"Show full quote","mind_tl_src_collapse":"Collapse","mind_tl_empty":"No long-term conclusions yet. Record them in chat or organize your documents to populate this timeline.","mind_tl_empty_history":"No historical versions yet. Updating a conclusion or marking it outdated keeps older versions here.","mind_tl_empty_filtered":"No conclusions match the current filters. Try another month or turn off \"Changed only\".","mind_tl_empty_pick":"Select a conclusion on the left to see its version history and sources.","mind_raw_filter_digests":"Digests","mind_raw_days_all":"Any time","mind_raw_days_7":"Last 7d","mind_raw_days_30":"Last 30d","mind_raw_meta_match":"Matched by","mind_raw_match_keyword":"Segmented keyword","mind_raw_match_semantic":"Local semantic vector","mind_raw_match_hybrid":"Keyword + semantic hybrid","mind_raw_scope_label":"Search result groups","mind_raw_scope_exact":"Exact match","mind_raw_scope_related":"Related","mind_raw_scope_all":"All matches","mind_raw_scope_loading":"Searching semantic matches…","mind_raw_search_placeholder_digest":"Search digests, files, or commands…","mind_raw_scope_exact_empty":"No exact matches.","mind_raw_scope_related_empty":"No semantically related results.","mind_raw_show_related":"View {0} semantically related results","raw_search_placeholder_scope":"Searching: {0}…","raw_search_placeholder_trash":"Search recycle bin…","raw_search_placeholder_retired":"Search outdated quotes…","mind_raw_also_search_assistant":"Also search assistant replies","mind_raw_load_related_more":"Load more semantic matches","mind_raw_mode_exact":"Exact","mind_raw_mode_hybrid":"Hybrid","mind_raw_hybrid_pool_hint":"Hybrid relevance order (candidate-pool paging)","mind_raw_try_hybrid":"Try hybrid search","mind_raw_since_label":"Start date","mind_raw_until_label":"End date","mind_raw_date_custom":"Custom range","mind_raw_date_clear":"Clear date range","mind_raw_context_expand":"Show ±2 surrounding turns","mind_raw_context_collapse":"Hide context","mind_raw_context_current":"Current quote","mind_raw_context_empty":"No surrounding turns.","mind_tl_src_tombstone_deleted":"Quote deleted","mind_tl_src_tombstone_retired":"Quote retired","mind_tl_src_tombstone_missing":"Quote purged","mind_digest_empty":"No engineering digests yet. File edits, commands, and error fixes are archived here automatically.","mind_digest_empty_pick":"Select an engineering digest on the left to view touched files and entities.","mind_digest_entities":"Linked files & entities","mind_digest_search_entity":"Search entity","mind_cmdk_trigger":"Jump","mind_cmdk_placeholder":"Search documents, topics, timeline conclusions, quotes, digests, or run actions…","mind_cmdk_empty":"No matching results or actions","mind_cmdk_group_actions":"Quick actions","mind_cmdk_group_docs":"Documents & topics","mind_cmdk_group_nav":"Navigation","mind_set_proactive_label":"Proactive historical recall","mind_set_proactive_desc":"Pulls relevant topics and long-term conclusions when a chat touches earlier topics, with built-in relevance gating so unrelated chats stay uninterrupted.","mind_set_maint_title":"Consolidation & Index Health","mind_set_consolidate_label":"Memory consolidation","mind_set_consolidate_desc":"Zero-LLM local deduplication, automatic section sharding into topics/*.md, and SQLite maintenance.","mind_set_consolidate_btn":"Tidy documents","mind_set_actions_hint":"Clean legacy tables: backs up first, then drops unused tables from older versions; Run maintenance: syncs ledgers, backfills search indexes, and runs routine upkeep.","mind_set_tools_label":"Memory tools","mind_set_tools_ok":"Memory tools registered for the model ({0}/{1})","mind_set_tools_off":"Memory tools not fully registered ({0}/{1}); the model cannot write memory","mind_set_tools_unknown":"Memory tool status unavailable","mind_insp_topics_title":"Active topic shards","mind_insp_tidy_btn":"Tidy","mind_insp_view_timeline":"View in Timeline","mind_act_cons_summary":"Consolidation summary","mind_act_cons_shards":"Sharded topics","mind_act_fact_value":"Fact decision","mind_act_import_summary":"Import summary","mind_act_delete_target":"Deleted target","mind_session_mode_label":"Session memory mode","mind_session_mode_normal":"Normal","mind_session_mode_read_only":"Read only","mind_session_mode_no_recall":"Record only","mind_session_mode_paused":"Paused","mind_session_mode_hint":"Normal = remember and recall; Read only = keep reading and recalling without new recording or model writes; Record only = save without recalling; Paused = neither save nor recall.","mind_session_mode_saved":"Session mode switched to \"{0}\"","mind_session_mode_legend":"Read only = use existing memory without new writes; Record only = save without recalling; Paused = neither save nor recall","mind_disable_global_confirm_title":"Pause memory for all sessions?","mind_disable_global_confirm_text":"Turning this off pauses memory across all projects and sessions. To pause only this chat, use Session Memory Mode in the right sidebar.","mind_disable_global_confirm_btn":"Pause globally","mind_global_enabled_toast":"Global memory enabled","mind_global_paused_toast":"Memory reading and recording are paused for all projects; existing local files are intact","mind_insp_recalled_title":"Old memories recalled this turn","mind_insp_recalled_empty":"No old memories recalled this turn yet.","mind_insp_recalled_retired":"Retired","mind_recall_mark_stale":"Outdated","mind_insp_recall_kind_raw":"Quote","mind_insp_recall_kind_fact":"Conclusion","mind_insp_recall_kind_digest":"Digest","mind_insp_recall_kind_topic":"Topic","mind_recall_retired_done":"Marked outdated; it will not be used next turn.","mind_reminders_tidy":"Preview & tidy","mind_reminders_multi":"{0} is using {1}% of its budget; {2} documents are over the tidy threshold. Preview & tidy.","mind_raw_filter_active":"Active","mind_raw_filter_retired":"Outdated","mind_raw_status_filter":"Status filters","raw_retired_empty":"No outdated quotes.","raw_retire_btn":"Mark outdated","raw_unretire_btn":"Restore","raw_retire_done":"Marked outdated; search will skip it.","raw_unretire_done":"Quote restored.","raw_promote_btn":"Save to memory","raw_promote_title":"Save to memory","raw_promote_sub":"Save this quote into a memory document, a topic, or a timeline conclusion.","raw_promote_target_label":"Save to","raw_promote_target_global":"Global memory","raw_promote_target_workspace":"Current project memory","raw_promote_target_topic":"Topic","raw_promote_target_timeline":"Timeline conclusion","raw_promote_topic_label":"Topic name","raw_promote_topic_ph":"e.g. deployment, communication style","raw_promote_topic_scope_label":"Topic scope","raw_promote_topic_global":"Global topic","raw_promote_topic_workspace":"Project topic: {0}","raw_promote_subject_label":"Subject","raw_promote_predicate_label":"Conclusion name","raw_promote_predicate_ph":"e.g. long-term decision, deployment rule","raw_promote_submit":"Save","raw_promote_done":"Saved to memory.","raw_promote_done_timeline":"Saved as a timeline conclusion with this source attached.","raw_promote_need_topic":"Enter a topic name.","raw_promote_need_workspace":"No project workspace is open, so project memory is unavailable.","raw_promote_preview":"Will write: {0}","raw_cleanup_done_detail":"Cleaned {0}: {1} filler/empty items and {2} expired uncited AI replies. Restore them from the recycle bin.","mind_raw_status_retired":"Marked outdated (excluded from search, restorable)","mind_digest_scope_current":"Current project","mind_digest_scope_all":"All projects","mind_digest_files_count":"{0} files","mind_digest_badge_tests_ok":"Tests passed","mind_digest_badge_tests_fail":"Tests failed","mind_digest_badge_build_ok":"Build passed","mind_digest_badge_build_fail":"Build failed","mind_digest_badge_fixed":"Fixed","mind_digest_badge_retired":"Outdated","mind_digest_badge_errors":"{0} errors","mind_digest_turns_title":"Conversation that triggered this turn","mind_digest_turns_hint":"Click a turn to open its quote detail","mind_digest_commands_title":"Key commands run","mind_digest_deliverables_title":"Deliverables","mind_digest_errors_title":"Problems hit","mind_digest_files_title":"Files touched","mind_digest_save_memory":"Save to project memory","mind_digest_save_memory_global":"Save to global memory","mind_digest_save_memory_done":"Saved to the memory document.","mind_digest_save_memory_other":"This digest belongs to another project; switch to that project first.","mind_digest_retire_btn":"Mark outdated","mind_digest_unretire_btn":"Restore","mind_digest_retired_done":"Marked outdated.","mind_digest_unretired_done":"Restored.","mind_digest_delete_title":"Delete engineering digest","mind_digest_delete_confirm":"Delete this engineering digest? This cannot be undone.","mind_digest_deleted_done":"Engineering digest deleted.","mind_tl_only_changed":"Changed only","mind_tl_month_all":"All months","mind_tl_show_older":"Show {0} earlier versions","mind_tl_hide_older":"Hide earlier versions","mind_tl_retract_btn":"Mark outdated","mind_tl_restore_btn":"Restore","mind_tl_retract_confirm_title":"Mark this conclusion as stale?","mind_tl_retract_confirm_docs":"Matching entries will also be removed from: {0} (restored together if you undo).","mind_tl_retract_confirm_no_docs":"Marks as stale in the timeline only; no memory documents will be changed.","mind_tl_retract_sync_docs_chk":"Also remove matching entry from memory documents","mind_tl_retracted_doc_done":"Marked stale and removed from {0} doc(s); restore from History to bring both back.","mind_tl_restored_doc_done":"Conclusion and matching document entry restored.","mind_tl_retracted_done":"Marked outdated; restore it under History if needed.","mind_tl_restored_done":"Conclusion restored.","mind_tl_open_doc_btn":"Open source document →","mind_tl_more_actions":"More actions","mind_tl_versions_total":"{0} versions","mind_tl_merged_versions":"{0} identical automatic records merged into this version","mind_tl_show_raw_history":"Show raw audit trail ({0} records)","mind_tl_hide_raw_history":"Hide raw audit trail","mind_tl_write_doc":"Also write into the memory document","mind_tl_scope_label":"Belongs to","mind_tl_subject_suggest_label":"Pick a section from this document","mind_tl_predicate_suggest_label":"Existing items","mind_tl_update_hint":"An active entry already exists; saving creates version {0} and keeps older versions.","mind_consolidate_kind_duplicate":"Duplicate · merged by default","mind_consolidate_kind_conflict":"Possible conflict · confirm","mind_consolidate_check_label":"Merge this old line","mind_consolidate_trash_retired":"Also move {0} outdated quotes into the recycle bin (restorable)","mind_consolidate_trash_done":"Moved {0} outdated quotes into the recycle bin","mind_consolidate_protected":"{0} protected lines skipped and left untouched.","mind_consolidate_protected_labels":"Protected labels: {0}","mind_consolidate_moves_title":"Lines to move into topics","mind_consolidate_move_line":"{0} lines · {1} chars","mind_consolidate_move_target":"Move to {0} → topics/{1}.md","mind_consolidate_snapshots_title":"Undoable consolidation snapshots","mind_consolidate_snapshots_toggle":"Recent undoable records ({0})","mind_consolidate_snapshots_empty":"No consolidation snapshots yet.","mind_consolidate_undo_btn":"Undo this consolidation","mind_consolidate_undo_older":"Undo this snapshot","mind_consolidate_undo_done":"Consolidation undone; documents restored.","mind_snapshot_kind_consolidate":"Consolidation","mind_snapshot_kind_dream":"Deep Dream","mind_snapshot_kind_import":"JSON import restore","mind_snapshot_kind_pre_undo":"Auto-backup before undo","mind_snapshot_scope_global":"Global memory","mind_snapshot_scope_project":"Project: {0}","mind_snapshot_files_more":"{0} and {1} files","mind_snapshot_dream_summary_ops":"{0} verification updates","mind_snapshot_files_count":"{0} files","mind_snapshot_pre_undo_summary":"Restore state before undo","mind_snapshot_pre_undo_target":"Restore before undo · original {0}","mind_snapshot_inspect_btn":"View changes","mind_snapshot_inspect_hide":"Hide changes","mind_snapshot_inspect_loading":"Computing line diff…","mind_snapshot_inspect_error":"Failed to load diff: {0}","mind_snapshot_inspect_retry":"Retry","mind_snapshot_diff_title":"Changes Undo will make","mind_snapshot_diff_dir":"Compare: current file → snapshot content","mind_snapshot_diff_legend_del":"- Removed by Undo (current content)","mind_snapshot_diff_legend_add":"+ Restored by Undo (snapshot content)","mind_snapshot_diff_scope_note":"Restores full files, not just a single edit. Current files are backed up automatically first.","mind_snapshot_diff_risk_warn":"These files were modified after this snapshot. Undo will overwrite those later edits (a backup is saved first).","mind_snapshot_diff_unchanged":"Matches snapshot — Undo leaves this file unchanged","mind_snapshot_diff_unchanged_missing":"File no longer exists — nothing to undo","mind_snapshot_diff_skipped_large":"File is too large for inline diff; Undo will still apply the action above.","mind_snapshot_diff_skipped_unreadable":"Current file could not be read for diff; Undo will still apply the action above.","mind_snapshot_diff_skipped_budget":"Diff budget exceeded; inline diff omitted for this file. Undo still applies to the full file.","mind_snapshot_diff_truncated":"Some changes are hidden ({0} lines omitted). Undo still applies to the full file.","mind_snapshot_diff_confirm_btn":"Confirm undo snapshot","mind_snapshot_diff_empty":"No files will be changed by this snapshot.","mind_snapshot_status_overwrite":"Overwrite","mind_snapshot_status_delete":"Delete file","mind_snapshot_status_recreate":"Recreate file","mind_snapshot_status_unchanged":"Unchanged","mind_snapshot_undo_confirm_title":"Undo this snapshot?","mind_snapshot_undo_confirm_note":"Undo restores the listed files to the full content saved in this snapshot, not just a single edit. Later manual edits or other consolidation/verification changes to the same files will be overwritten. Current files are backed up automatically before restoring.","mind_snapshot_undo_confirm_note_dream":"Undo restores the listed files to their full content before this Deep Dream run, overwriting any later edits to those files. Current files are backed up automatically. Note: the Deep Dream cursor will not rewind with the files, so already-reviewed quotes will not be automatically re-checked.","mind_snapshot_action_overwrite":"Overwrite","mind_snapshot_action_delete":"Delete file","mind_snapshot_undo_confirm_btn":"Confirm undo","mind_consolidate_applied_title":"Consolidation applied","mind_consolidate_snapshot_id":"Snapshot: {0}","mind_consolidate_snapshot_summary":"{0} deduplicated · {1} shards · {2} facts synced · {3} files","mind_consolidate_snapshot_import":"Pre-import snapshot · {0} files","mind_consolidate_no_snapshot":"No snapshot was created (documents may be unchanged).","mind_consolidate_close":"Done","mind_consolidate_conflict_note":"Possible conflicts are unchecked by default; review before merging.","mind_set_daily_title":"Daily switches","mind_set_basic_title":"Basic settings","mind_set_archive_title":"Full Archive Backup & Restore","mind_set_advanced_title":"Advanced & Diagnostics","mind_set_auto_consolidate_label":"Auto-consolidation","mind_set_auto_consolidate_desc":"While idle, runs only low-risk deterministic maintenance (safe duplicate merging, oversized section splitting, and local index upkeep), without an LLM; conflicts, pins, and protected labels are never auto-changed.","mind_set_snapshots_count":"Recent undoable records ({0})","mind_archive_export":"One-click full backup (.memora.gz)","mind_archive_export_desc":"Pack all Markdown, topics, and mind.db into one .memora.gz for migration or long-term archive.","mind_archive_export_btn":"Back up now","mind_archive_import":"Restore from full archive (.memora.gz)","mind_archive_import_desc":"Choose an archive to overwrite current documents and database; the current data folder is backed up first.","mind_archive_import_btn":"Choose archive","mind_archive_export_done":"Full archive saved","mind_archive_import_title":"Restore from full archive","mind_archive_import_confirm":"Restore overwrites all current documents and the local database. The current data folder is backed up first. Continue?","mind_archive_import_done":"Restored {0} documents","mind_archive_backup_notice":"Pre-restore backup: {0}","mind_archive_invalid":"This file is not a valid .memora.gz archive; nothing was restored.","mind_archive_busy":"Restoring…","mind_set_idle_label":"Idle silent maintenance","mind_set_idle_desc":"Background upkeep while idle (ledger sync, index tuning, and retention cleanup); automatic document consolidation is controlled by the Auto-consolidation switch above.","mind_set_dir_open":"Open folder","mind_set_dir_copy":"Copy path","mind_set_dir_opened_hint":"Open this folder in your file manager: {0}","mind_set_dir_opened":"Opened the memory folder in your file manager.","mind_set_path_copied":"Local folder path copied.","mind_set_copy_fallback":"Copy unavailable; copy this path manually: {0}","mind_set_slim_title":"Automatic slimming","mind_set_ai_slim_label":"AI long-reply slimming age (days)","mind_set_ai_slim_desc":"AI replies older than this only have their uncited parts unloaded.","mind_set_ai_slim_policy":"Your own words, engineering digests, and cited quotes are kept forever; only expired uncited AI replies are unloaded.","mind_set_ai_slim_saved":"Now {0} days; only expired uncited AI replies will be unloaded.","mind_set_health_title":"Health check","mind_set_health_storage":"Disk used","mind_set_health_storage_desc":"Local model, quote database, and indexes live here.","mind_set_health_records":"Records","mind_set_health_records_val":"{0} quotes · {1} digests · {2} active conclusions","mind_set_health_search":"Local semantic search","mind_set_health_search_ready":"Ready","mind_set_health_search_loading":"Preparing","mind_set_health_search_off":"Not ready","mind_set_health_search_unknown":"Unknown","mind_set_health_last_maint":"Last silent maintenance: {0}","mind_set_health_never":"Not run yet","mind_set_health_topics":"Topic health","mind_set_health_topics_clean":"No broken links, unused, similar, or bloated topics found","mind_set_health_topics_more":"{0} more topic diagnostic(s) not shown","mind_set_health_topics_global":"Global memory","mind_set_health_topic_broken":"Broken topic link in {0}: {1}, line {2}: {3}","mind_set_health_topic_orphan":"Unused topic in {0}: \"{1}\" (not linked, no hits in 30 days, {2} days old)","mind_set_health_topic_similar":"Similar topic names in {0}: \"{1}\" and \"{2}\" ({3}% similar)","mind_set_health_topic_bloat_size":"Topic \"{1}\" in {0} exceeds {2} characters ({3} characters)","mind_set_health_topic_bloat_duplicates":"Topic \"{1}\" in {0} has {2} exact duplicate bullet(s) in one section","mind_set_health_topic_bloat_both":"Topic \"{1}\" in {0} exceeds {2} characters ({3} characters) and has {4} exact duplicate bullet(s) in one section","mind_set_cleanup_legacy_btn":"Clean legacy tables","mind_set_cleanup_legacy_confirm_title":"Clean legacy tables","mind_set_cleanup_legacy_confirm":"A backup is taken automatically before cleaning tables left by older versions and compacting free space. Existing memory is untouched. Continue?","mind_set_cleanup_legacy_done":"Cleanup done; reclaimed {0}.","mind_set_cleanup_legacy_nothing":"No legacy tables to clean.","mind_set_cleanup_backup_path":"Backup before cleanup: {0}","mind_set_maintenance_btn":"Run maintenance","mind_set_maintenance_done":"Index refreshed and health status updated.","mind_set_maintenance_running":"Running…","mind_set_cleanup_running":"Cleaning…","mind_set_export_human":"Export for reading","mind_set_export_backup_sec":"Full backup / restore","mind_set_export_docs_sec":"Export & restore documents (JSON)","mind_set_export_db_sec":"Full database backup (mind.db)","mind_set_import_snapshot_hint":"A restore snapshot is saved before import, so you can undo it at any time.","mind_cmdk_group_timeline":"Timeline conclusions","mind_cmdk_group_raws":"Quotes","mind_cmdk_group_digests":"Engineering digests","mind_cmdk_searching":"Searching all sources…","mind_cmdk_hint":"Type a keyword to search documents, topics, timeline, quotes, and digests together","mind_set_cleanup_legacy_confirm_action":"Clean tables now","mind_digest_badge_failed":"Failed","mind_digest_badge_ok":"Completed","mind_digest_badge_episode_turns":"{0} turns","mind_digest_badge_resolved_later":"Resolved later","mind_digest_badge_partially_fixed":"Partially fixed","mind_digest_badge_passed_without_edit":"Passed without edit","mind_digest_badge_reopened_later":"Reopened later","mind_digest_badge_code_drifted":"Code drifted","mind_digest_code_drifted_title":"Changed since this digest: {0}","mind_digest_fix_pairs_title":"Errors and fixes","mind_digest_fix_pair_files":"Modified {0}","mind_digest_badge_superseded_newer":"Superseded","mind_set_db_maint_title":"Database & index maintenance","mind_set_auto_record_label":"Let the model record new memories automatically","mind_set_auto_record_desc":"When on, new chats are recorded and the model may update MEMORY.md. When off, reading stays available without new recording; the model writes only when you explicitly ask, and manual workbench edits still work.","mind_set_disabled_by_master":"Paused with Enable memory; your original setting returns when you turn it back on.","mind_set_config_frozen":"Settings are currently unavailable; these switches stay visible but read-only.","mind_set_recall_preset_label":"Recall style","mind_set_recall_preset_desc":"Adjusts how strict relevance gating is; the underlying thresholds remain adaptive.","mind_set_recall_preset_restrained":"Restrained · highly relevant only","mind_set_recall_preset_balanced":"Balanced (default)","mind_set_recall_preset_active":"Active · more related memories","mind_set_recall_preset_saved":"Recall style saved","mind_set_embed_rebuilding":"Rebuilding index ({0}/{1}) · keyword fallback active","mind_set_rerank_label":"Cross-lingual reranker","mind_set_rerank_desc":"Runs a local second-stage cross-encoder (~36 MB) on proactive recall candidates to boost cross-lingual and paraphrase hits while cutting false injections; falls back seamlessly when unavailable.","mind_set_rerank_status_ready":"Local reranker ready","mind_set_rerank_status_loading":"Loading or downloading reranker · using base gate meanwhile","mind_set_rerank_status_idle":"Reranker on standby (wakes on demand, auto-unloads after 30 min idle)","mind_set_rerank_status_off":"Reranker off or unavailable · using base gate","mind_set_recall_muted":"{0} proactive recalls muted","mind_set_recall_muted_clear":"Restore muted recalls","mind_set_recall_mutes_cleared":"Restored all muted proactive recalls","mind_set_status_running":"Memory running","mind_set_status_paused":"Memory paused · existing local data is intact","mind_set_status_auto_record":"Auto-record on","mind_set_status_read_only":"Read only","mind_set_status_project":"Current project: {0}","mind_set_status_global_only":"No project open","mind_set_status_session_override":"This session: {0} (overrides global)","mind_set_status_session_normal":"This session: Normal","mind_set_status_restore_global":"Follow global again","mind_set_status_restored":"This session now follows the global setting","mind_set_consolidation_last":"Last tidy: {0}","mind_set_consolidation_safe_changes":"{0} low-risk changes ready","mind_set_consolidation_conflicts":"{0} conflicts need your decision","mind_set_consolidation_clean":"No conflicts waiting for review","mind_set_consolidation_empty":"Nothing to tidy yet — normal chats will start building memories","mind_set_consolidation_preview_btn":"Review conflicts","mind_set_recall_index_ready":"Local semantic index ready","mind_set_recall_index_loading":"Local semantic model preparing · keyword search is active","mind_set_recall_index_off":"Semantic index unavailable · keyword search is active","mind_set_recall_index_unknown":"Semantic index status unknown","mind_insp_recall_reason_hybrid":"Keyword and semantic match","mind_insp_recall_reason_semantic":"Semantically similar","mind_insp_recall_reason_keyword":"Matched keywords: {0}","mind_insp_recall_reason_rerank":"Cross-lingual rerank recall","mind_insp_recall_reason_rerank_confirmed":"Rerank confirmed","mind_insp_recall_reason_section":"Section \"{0}\"","mind_insp_recall_mute":"Do not bring this up again","mind_insp_recall_muted":"Muted; this item will not be proactively recalled again","mind_dream_title":"Deep Dream","mind_dream_desc":"Uses the selected model during idle windows to verify incremental quotes (error correction, supersession, relative date resolution). Creates a snapshot before every write for one-click undo.","mind_dream_model_label":"Dream model","mind_dream_model_off":"Off (disabled)","mind_dream_model_unavailable":"No LLM service is currently available from the host","mind_dream_effort_label":"Reasoning effort","mind_dream_effort_auto":"Auto default","mind_dream_auto_label":"Idle auto Deep Dream","mind_dream_auto_desc":"When enabled, runs automatically once every 24h when at least 15 new quotes exist (1h retry backoff on failure).","mind_dream_test_btn":"Test model (6 checks)","mind_dream_testing":"Testing…","mind_dream_run_btn":"Run now","mind_dream_running":"Running…","mind_dream_status_pass":"Pass {0}/{1}","mind_dream_status_warn":"Warn {0}/{1}","mind_dream_status_fail":"Fail {0}/{1}","mind_dream_snapshots_title":"Recent revertible Deep Dream snapshots","mind_dream_snapshots_hint":"Snapshots are kept for 14 days (up to 25 total across all kinds). Undo restores full file content.","mind_dream_snapshots_empty":"No revertible Deep Dream snapshots yet.","mind_dream_undo_btn":"Undo","mind_dream_undo_done":"Deep Dream reverted and original files restored","mind_dream_run_done":"Deep Dream finished: {0}","mind_dream_saved":"Deep Dream settings saved","mind_dream_detail_toggle":"View 6 check details","mind_dream_safety_veto":"Safety redline failed (veto)","mind_dream_usage_in":"In {0}","mind_dream_usage_out":"Out {0}","mind_dream_usage_cache":"Cache hit {0}","mind_dream_usage_total":"Total {0} tokens","mind_act_dream_summary":"Result","mind_act_dream_tokens":"Token usage","mind_topic_show_more":"Show {0} more","mind_topic_show_less":"Show fewer","mind_insp_topics_more":"+{0} more","mind_insp_topics_less":"Less","mind_act_created":"Created","mind_act_diff_title":"Line changes","mind_act_diff_summary":"+{0} / -{1} lines","mind_act_diff_more":"{0} more lines","mind_insp_recent_change":"Recent edit","mind_insp_actor_model":"Assistant","mind_insp_actor_user":"Manual","purge_trash_all_count":"Empty all {0}","trash_modal_title_all":"Empty recycle bin","trash_modal_title_batch":"Permanently delete selected","trash_modal_title_single":"Permanently delete quote","trash_modal_title_restore_all":"Restore all quotes","trash_modal_summary_all":"{0} quotes in bin; {1} can be cleared by default. Permanent deletion cannot be undone.","trash_modal_summary_all_cited":"{0} quotes in bin: {1} can be cleared by default; {2} are still cited by active timeline conclusions.","trash_modal_summary_batch":"{0} selected; {1} can be deleted by default. Permanent deletion cannot be undone.","trash_modal_summary_batch_cited":"{0} selected: {1} can be deleted by default; {2} are still cited by active timeline conclusions.","trash_modal_summary_single":"This quote will be permanently deleted. This cannot be undone.","trash_modal_summary_single_cited":"This quote is cited by {0} active conclusions. The conclusions stay intact, while their source will show as cleared.","trash_modal_policy_days":"Retention policy: auto-clean after {0} days (configurable in Settings → Advanced).","trash_modal_policy_forever":"Retention policy: keep forever (no auto-clean).","trash_modal_policy_broken":"Retention policy: settings file is unreadable. Fix it to adjust retention.","trash_modal_force_label":"Force clear these {0} cited quotes too (conclusions stay intact; source shows as cleared)","trash_modal_all_cited_hint":"All items are cited by active conclusions. Check the box above to force clear.","trash_modal_confirm_all":"Empty bin ({0})","trash_modal_confirm_partial":"Clear {0}","trash_modal_confirm_force_all":"Force clear all {0}","trash_modal_confirm_force_only":"Force clear {0}","trash_modal_confirm_single":"Delete permanently","trash_modal_confirm_single_cited":"Delete anyway","trash_modal_confirm_restore_all":"Restore all ({0})","trash_modal_restore_all_text":"All {0} quotes in the recycle bin will be restored to your library.","trash_restored_all":"Restored {0} quotes","trash_restored_batch":"Restored {0} quotes","trash_select_btn":"Select","trash_select_done":"Done","trash_select_all":"Select all","trash_unselect_all":"Deselect all","trash_select_count_title":"Selected {0} / loaded {1}","trash_restore_all_btn":"Restore all","trash_purge_selected_btn":"Delete","trash_cited_tag":"Cited","trash_cited_row_title":"Cited by {0} active timeline conclusions","trash_cited_meta_label":"Cited by","trash_cited_jump_title":"Open this conclusion in Timeline"}

    function fill(template, params) {
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, function (whole, name) {
        var value = params[name]
        return value === undefined || value === null ? whole : String(value)
      })
    }

    function localT(key, params) {
      var template = ZH[key]
      if (template === undefined) return key
      return fill(template, params)
    }

    function errorTextOf(payload, t) {
      if (payload && typeof payload.code === 'string') {
        var key = 'err_' + payload.code
        if (ZH[key] !== undefined) return t(key)
      }
      if (payload && typeof payload.message === 'string' && payload.message !== '') return payload.message
      if (payload && typeof payload.error === 'string' && payload.error !== '') return payload.error
      return t('error_body')
    }

    function fileStamp(withTime) {
      var d = new Date()
      function pad(n) { return String(n).padStart(2, '0') }
      var date = String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate())
      return withTime ? date + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) : date
    }

    async function saveWithPickerOrDownload(options) {
      var suggestedName = options.suggestedName
      var ext = options.ext
      var mime = options.mime
      var getBlob = options.getBlob
      if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
        var accept = {}
        accept[mime] = [ext]
        var handle
        try {
          handle = await window.showSaveFilePicker({
            suggestedName: suggestedName,
            types: [{ description: options.description || ext, accept: accept }],
          })
        } catch (error) {
          if (error && error.name === 'AbortError') return false
          throw error
        }
        var picked = await getBlob()
        if (!picked) return false
        var writable = await handle.createWritable()
        try {
          await writable.write(picked)
          await writable.close()
        } catch (error) {
          try { await writable.abort() } catch {}
          throw error
        }
        return true
      }
      var blob = await getBlob()
      if (!blob) return false
      var url = URL.createObjectURL(blob)
      var a = document.createElement('a')
      a.href = url
      a.download = suggestedName
      document.body.appendChild(a); a.click(); a.remove()
      setTimeout(function () { URL.revokeObjectURL(url) }, 0)
      return true
    }

    function focusableIn(container) {
      if (!container || typeof container.querySelectorAll !== 'function') return []
      var nodes = container.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')
      return Array.prototype.slice.call(nodes).filter(function (el) {
        if (!el || el.getAttribute('aria-hidden') === 'true') return false
        if (el.getAttribute('aria-disabled') === 'true') return false
        return true
      })
    }
    function safeFocusNoScroll(el) {
      if (!el || typeof el.focus !== 'function') return
      try {
        el.focus({ preventScroll: true })
      } catch (e) {
        try { el.focus() } catch (e2) {}
      }
    }
    function focusFirstIn(container, preferredSelector) {
      if (!container) return null
      var preferred = preferredSelector && typeof container.querySelector === 'function' ? container.querySelector(preferredSelector) : null
      var first = preferred || focusableIn(container)[0] || container
      safeFocusNoScroll(first)
      return first
    }
    function trapDialogFocus(container, event) {
      if (!event || event.key !== 'Tab') return false
      var items = focusableIn(container)
      if (items.length === 0) {
        if (event.preventDefault) event.preventDefault()
        if (container && container.focus) container.focus()
        return true
      }
      var first = items[0]
      var last = items[items.length - 1]
      var active = typeof document !== 'undefined' ? document.activeElement : null
      var inside = !active || !container || typeof container.contains !== 'function' ? true : container.contains(active)
      if (event.shiftKey) {
        if (active === first || !inside) { if (event.preventDefault) event.preventDefault(); if (last.focus) last.focus(); return true }
      } else if (active === last || !inside) {
        if (event.preventDefault) event.preventDefault(); if (first.focus) first.focus(); return true
      }
      return false
    }
    function restoreFocusTo(element) {
      if (!element || typeof element.focus !== 'function') return null
      if (element.disabled === true || element.getAttribute('aria-disabled') === 'true') return null
      safeFocusNoScroll(element)
      return element
    }

    function formatRelative(ts, now, t) {
      if (!ts) return t('never')
      var diff = Math.max(0, now - ts)
      var min = 60000, hour = 3600000, day = 86400000, week = 7 * day, month = 30 * day
      if (diff < min) return t('time_just_now')
      if (diff < hour) return t('time_minutes', { 0: Math.floor(diff / min) })
      if (diff < day) return t('time_hours', { 0: Math.floor(diff / hour) })
      if (diff < week) return t('time_days', { 0: Math.floor(diff / day) })
      if (diff < month) return t('time_weeks', { 0: Math.floor(diff / week) })
      return t('time_months', { 0: Math.floor(diff / month) })
    }

    function formatDate(ts) {
      if (!ts) return '—'
      var d = new Date(ts)
      return (d.getMonth() + 1) + '-' + String(d.getDate()).padStart(2, '0')
    }
    function formatFullDate(ts) { return ts ? new Date(ts).toLocaleString() : '—' }
    function shortMonthDay(ts) {
      if (!ts) return '—'
      var d = new Date(ts)
      return String(d.getMonth() + 1).padStart(2, '0') + '.' + String(d.getDate()).padStart(2, '0')
    }

    function statusChips(status, t) {
      if (!status) return []
      var chips = []
      if (status.vector === 'on') chips.push({ key: 'vector', label: t('status_vector_on'), tone: 'ok' })
      else if (status.vector === 'off') chips.push({ key: 'vector', label: t('status_vector_off'), tone: 'warn' })
      else chips.push({ key: 'vector', label: t('status_vector_unknown'), tone: 'warn' })
      if (status.db === 'error') chips.push({ key: 'db', label: t('status_db_error'), tone: 'error' })
      else chips.push({ key: 'db', label: t('status_db_ok'), tone: 'ok' })
      return chips
    }

    function hostWorkspacesOf(props) {
      var workspaces = typeof props.useWorkspaces === 'function' ? props.useWorkspaces(function (state) { return state }) : undefined
      var items = workspaces && Array.isArray(workspaces.items) ? workspaces.items : []
      var out = []
      var seen = {}
      items.forEach(function (item) {
        if (!item || typeof item.path !== 'string' || item.path === '') return
        if (seen[item.path]) return
        seen[item.path] = true
        var label = typeof item.title === 'string' && item.title !== ''
          ? item.title
          : (typeof item.name === 'string' ? item.name : '')
        out.push({ path: item.path, name: label })
      })
      return out
    }

    function workspaceOf(props) {
      var sessions = typeof props.useSessions === 'function' ? props.useSessions(function (state) { return state }) : undefined
      var rows = sessions && sessions.byId ? Object.keys(sessions.byId).map(function (id) { return sessions.byId[id] }) : []
      var shown = rows.find(function (row) {
        return row && (row.retainedBy && row.retainedBy.mainView > 0) && typeof row.cwd === 'string' && row.cwd !== ''
      })
      return shown ? shown.cwd : undefined
    }

    function sessionIdOf(props) {
      var sessions = typeof props.useSessions === 'function' ? props.useSessions(function (state) { return state }) : undefined
      var ids = sessions && sessions.byId ? Object.keys(sessions.byId) : []
      var rows = ids.map(function (id) { return { id: id, row: sessions.byId[id] } })
      var shown = rows.find(function (row) {
        return row.row && (row.row.retainedBy && row.row.retainedBy.mainView > 0) && typeof row.id === 'string' && row.id !== ''
      })
      return shown ? shown.id : ''
    }

    function highlightText(text, queryText) {
      var value = String(text == null ? '' : text)
      var q = String(queryText || '').trim().toLowerCase()
      if (!q) return value
      var lower = value.toLowerCase(), nodes = [], from = 0, at = lower.indexOf(q)
      while (at >= 0) {
        if (at > from) nodes.push(value.slice(from, at))
        nodes.push(h('mark', { key: 'mark-' + at }, value.slice(at, at + q.length)))
        from = at + q.length; at = lower.indexOf(q, from)
      }
      if (from < value.length) nodes.push(value.slice(from))
      return nodes.length ? nodes : value
    }

    /**
     * Pick a readable excerpt from a long quote for the collapsed Timeline source card.
     * Prefers the paragraph that shares terms with the conclusion, falls back to the
     * leading characters, and trims cut edges so inline Markdown stays well-formed.
     */
    function focusQuoteExcerpt(rawText, focusQuery, maxChars) {
      var text = String(rawText == null ? '' : rawText)
      var limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 240
      if (text.length <= limit) return text
      var query = String(focusQuery == null ? '' : focusQuery)
      var tokens = []
      var seen = {}
      function addToken(raw) {
        var tok = String(raw || '').toLowerCase()
        if (tok === '' || seen[tok]) return
        seen[tok] = true
        tokens.push(tok)
      }
      var asciiRe = /[A-Za-z0-9_]{3,}/g
      var m
      while ((m = asciiRe.exec(query)) !== null) {
        if (tokens.length >= 12) break
        addToken(m[0])
      }
      var cjkRe = /[\u3400-\u9fff]{2,}/g
      while ((m = cjkRe.exec(query)) !== null) {
        if (tokens.length >= 12) break
        addToken(m[0])
      }
      if (tokens.length === 0) {
        var leadOnly = alignExcerptBounds(text, 0, Math.min(text.length, limit), Infinity, limit)
        var leadText = trimUnclosedInlineMd(text.slice(leadOnly.start, leadOnly.end), '')
        return leadText + (leadOnly.end < text.length ? '…' : '')
      }

      // Paragraphs keep their offsets in the original text.
      var paragraphs = []
      var re = /[^\r\n]+/g
      while ((m = re.exec(text)) !== null) {
        var para = m[0]
        if (para.trim() === '') continue
        // Mask link targets with same-length spaces so match offsets stay aligned
        // with the raw text (file paths must not influence scoring).
        var visible = para.replace(/\[([^\]]+)\]\([^)]*\)/g, function (whole, label) {
          var pad = Math.max(0, whole.length - label.length)
          return label + new Array(pad + 1).join(' ')
        })
        paragraphs.push({ start: m.index, end: m.index + para.length, visible: visible })
      }
      var best = null
      for (var pi = 0; pi < paragraphs.length; pi += 1) {
        var para = paragraphs[pi]
        var haystack = para.visible.toLowerCase()
        var hits = []
        for (var ti = 0; ti < tokens.length; ti += 1) {
          var at = haystack.indexOf(tokens[ti])
          if (at >= 0) hits.push(at)
        }
        if (hits.length === 0) continue
        if (best === null || hits.length > best.score) {
          hits.sort(function (a, b) { return a - b })
          best = { score: hits.length, start: para.start, firstHit: hits[0] }
        }
      }

      var start = 0
      var end = limit
      var leadEllipsis = false
      var tailEllipsis = true
      // Focus on the matching paragraph; also focus inside a single long paragraph
      // when its hit lies beyond the leading window.
      if (best !== null && (best.start > 0 || best.firstHit >= limit)) {
        var hitOffset = best.firstHit
        var paraStart = best.start
        if (paraStart > 0 && hitOffset < limit * 0.6) {
          start = paraStart
        } else {
          start = paraStart + hitOffset - Math.floor(limit * 0.3)
        }
        if (start < 0) start = 0
        end = Math.min(text.length, start + limit)
        if (end >= text.length) tailEllipsis = false
        leadEllipsis = start > 0
      }
      // Never begin or end a window inside a Markdown link or backtick code span.
      var hitPos = best !== null ? best.start + best.firstHit : Infinity
      var aligned = alignExcerptBounds(text, start, end, hitPos, limit)
      start = aligned.start
      end = aligned.end
      leadEllipsis = start > 0
      tailEllipsis = end < text.length
      var slice = text.slice(start, end)
      var trimmed = trimUnclosedInlineMd(slice, text.slice(0, start))
      if (trimmed === '') {
        leadEllipsis = false
        var fallback = alignExcerptBounds(text, 0, Math.min(text.length, limit), Infinity, limit)
        start = fallback.start
        end = fallback.end
        tailEllipsis = end < text.length
        trimmed = trimUnclosedInlineMd(text.slice(start, end), '')
      }
      return (leadEllipsis ? '…' : '') + trimmed + (tailEllipsis ? '…' : '')
    }

    /** Inline spans (Markdown links and backtick code) an excerpt window must never cut. */
    function inlineProtectedSpans(text) {
      var spans = []
      var re = /(\[[^\]]+\]\([^)]+\)|``(?:[^`\n]|`(?!`))+``|`[^`\n]+`)/g
      var m
      while ((m = re.exec(text)) !== null) {
        spans.push({ start: m.index, end: m.index + m[0].length, kind: m[0].charAt(0) === '[' ? 'link' : 'code' })
      }
      return spans
    }

    /**
     * Slide an excerpt window's edges out of any Markdown link or code span they landed in.
     * A start inside a span jumps past it when the matched phrase still fits (or back to its
     * opening marker otherwise); an end inside a span pulls back before its opening marker.
     */
    function alignExcerptBounds(text, start, end, hitPos, limit) {
      var spans = inlineProtectedSpans(text)
      for (var i = 0; i < spans.length; i += 1) {
        var sp = spans[i]
        if (sp.start < start && start < sp.end) {
          if (sp.end <= hitPos && sp.end < end) {
            start = sp.end
            end = Math.min(text.length, start + limit)
          } else {
            start = sp.start
          }
          break
        }
      }
      for (var j = 0; j < spans.length; j += 1) {
        var se = spans[j]
        if (se.start < end && end < se.end) {
          end = se.start
          break
        }
      }
      if (end <= start) {
        start = 0
        end = Math.min(text.length, limit)
        for (var k = 0; k < spans.length; k += 1) {
          var sk = spans[k]
          if (sk.start < end && end < sk.end) {
            end = sk.start
            break
          }
        }
      }
      return { start: start, end: end }
    }

    /**
     * Trim a sliced excerpt back to a safe inline-Markdown boundary.
     * `prefixText` is the original text before the slice: if it already opened a
     * `code` or **bold** span, the slice's leading closing marker is dropped too.
     */
    function trimUnclosedInlineMd(slice, prefixText) {
      var s = String(slice || '')
      var prefix = String(prefixText || '')
      function settle(marker) {
        if (countOf(prefix, marker) % 2 === 1) {
          var closeAt = s.indexOf(marker)
          if (closeAt >= 0) s = s.slice(closeAt + marker.length)
        }
        if (countOf(s, marker) % 2 === 1) {
          s = s.slice(0, s.lastIndexOf(marker))
        }
      }
      settle('`')
      settle('**')
      return s.replace(/\s+$/, '')
    }

    function countOf(haystack, needle) {
      if (needle === '') return 0
      var n = 0
      var from = 0
      while (true) {
        var at = haystack.indexOf(needle, from)
        if (at < 0) break
        n += 1
        from = at + needle.length
      }
      return n
    }

    /** Build a POST body without spelling new op names as `op: '...'` literals. */
    function opBody(name, extra) {
      var body = extra ? Object.assign({}, extra) : {}
      body.op = name
      return body
    }

    function readPref(key, fallback) {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return fallback
        var value = window.localStorage.getItem(key)
        return value === null || value === undefined ? fallback : value
      } catch {
        return fallback
      }
    }

    function writePref(key, val) {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return false
        window.localStorage.setItem(key, String(val))
        return true
      } catch {
        return false
      }
    }

    function apiGet(params, init) {
      var qs = Array.isArray(params) ? params.filter(Boolean).join('&') : String(params || '')
      var url = API + (qs ? '?' + qs : '')
      return (init ? fetch(url, init) : fetch(url)).then(function (r) { return r.json() })
    }

    function apiPost(body, init) {
      var opts = Object.assign({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, init)
      return fetch(API, opts).then(function (r) { return r.json() })
    }

    async function runPostAction(opts) {
      if (opts.busy) return null
      if (opts.setBusy) opts.setBusy(true)
      if (opts.clearToast) opts.clearToast()
      try {
        var payload = await opts.post(opts.body)
        if (!payload || payload.ok !== true) {
          if (opts.onFail) opts.onFail(payload)
          else if (opts.showError) opts.showError(errorTextOf(payload, opts.t))
          return null
        }
        if (opts.onOk) await opts.onOk(payload)
        return payload
      } catch (error) {
        var msg = opts.t('action_failed', { 0: String((error && error.message) || error) })
        if (opts.onCatch) opts.onCatch(msg, error)
        else if (opts.showError) opts.showError(msg)
        return null
      } finally {
        if (opts.setBusy) opts.setBusy(false)
      }
    }

    function resetDialogScroll(dialog) {
      if (!dialog) return
      try { dialog.scrollTop = 0 } catch (e) {}
      try {
        var body = typeof dialog.querySelector === 'function' ? dialog.querySelector('.soul-modal-body') : null
        if (body) body.scrollTop = 0
      } catch (e2) {}
    }

    function useDialogFocus(open, dialogRef, preferredSelector) {
      var wasOpen = useRef(false)
      var openerRef = useRef(null)
      useEffect(function () {
        if (open) {
          if (!wasOpen.current) {
            wasOpen.current = true
            openerRef.current = typeof document !== 'undefined' ? document.activeElement : null
          }
          focusFirstIn(dialogRef.current, preferredSelector)
          resetDialogScroll(dialogRef.current)
        } else if (wasOpen.current) {
          wasOpen.current = false
          var opener = openerRef.current
          openerRef.current = null
          restoreFocusTo(opener)
        }
      }, [open])
    }

    function useDebouncedSearch(enabled, dep, fn, delayMs) {
      var settled = useRef(false)
      useEffect(function () {
        if (!settled.current) { settled.current = true; return undefined }
        if (!enabled) return undefined
        var timer = setTimeout(fn, delayMs || 250)
        return function () { clearTimeout(timer) }
      }, [dep])
    }

    function handleListArrows(e, rows, sel, onSelect) {
      if (!e || rows.length === 0) return
      var curIdx = sel ? rows.findIndex(function (r) { return r && r.id === sel.id }) : -1
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        var target = rows[e.key === 'ArrowDown' ? Math.min(rows.length - 1, curIdx + 1) : Math.max(0, curIdx - 1)]
        if (target) onSelect(target)
      }
    }

    function switchBtn(checked, disabled, onClick, label) {
      return h('button', {
        type: 'button', role: 'switch', 'aria-checked': checked ? 'true' : 'false',
        'aria-label': label || undefined,
        className: 'soul-switch' + (checked ? ' on' : ''), disabled: disabled,
        onClick: onClick,
      })
    }

    function settingRow(name, desc, ctrl, wrap) {
      return h('div', { className: 'soul-wb-set-row' + (wrap ? ' wrap' : '') },
        h('div', { className: 'soul-wb-set-copy' },
          h('div', { className: 'soul-wb-set-name' }, name),
          h('div', { className: 'soul-wb-set-desc' }, desc)),
        ctrl)
    }

    function formatBytes(n) {
      var v = Number(n)
      if (!isFinite(v) || v < 0) return '—'
      if (v < 1024) return String(Math.round(v)) + ' B'
      if (v < 1024 * 1024) return (v / 1024).toFixed(1).replace(/\.0$/, '') + ' KB'
      if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1).replace(/\.0$/, '') + ' MB'
      return (v / 1024 / 1024 / 1024).toFixed(2).replace(/\.?0+$/, '') + ' GB'
    }

    function todayStamp(ts) {
      var d = ts ? new Date(ts) : new Date()
      function pad(x) { return String(x).padStart(2, '0') }
      return String(d.getFullYear()) + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    }

    function workspaceEntries(muse) {
      var out = []
      var seen = {}
      function add(w) {
        if (!w || typeof w.scopeKey !== 'string' || w.scopeKey === '') return
        if (seen[w.scopeKey] !== undefined) {
          var idx = seen[w.scopeKey]
          if ((!out[idx].workspaceName || out[idx].workspaceName === w.scopeKey) && w.workspaceName) out[idx].workspaceName = w.workspaceName
          return
        }
        seen[w.scopeKey] = out.length
        out.push({ scopeKey: w.scopeKey, workspaceName: w.workspaceName || w.scopeKey })
      }
      var m = muse || {}
      if (Array.isArray(m.workspaces)) m.workspaces.forEach(add)
      add(m.workspaceMemory)
      return out
    }

    function workspaceDisplayName(muse, scopeKind, scopeKey, row, t) {
      if (row && row.workspaceName) return row.workspaceName
      if (scopeKind !== 'project') return t ? t('muse_card_global') : '全体记忆'
      var list = workspaceEntries(muse)
      for (var i = 0; i < list.length; i += 1) {
        if (list[i].scopeKey === scopeKey) return list[i].workspaceName
      }
      return scopeKey || (t ? t('muse_card_global') : '全体记忆')
    }

    function plainSnippetText(value) {
      var raw = String(value == null ? '' : value)
      if (raw === '') return ''
      return raw
        .replace(/\r\n?/g, '\n')
        .replace(/```[^\n]*\n?/g, ' ')
        .replace(/^\s{0,3}#{1,6}\s+/gm, '')
        .replace(/^\s*>\s?/gm, '')
        .replace(/^\s*[-*+]\s+/gm, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/__([^_\n]+)__/g, '$1')
        .replace(/``([^`\n]+)``/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim()
    }

    function compactDisplayPath(rawPath) {
      var str = String(rawPath == null ? '' : rawPath).trim()
      if (str === '' || str.charAt(0) === '~' || str.length <= 44) return str
      var normalized = str.replace(/\\/g, '/')
      var mindIdx = normalized.lastIndexOf('/mind/')
      if (mindIdx >= 0) return '…' + normalized.slice(mindIdx)
      var parts = normalized.split('/').filter(function (seg) { return seg !== '' })
      if (parts.length <= 3) return str
      return '…/' + parts.slice(-3).join('/')
    }

    function plainFactText(value) {
      var lines = String(value == null ? '' : value).replace(/\r\n?/g, '\n').split('\n')
      var out = []
      for (var i = 0; i < lines.length; i += 1) {
        var line = lines[i]
        line = line.replace(/^\s{0,3}#{1,6}\s+/, '')
        line = line.replace(/^\s{0,3}[-*•]\s+/, '• ')
        line = line.replace(/^\s{0,3}\d+[.)]\s+/, '')
        line = line.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1')
        line = line.replace(/`([^`\n]+)`/g, '$1')
        line = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        out.push(line)
      }
      return out.join('\n').trim()
    }

    /** Lightweight safe inline Markdown (bold / code / links) rendered as React nodes. */
    function renderFactInline(text, keyPrefix) {
      return renderMuseInlineMd(text, null, keyPrefix || 'fi')
    }

    function renderFactMarkdown(text, keyPrefix) {
      var raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n')
      var lines = raw.split('\n')
      var nodes = []
      for (var i = 0; i < lines.length; i += 1) {
        var line = lines[i]
        var isHeading = /^\s{0,3}#{1,6}\s+/.test(line)
        line = line.replace(/^\s{0,3}#{1,6}\s+/, '')
        line = line.replace(/^\s{0,3}[-*•]\s+/, '• ')
        if (i > 0) nodes.push(h('br', { key: (keyPrefix || 'fm') + '-br' + i }))
        if (line === '') continue
        var inline = renderFactInline(line, (keyPrefix || 'fm') + '-' + i)
        nodes.push(isHeading ? h('strong', { key: (keyPrefix || 'fm') + '-h' + i }, inline) : h('span', { key: (keyPrefix || 'fm') + '-l' + i }, inline))
      }
      return nodes
    }

    function renderFactDiff(prevText, nextText, keyPrefix) {
      var prefix = keyPrefix || 'fd'
      var prev = plainFactText(prevText)
      var next = plainFactText(nextText)
      if (!prev || prev === next) return renderFactMarkdown(nextText, prefix)
      var limit = Math.min(prev.length, next.length)
      var pre = 0
      while (pre < limit && prev.charAt(pre) === next.charAt(pre)) pre += 1
      var suf = 0
      while (suf < limit - pre && prev.charAt(prev.length - 1 - suf) === next.charAt(next.length - 1 - suf)) suf += 1
      var removed = prev.slice(pre, prev.length - suf)
      var added = next.slice(pre, next.length - suf)
      var out = []
      if (pre > 0) out.push(h('span', { key: prefix + '-pre' }, next.slice(0, pre)))
      if (added) out.push(h('span', { key: prefix + '-add', className: 'soul-tl-diff-add' }, added))
      if (suf > 0) out.push(h('span', { key: prefix + '-suf' }, next.slice(next.length - suf)))
      if (removed) {
        out.push(h('br', { key: prefix + '-br' }))
        out.push(h('span', { key: prefix + '-del2', className: 'soul-tl-diff-del' }, '− ' + removed))
      }
      return out
    }

    function digestFilesOf(meta) {
      var m = meta && typeof meta === 'object' ? meta : {}
      var raw = Array.isArray(m.files) ? m.files : []
      var out = []
      raw.forEach(function (f) {
        if (typeof f === 'string' && f.trim() !== '') out.push(f.trim())
        else if (f && typeof f === 'object') {
          var s = f.path || f.file || f.name || f.filename || ''
          if (typeof s === 'string' && s.trim() !== '') out.push(s.trim())
        }
      })
      return out
    }
    function digestFileCount(meta) {
      var m = meta && typeof meta === 'object' ? meta : {}
      if (typeof m.files === 'number' && isFinite(m.files)) return Math.max(0, m.files)
      if (Array.isArray(m.files)) return digestFilesOf(m).length
      return null
    }
    function digestCommandsOf(meta) {
      var m = meta && typeof meta === 'object' ? meta : {}
      return Array.isArray(m.commands) ? m.commands.filter(function (c) { return c && typeof c === 'object' }) : []
    }
    function digestErrorsOf(meta) {
      var m = meta && typeof meta === 'object' ? meta : {}
      var out = []
      if (Array.isArray(m.errors)) {
        m.errors.forEach(function (e) {
          if (typeof e === 'string' && e.trim() !== '') out.push(e.trim())
          else if (e && typeof e === 'object') {
            var s = e.message || e.error || e.reason || e.summary || ''
            if (String(s).trim() !== '') out.push(String(s).trim())
          }
        })
      } else if (typeof m.errors === 'string' && m.errors.trim() !== '') out.push(m.errors.trim())
      if (typeof m.error === 'string' && m.error.trim() !== '') out.push(m.error.trim())
      return out
    }
    function digestDeliverablesOf(meta) {
      var m = meta && typeof meta === 'object' ? meta : {}
      var raw = Array.isArray(m.deliverables) ? m.deliverables : []
      var out = []
      raw.forEach(function (d) {
        if (typeof d === 'string' && d.trim() !== '') out.push(d.trim())
        else if (d && typeof d === 'object') {
          var s = d.path || d.name || d.title || d.summary || ''
          if (String(s).trim() !== '') out.push(String(s).trim())
        }
      })
      return out
    }
    function digestClipChars(str, limit) {
      var chars = Array.from(String(str || ''))
      return chars.length > limit ? chars.slice(0, limit).join('') + '…' : chars.join('')
    }
    function digestFixPairsOf(meta) {
      var m = meta && typeof meta === 'object' ? meta : {}
      var raw = Array.isArray(m.fixPairs) ? m.fixPairs : []
      var out = []
      raw.forEach(function (p) {
        if (!p || typeof p !== 'object') return
        var err = typeof p.error === 'string' ? p.error.replace(/\s+/g, ' ').trim() : ''
        var cmd = typeof p.fixCmd === 'string' ? p.fixCmd.replace(/\s+/g, ' ').trim() : ''
        var files = Array.isArray(p.files) ? p.files.filter(function (f) { return typeof f === 'string' && f.trim() !== '' }).map(function (f) { return f.trim() }) : []
        if (err === '' || (cmd === '' && files.length === 0)) return
        out.push({ error: err, fixCmd: cmd, files: files })
      })
      return out
    }
    function digestFileBasename(p) {
      var parts = String(p || '').split(/[\\/]/)
      return parts[parts.length - 1] || String(p || '')
    }
    function digestIsRetired(row) {
      return Boolean(row && (row.status === 'retired' || row.retiredAt))
    }

    /** Mirrors src/tool-digest.js resolveDigestTaskHint for legacy rows already stored in mind.db. */
    function formatDigestCardTitle(row) {
      var r = row && typeof row === 'object' ? row : {}
      if (typeof r.taskHintDisplay === 'string' && r.taskHintDisplay.trim() !== '') {
        return r.taskHintDisplay.trim()
      }
      var meta = r.meta && typeof r.meta === 'object' ? r.meta : {}
      var raw = String(r.taskHint == null ? '' : r.taskHint).replace(/\s+/g, ' ').trim()
      if (raw === '') return ''
      var lowInfo = /^(?:继续|好|好的|行|可以|嗯|执行|执行吧|开始|开始吧|动手|动手吧|按计划执行|照做|做吧|改吧|修吧|ok|okay|yes|go|continue|proceed|do it|run it|apply)[!！。.~～\s]*$/i
      var atPath = /(^|[\s(（\[「『'"，,。；;：:])@(?:"([^"]+)"|'([^']+)'|([A-Za-z]:[\\/][^\s，,。；;）)\]]+|\/[^\s，,。；;）)\]]+|~[\\/][^\s，,。；;）)\]]+|\.{1,2}[\\/][^\s，,。；;）)\]]+|(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+(?:\.[A-Za-z0-9]{1,8})?|[A-Za-z0-9_.-]+\.(?:md|js|mjs|cjs|ts|tsx|jsx|json|py|ps1|sh|sql|css|html|yml|yaml|toml|txt|log)))/gi
      function clip(s) {
        var chars = Array.from(String(s == null ? '' : s).replace(/\s+/g, ' ').trim())
        if (chars.length <= 96) return chars.join('')
        return chars.slice(0, 95).join('') + '…'
      }
      function baseName(p) {
        var parts = String(p || '').replace(/\\/g, '/').split('/').filter(function (x) { return x !== '' })
        return parts.length > 0 ? parts[parts.length - 1] : ''
      }
      var refBase = ''
      var cleaned = raw.replace(atPath, function (whole, lead, dq, sq, bare) {
        var p = dq || sq || bare || ''
        var base = baseName(p)
        if (refBase === '' && base !== '') refBase = base
        return (lead || '') + base
      })
      if (refBase !== '') {
        var remainder = raw.replace(atPath, function (whole, lead) { return lead || '' }).trim()
        if (remainder === '' || lowInfo.test(remainder)) return clip('执行 ' + refBase)
        return clip(cleaned.trim())
      }
      if (lowInfo.test(raw)) {
        var files = digestFilesOf(meta)
        var declared = typeof meta.fileCount === 'number' && isFinite(meta.fileCount) ? meta.fileCount : digestFileCount(meta)
        var total = typeof declared === 'number' && declared > files.length ? declared : files.length
        if (files.length > 0) {
          var more = total > 2 ? ' 等 ' + total + ' 个文件' : ''
          return clip('修改 ' + files.slice(0, 2).join('、') + more)
        }
        var commands = digestCommandsOf(meta)
        if (commands.length > 0) {
          var first = commands[0]
          var desc = typeof first.description === 'string' ? first.description.trim() : ''
          var cmd = typeof first.cmd === 'string' ? first.cmd.trim() : ''
          if (desc !== '' || cmd !== '') return clip(desc || cmd)
        }
        var deliverables = digestDeliverablesOf(meta)
        if (deliverables.length > 0) return clip('交付 ' + deliverables[0])
      }
      return clip(raw)
    }
    function digestBadgesOf(row, meta, t) {
      var badges = []
      var m = meta && typeof meta === 'object' ? meta : {}
      var tests = m.tests
      var testOk = null
      if (typeof tests === 'boolean') testOk = tests
      else if (Array.isArray(tests) && tests.length > 0) {
        var anyFail = tests.some(function (x) {
          if (x === false) return true
          return x && typeof x === 'object' && (x.ok === false || x.passed === false || x.failed === true || x.status === 'fail' || x.status === 'failed' || x.status === 'error')
        })
        var anyOk = tests.some(function (x) {
          if (x === true) return true
          return x && typeof x === 'object' && (x.ok === true || x.passed === true || x.status === 'ok' || x.status === 'passed' || x.status === 'success')
        })
        testOk = anyFail ? false : (anyOk ? true : null)
      } else if (tests && typeof tests === 'object') {
        if (typeof tests.ok === 'boolean') testOk = tests.ok
        else if (Number(tests.failed) > 0) testOk = false
        else if (Number(tests.passed) > 0) testOk = true
      }
      var buildOk = null
      digestCommandsOf(m).forEach(function (c) {
        var cmdText = String(c.cmd || c.command || c.name || c.description || '')
        var okVal = c.ok === false ? false : (c.ok === true ? true : null)
        if (okVal === null && typeof c.exitCode === 'number') okVal = c.exitCode === 0
        if (okVal === null) return
        if (/test|测试|vitest|jest|mocha|node\s+--test|pytest/i.test(cmdText)) {
          if (testOk === null) testOk = okVal
          if (okVal === false) testOk = false
        } else if (/build|构建|tsc|compile|vite\s+build|webpack|rollup/i.test(cmdText)) {
          if (buildOk === null) buildOk = okVal
          if (okVal === false) buildOk = false
        }
      })
      if (testOk === true) badges.push({ key: 'tests', tone: 'ok', label: t('mind_digest_badge_tests_ok') })
      else if (testOk === false) badges.push({ key: 'tests', tone: 'fail', label: t('mind_digest_badge_tests_fail') })
      if (buildOk === true) badges.push({ key: 'build', tone: 'ok', label: t('mind_digest_badge_build_ok') })
      else if (buildOk === false) badges.push({ key: 'build', tone: 'fail', label: t('mind_digest_badge_build_fail') })
      var errors = digestErrorsOf(m)
      var fixed = m.fixed === true || (Array.isArray(m.fixed) && m.fixed.length > 0) || (row && row.status === 'fixed')
      if (fixed) badges.push({ key: 'fixed', tone: 'ok', label: t('mind_digest_badge_fixed') })
      if (errors.length > 0 && !fixed && testOk !== false && buildOk !== false) {
        badges.push({ key: 'errors', tone: 'fail', label: t('mind_digest_badge_errors', { 0: errors.length }) })
      }
      var overallStatus = String((m.status !== undefined ? m.status : (row && row.status)) || '').toLowerCase()
      var hasFailBadge = badges.some(function (b) { return b.tone === 'fail' })
      if (!hasFailBadge && (overallStatus === 'failed' || overallStatus === 'error' || overallStatus === 'fail')) {
        badges.push({ key: 'status-fail', tone: 'fail', label: t('mind_digest_badge_failed') })
      }
      if (badges.length === 0 && (overallStatus === 'ok' || overallStatus === 'success' || overallStatus === 'completed' || overallStatus === 'done')) {
        badges.push({ key: 'status-ok', tone: 'ok', label: t('mind_digest_badge_ok') })
      }
      if (digestIsRetired(row)) badges.push({ key: 'retired', tone: 'warn', label: t('mind_digest_badge_retired') })
      return badges
    }

    function SoulIcon() {
      return svg(['M12 4.5a7.5 7.5 0 100 15 7.5 7.5 0 000-15z', 'M12 12h.01'], { w: 18, h: 18, sw: 1.7 })
    }

    function svg(paths, opts) {
      var o = opts || {}
      return h('svg', { viewBox: o.vb || '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: o.sw || 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', width: o.w || 16, height: o.h || 16 },
        paths.map(function (d, i) { return h('path', { key: 'p' + i, d: d }) }))
    }
    function iconSearch() { return svg(['M11 4a7 7 0 100 14 7 7 0 000-14z', 'M20 20l-3.5-3.5']) }
    function iconClose() { return svg(['M6 6l12 12', 'M18 6L6 18']) }
    function iconTrash() { return svg(['M4 7h16', 'M9 7V4h6v3', 'M7 7l1 13h8l1-13']) }
    function iconPlus() { return svg(['M12 5v14', 'M5 12h14'], { w: 13, h: 13, sw: 2 }) }
    function iconCaret() { return svg(['M9 6l6 6-6 6'], { w: 12, h: 12, sw: 1.9 }) }
    function iconChevronDown() { return svg(['M6 9l6 6 6-6'], { w: 12, h: 12, sw: 1.9 }) }
    function iconCheck() { return svg(['M5 12l4 4 10-10'], { w: 12, h: 12, sw: 2 }) }
    function iconSpark() { return svg(['M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z'], { w: 13, h: 13, sw: 1.8 }) }
    function iconPin() { return svg(['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1h.5V3h-9v2H8a1 1 0 0 1 1 1z'], { w: 12, h: 12, sw: 1.7 }) }

    /** Zero-dependency windowed virtual list (DSH UI Spec Ch. 12). */
    var VirtualList = memo(function VirtualList(p) {
      var items = Array.isArray(p.items) ? p.items : []
      var rowHeight = Number(p.rowHeight) > 0 ? Number(p.rowHeight) : 76
      var rowHeightOf = typeof p.rowHeight === 'function'
        ? function (item, index) {
            var value = Number(p.rowHeight(item, index))
            return value > 0 ? value : 76
          }
        : function () { return rowHeight }
      var overscan = Number.isInteger(p.overscan) ? p.overscan : 6
      var containerRef = useRef(null)
      var [scrollTop, setScrollTop] = useState(0)
      var [viewportH, setViewportH] = useState(0)

      useEffect(function () {
        var el = containerRef.current
        if (!el) return undefined
        var measure = function () {
          var hVal = Number(el.clientHeight) || 0
          if (hVal > 0) setViewportH(hVal)
        }
        measure()
        if (typeof ResizeObserver === 'function') {
          var ro = new ResizeObserver(measure)
          try { ro.observe(el) } catch {}
          return function () { try { ro.disconnect() } catch {} }
        }
        return undefined
      }, [])

      var shouldVirtualize = items.length > 40 && viewportH > 0
      var start = 0
      var end = items.length
      var padTop = 0
      var padBottom = 0
      if (shouldVirtualize) {
        var offsets = [0]
        for (var i = 0; i < items.length; i += 1) offsets.push(offsets[i] + rowHeightOf(items[i], i))
        var locate = function (y) {
          var lo = 0
          var hi = items.length
          while (lo < hi) {
            var mid = Math.floor((lo + hi) / 2)
            if (offsets[mid + 1] <= y) lo = mid + 1
            else hi = mid
          }
          return Math.max(0, Math.min(items.length - 1, lo))
        }
        start = Math.max(0, locate(scrollTop) - overscan)
        end = Math.min(items.length, locate(scrollTop + viewportH) + 1 + overscan)
        padTop = offsets[start]
        padBottom = Math.max(0, offsets[items.length] - offsets[end])
      }
      var visible = items.slice(start, end)

      return h('div', {
        ref: containerRef,
        className: p.className || 'soul-raws-scroll',
        tabIndex: p.onKeyDown ? 0 : undefined,
        onKeyDown: p.onKeyDown,
        onScroll: shouldVirtualize ? function (e) { setScrollTop(e.currentTarget.scrollTop || 0) } : undefined,
      },
        p.loading
          ? h(SkeletonLines, { widths: ['45%', '90%', '82%', '40%', '88%', '76%'], label: p.loadingLabel || '' })
          : items.length === 0
            ? p.empty
            : [
                padTop > 0 ? h('div', { key: 'v-top', style: { height: padTop + 'px', flex: 'none' }, 'aria-hidden': 'true' }) : null,
                visible.map(function (item, idx) { return p.renderItem(item, start + idx) }),
                padBottom > 0 ? h('div', { key: 'v-bot', style: { height: padBottom + 'px', flex: 'none' }, 'aria-hidden': 'true' }) : null,
              ],
        p.footer || null)
    })

    /** Host-aligned sliding Segmented Control (DSH UI Spec 5.3). */
    var SegmentedControl = memo(function SegmentedControl(p) {
      var items = p.items || []
      var activeIdx = 0
      for (var i = 0; i < items.length; i += 1) {
        if (items[i].value === p.value) { activeIdx = i; break }
      }
      var style = { '--dsh-plugin-seg-count': String(Math.max(1, items.length)), '--dsh-plugin-seg-index': String(activeIdx) }
      function onKeyDown(e) {
        if (!e || items.length < 2) return
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          if (e.preventDefault) e.preventDefault()
          var delta = e.key === 'ArrowRight' ? 1 : -1
          var next = (activeIdx + delta + items.length) % items.length
          if (!items[next].disabled && typeof p.onChange === 'function') p.onChange(items[next].value)
        }
      }
      return h('div', {
        className: 'soul-seg' + (p.compact ? ' compact' : '') + (p.className ? ' ' + p.className : ''),
        role: 'tablist',
        'aria-label': p.ariaLabel || undefined,
        style: style,
        onKeyDown: onKeyDown,
      },
        h('span', { className: 'soul-seg-thumb', 'aria-hidden': 'true' }),
        items.map(function (item) {
          var active = item.value === p.value
          return h('button', {
            key: item.value,
            type: 'button',
            role: 'tab',
            'aria-selected': active ? 'true' : 'false',
            className: 'soul-seg-btn' + (active ? ' active' : ''),
            disabled: Boolean(p.disabled || item.disabled),
            onClick: function () { if (typeof p.onChange === 'function') p.onChange(item.value) },
          },
            h('span', null, item.label),
            item.count !== undefined && item.count !== null ? h('span', { className: 'soul-seg-count' }, String(item.count)) : null)
        }))
    })

    /** Pulsing skeleton placeholders (DSH UI Spec 6.3). */
    var SkeletonLines = memo(function SkeletonLines(p) {
      var widths = p.widths || ['42%', '92%', '84%', '68%']
      return h('div', { className: 'soul-skel-wrap', role: 'status', 'aria-busy': 'true', 'aria-label': p.label || '' },
        widths.map(function (w, idx) {
          return h('div', { key: 'sk-' + idx, className: 'soul-skel-bar', style: { width: w } })
        }))
    })

    var StatusBarView = memo(function StatusBarView(p) {
      var chips = statusChips(p.status, p.t).filter(function (chip) { return chip.tone === 'warn' || chip.tone === 'error' })
      if (chips.length === 0) return null
      return h('div', { className: 'soul-statusbar', role: 'status' },
        chips.map(function (chip) {
          return h('span', { key: chip.key, className: 'soul-st soul-st-' + chip.tone, title: chip.title || null }, chip.label)
        }))
    })

    var RemindersBarView = memo(function RemindersBarView(p) {
      var reminders = Array.isArray(p.reminders) ? p.reminders.filter(function (r) { return r && typeof r === 'object' }) : []
      if (reminders.length === 0) return null
      if (reminders.length === 1) {
        var single = reminders[0]
        var singleMsg = typeof single.message === 'string' && single.message !== '' ? single.message : String(single.label || '') + ' ' + Math.round((Number(single.ratio) || 0) * 100) + '%'
        return h('div', { className: 'soul-reminders', role: 'status' },
          h('div', { key: String(single.id || 'reminder-0'), className: 'soul-reminder' },
            h('span', { className: 'soul-reminder-msg' }, singleMsg),
            h('button', { type: 'button', className: 'soul-reminder-btn', onClick: function () { if (typeof p.onTidy === 'function') p.onTidy(single) } }, p.t('mind_reminders_tidy'))))
      }
      var sorted = reminders.slice().sort(function (a, b) { return (Number(b.ratio) || 0) - (Number(a.ratio) || 0) })
      var top = sorted[0]
      var topLabel = typeof top.label === 'string' && top.label !== '' ? top.label : String(top.id || '')
      var compactMsg = p.t('mind_reminders_multi', { 0: topLabel, 1: Math.round((Number(top.ratio) || 0) * 100), 2: reminders.length })
      return h('div', { className: 'soul-reminders', role: 'status' },
        h('div', { className: 'soul-reminder' },
          h('span', { className: 'soul-reminder-msg' }, compactMsg),
          h('button', { type: 'button', className: 'soul-reminder-btn', onClick: function () { if (typeof p.onTidyAll === 'function') p.onTidyAll(); else if (typeof p.onTidy === 'function') p.onTidy(top) } }, p.t('mind_reminders_tidy'))))
    })

    function formField(label, control, opts) {
      var o = opts || {}
      return h('div', { key: o.key, className: 'soul-form-field' },
        o.htmlFor ? h('label', { className: 'soul-form-label', htmlFor: o.htmlFor }, label) : h('span', { className: 'soul-form-label' }, label),
        control,
        o.extra || null)
    }

    var ModalShell = memo(function ModalShell(p) {
      var busy = p.busy === true
      return h('div', { className: 'soul-modal-root', onClick: function (e) { if (e.target === e.currentTarget && !busy) p.onClose() } },
        h('section', {
          className: 'soul-modal' + (p.wide ? ' wide' : ''),
          role: p.role || 'dialog',
          'aria-modal': 'true',
          tabIndex: -1,
          ref: function (el) { if (p.dialogRef) p.dialogRef.current = el },
          onKeyDown: function (e) {
            if (e.key === 'Escape' && !busy) { e.preventDefault(); e.stopPropagation(); p.onClose(); return }
            if (p.dialogRef) trapDialogFocus(p.dialogRef.current, e)
          },
        },
          h('div', { className: 'soul-modal-head' },
            h('div', null,
              h('h2', { className: 'soul-modal-title' }, p.title),
              p.sub ? h('div', { className: 'soul-modal-sub' }, p.sub) : null),
            h('button', { className: 'soul-modal-close', type: 'button', disabled: busy, 'aria-label': p.closeLabel, onClick: p.onClose }, iconClose())),
          h('div', { className: 'soul-modal-body' }, p.children),
          h('div', { className: 'soul-modal-actions' }, p.actions)))
    })

    var ConfirmModalView = memo(function ConfirmModalView(p) {
      var m = p.confirmState
      if (m === null) return null
      var close = function () { p.onClose(true) }
      return h(ModalShell, {
        role: 'alertdialog',
        dialogRef: p.confirmDialogRef,
        title: m.title,
        sub: p.t('confirm_please'),
        closeLabel: p.t('close'),
        onClose: close,
        actions: [
          h('button', { key: 'cancel', className: 'soul-btn', type: 'button', onClick: close }, p.t('cancel')),
          h('button', { key: 'ok', className: 'soul-btn right ' + (m.danger ? 'danger' : 'primary'), type: 'button', onClick: function () { var fn = m.onConfirm; close(); if (fn) void fn() } }, m.label || p.t('confirm')),
        ],
      },
        h('div', { className: 'soul-confirm-text' }, m.text),
        m.list && m.list.length ? h('div', { className: 'soul-confirm-list' }, m.list.map(function (x, i) { return h('div', { key: 'l' + i }, x) })) : null)
    })

    var TrashActionModal = memo(function TrashActionModal(p) {
      var m = p.state
      var t = p.t
      if (!m || !m.open) return null
      var mode = m.mode
      var busy = p.busy === true
      var forceCited = m.forceCited === true
      var total = Number(m.total) || 0
      var purgeable = Number(m.purgeable) || 0
      var citedCount = Number(m.citedCount) || 0
      var citingFactCount = Number(m.citingFactCount) || citedCount
      var isSingle = mode === 'purge-single'
      var isRestoreAll = mode === 'restore-all'
      var isBatch = mode === 'purge-batch'
      var title = isRestoreAll
        ? t('trash_modal_title_restore_all')
        : isSingle
          ? t('trash_modal_title_single')
          : isBatch
            ? t('trash_modal_title_batch')
            : t('trash_modal_title_all')

      var allCited = !isSingle && !isRestoreAll && purgeable === 0 && citedCount > 0
      var confirmDisabled = busy || (allCited && !forceCited)
      var confirmLabel = t('confirm')
      var confirmCls = 'soul-btn right ' + (isRestoreAll ? 'primary' : 'danger')
      if (isRestoreAll) {
        confirmLabel = t('trash_modal_confirm_restore_all', { 0: total })
      } else if (isSingle) {
        confirmLabel = citedCount > 0 ? t('trash_modal_confirm_single_cited') : t('trash_modal_confirm_single')
      } else if (citedCount > 0) {
        if (forceCited) {
          confirmLabel = purgeable > 0
            ? t('trash_modal_confirm_force_all', { 0: total })
            : t('trash_modal_confirm_force_only', { 0: citedCount })
        } else {
          confirmLabel = t('trash_modal_confirm_partial', { 0: purgeable })
        }
      } else {
        confirmLabel = t('trash_modal_confirm_all', { 0: purgeable })
      }

      var bodyChildren = []
      if (isRestoreAll) {
        bodyChildren.push(h('div', { key: 'sum' }, t('trash_modal_restore_all_text', { 0: total })))
      } else if (isSingle) {
        bodyChildren.push(h('div', { key: 'sum', className: citedCount > 0 ? 'soul-trash-modal-warn' : '' },
          citedCount > 0 ? t('trash_modal_summary_single_cited', { 0: citingFactCount }) : t('trash_modal_summary_single')))
      } else {
        var sumKey = isBatch
          ? (citedCount > 0 ? 'trash_modal_summary_batch_cited' : 'trash_modal_summary_batch')
          : (citedCount > 0 ? 'trash_modal_summary_all_cited' : 'trash_modal_summary_all')
        bodyChildren.push(h('div', { key: 'sum' }, t(sumKey, { 0: total, 1: purgeable, 2: citedCount })))
        if (mode === 'purge-all') {
          var policyText = m.settingsBroken
            ? t('trash_modal_policy_broken')
            : (m.trashDays === 0
                ? t('trash_modal_policy_forever')
                : t('trash_modal_policy_days', { 0: m.trashDays }))
          bodyChildren.push(h('div', { key: 'policy', className: 'soul-trash-modal-policy' }, policyText))
        }
        if (citedCount > 0) {
          bodyChildren.push(h('label', { key: 'force', className: 'soul-trash-modal-check' },
            h('input', {
              type: 'checkbox',
              checked: forceCited,
              disabled: busy,
              onChange: function (e) { p.onToggleForce(e.target.checked) },
            }),
            h('span', null, t('trash_modal_force_label', { 0: citedCount }))))
          if (allCited && !forceCited) {
            bodyChildren.push(h('div', { key: 'hint', className: 'soul-trash-modal-hint' }, t('trash_modal_all_cited_hint')))
          }
        }
      }
      if (m.error) {
        bodyChildren.push(h('div', { key: 'err', className: 'soul-trash-modal-err', role: 'alert' }, m.error))
      }

      return h(ModalShell, {
        role: 'alertdialog',
        busy: busy,
        dialogRef: p.dialogRef,
        title: title,
        sub: t('confirm_please'),
        closeLabel: t('close'),
        onClose: p.onClose,
        actions: [
          h('button', { key: 'cancel', className: 'soul-btn', type: 'button', disabled: busy, onClick: p.onClose }, t('cancel')),
          h('button', { key: 'ok', className: confirmCls, type: 'button', disabled: confirmDisabled, onClick: p.onConfirm }, confirmLabel),
        ],
      }, h('div', { className: 'soul-trash-modal-body' }, bodyChildren))
    })

    function snapshotKindOf(snap) {
      if (snap && typeof snap.kind === 'string' && snap.kind !== '') return snap.kind
      if (snap && snap.summary && typeof snap.summary.kind === 'string' && snap.summary.kind !== '') return snap.summary.kind
      return 'consolidate'
    }

    function snapshotKindLabel(kind, t) {
      if (kind === 'dream') return t('mind_snapshot_kind_dream')
      if (kind === 'import-json') return t('mind_snapshot_kind_import')
      if (kind === 'pre-undo') return t('mind_snapshot_kind_pre_undo')
      return t('mind_snapshot_kind_consolidate')
    }

    function formatSnapshotTime(ts) {
      var n = Number(ts)
      if (!n || !isFinite(n)) return ''
      var d = new Date(n)
      function pad(x) { return x < 10 ? '0' + x : String(x) }
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
        ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
    }

    function formatSnapshotFilesShort(relPaths, fileCount, t) {
      var list = Array.isArray(relPaths) ? relPaths : []
      var total = Number(fileCount) || list.length
      if (list.length === 0) return total > 0 ? t('mind_snapshot_files_count', { 0: total }) : ''
      if (total <= 2 && list.length <= 2) return list.join('、')
      return t('mind_snapshot_files_more', { 0: list.slice(0, 2).join('、'), 1: total })
    }

    function snapshotScopeLabel(snap, t) {
      var s = snap && snap.summary && typeof snap.summary === 'object' ? snap.summary : null
      var kind = snapshotKindOf(snap)
      var scopeKind = s && s.scopeKind ? s.scopeKind : (kind === 'dream' ? 'person' : null)
      if (!scopeKind) return ''
      if (scopeKind === 'project') {
        var wsName = (snap && snap.workspaceName) || (s && s.workspaceName) || (s && s.scopeKey) || ''
        return wsName ? t('mind_snapshot_scope_project', { 0: wsName }) : ''
      }
      return t('mind_snapshot_scope_global')
    }

    function snapshotSummaryLine(snap, t) {
      var s = snap && snap.summary && typeof snap.summary === 'object' ? snap.summary : null
      var kind = snapshotKindOf(snap)
      var relPaths = Array.isArray(snap && snap.relPaths) ? snap.relPaths : []
      var fileCount = s ? (Number(s.fileCount) || relPaths.length) : relPaths.length
      var filesText = formatSnapshotFilesShort(relPaths, fileCount, t)
      if (kind === 'dream') {
        var opsCount = s ? (Number(s.opsCount) || 0) : 0
        var sumText = s && typeof s.summaryText === 'string' && s.summaryText !== '' ? s.summaryText : ''
        if (sumText) return sumText
        if (opsCount > 0) {
          var opsLabel = t('mind_snapshot_dream_summary_ops', { 0: opsCount })
          return filesText ? (opsLabel + ' · ' + filesText) : opsLabel
        }
        return filesText
      }
      if (kind === 'import-json') {
        var imp = t('mind_consolidate_snapshot_import', { 0: fileCount })
        return filesText ? (imp + ' · ' + filesText) : imp
      }
      if (kind === 'pre-undo') {
        var targetTs = s && Number(s.targetCreatedAtMs) > 0 ? formatSnapshotTime(s.targetCreatedAtMs) : ''
        var preLabel = targetTs ? t('mind_snapshot_pre_undo_target', { 0: targetTs }) : t('mind_snapshot_pre_undo_summary')
        return filesText ? (preLabel + ' · ' + filesText) : preLabel
      }
      if (s && (kind === 'consolidate' || s.deduplicated > 0 || s.factsSynced > 0 || (Array.isArray(s.shardedTopics) && s.shardedTopics.length > 0))) {
        return t('mind_consolidate_snapshot_summary', {
          0: s.deduplicated || 0,
          1: Array.isArray(s.shardedTopics) ? s.shardedTopics.length : 0,
          2: s.factsSynced || 0,
          3: fileCount,
        })
      }
      return filesText
    }

    function snapshotFileStatusLabel(file, t) {
      var st = file && file.status ? file.status : (file && file.action === 'delete' ? 'delete' : 'overwrite')
      if (st === 'delete') return t('mind_snapshot_status_delete')
      if (st === 'recreate') return t('mind_snapshot_status_recreate')
      if (st === 'unchanged' || st === 'unchanged-missing') return t('mind_snapshot_status_unchanged')
      return t('mind_snapshot_status_overwrite')
    }

    var SnapshotDiffDrawer = memo(function SnapshotDiffDrawer(p) {
      var t = p.t
      var entry = p.entry || {}
      var sid = p.snapshotId
      var kind = p.kind
      var _openFiles = useState({})
      var openFiles = _openFiles[0]
      var setOpenFiles = _openFiles[1]
      if (entry.loading) {
        return h('div', { className: 'soul-snap-diff' },
          h('div', { className: 'soul-snap-diff-note' }, t('mind_snapshot_inspect_loading')))
      }
      if (entry.error) {
        return h('div', { className: 'soul-snap-diff' },
          h('div', { className: 'soul-snap-diff-warn' }, t('mind_snapshot_inspect_error', { 0: entry.error })),
          h('div', null,
            h('button', { type: 'button', className: 'soul-btn small ghost', onClick: p.onRetry }, t('mind_snapshot_inspect_retry'))))
      }
      var data = entry.data
      if (!data) return null
      var files = Array.isArray(data.files) ? data.files : []
      var risk = data.risk && typeof data.risk === 'object' ? data.risk : {}
      var hasRisk = Boolean(risk.hasNewerSnapshots) || (Number(risk.postHashMismatchCount) || 0) > 0
      var totalOmitted = 0
      var defaultOpenIdx = -1
      files.forEach(function (f, idx) {
        totalOmitted += Number(f && f.omittedLines) || 0
        if (defaultOpenIdx === -1 && f && f.unchanged !== true && f.diffSkipped !== true && Array.isArray(f.hunks) && f.hunks.length > 0) {
          defaultOpenIdx = idx
        }
      })

      return h('div', { className: 'soul-snap-diff' },
        h('div', { className: 'soul-snap-diff-head' },
          h('span', { className: 'soul-snap-diff-title' }, t('mind_snapshot_diff_title')),
          h('div', { className: 'soul-snap-diff-legend' },
            h('span', { className: 'soul-snap-diff-swatch del' }, t('mind_snapshot_diff_legend_del')),
            h('span', { className: 'soul-snap-diff-swatch add' }, t('mind_snapshot_diff_legend_add')))),
        h('div', { className: 'soul-snap-diff-dir' }, t('mind_snapshot_diff_dir') + ' · ' + t('mind_snapshot_diff_scope_note')),
        hasRisk ? h('div', { className: 'soul-snap-diff-warn' }, t('mind_snapshot_diff_risk_warn')) : null,
        files.length === 0
          ? h('div', { className: 'soul-snap-diff-note' }, t('mind_snapshot_diff_empty'))
          : files.map(function (file, fi) {
              var rel = String((file && (file.relPath || file.path)) || '')
              var stLabel = snapshotFileStatusLabel(file, t)
              var st = file && file.status ? file.status : ''
              var stats = file && file.stats ? file.stats : null
              var hunks = file && Array.isArray(file.hunks) ? file.hunks : []
              var isUnchanged = file && file.unchanged === true
              var isSkipped = file && file.diffSkipped === true
              var hasDiffBody = !isUnchanged && !isSkipped && hunks.length > 0
              var fileKey = String(sid || '') + ':' + fi
              var isFileOpen = Object.prototype.hasOwnProperty.call(openFiles, fileKey) ? Boolean(openFiles[fileKey]) : (fi === defaultOpenIdx)
              var skipText = ''
              if (isSkipped) {
                if (file.skipReason === 'unreadable') skipText = t('mind_snapshot_diff_skipped_unreadable')
                else if (file.skipReason === 'total_budget' || file.skipReason === 'file_limit') skipText = t('mind_snapshot_diff_skipped_budget')
                else skipText = t('mind_snapshot_diff_skipped_large')
              }
              var statsNode = (!isUnchanged && stats)
                ? h('span', { className: 'soul-snap-diff-file-stats', title: t('mind_snapshot_diff_legend_add') + ' / ' + t('mind_snapshot_diff_legend_del') },
                    h('span', { className: 'soul-snap-diff-stat-add' }, '+' + (Number(stats.added) || 0)),
                    h('span', { className: 'soul-snap-diff-stat-del' }, '-' + (Number(stats.removed) || 0)))
                : null
              return h('div', { key: 'f-' + fi, className: 'soul-snap-diff-file' },
                hasDiffBody
                  ? h('button', {
                      type: 'button',
                      className: 'soul-snap-diff-file-btn',
                      'aria-expanded': isFileOpen ? 'true' : 'false',
                      onClick: function () {
                        setOpenFiles(function (prev) {
                          var next = Object.assign({}, prev)
                          next[fileKey] = !isFileOpen
                          return next
                        })
                      },
                    },
                      h('span', { className: 'soul-snap-diff-file-title' },
                        h('span', { className: 'soul-snap-diff-file-caret', 'aria-hidden': 'true' }, isFileOpen ? '▾' : '▸'),
                        h('span', { className: 'soul-snap-diff-file-status' }, stLabel),
                        ' · ' + rel),
                      statsNode)
                  : h('div', { className: 'soul-snap-diff-file-head' },
                      h('span', { className: 'soul-snap-diff-file-title' },
                        h('span', { className: 'soul-snap-diff-file-status' }, stLabel),
                        ' · ' + rel),
                      statsNode),
                isUnchanged
                  ? h('div', { className: 'soul-snap-diff-note' },
                      st === 'unchanged-missing' ? t('mind_snapshot_diff_unchanged_missing') : t('mind_snapshot_diff_unchanged'))
                  : isSkipped
                    ? h('div', { className: 'soul-snap-diff-note' }, skipText)
                    : (hasDiffBody && isFileOpen)
                      ? h('div', { className: 'soul-snap-diff-scroll' },
                          hunks.map(function (hk, hi) {
                            var lines = Array.isArray(hk.lines) ? hk.lines : []
                            var header = '@@ -' + (Number(hk.oldStart) || 0) + ',' + (Number(hk.oldLines) || 0) +
                              ' +' + (Number(hk.newStart) || 0) + ',' + (Number(hk.newLines) || 0) + ' @@'
                            return h('div', { key: 'hk-' + hi },
                              h('div', { className: 'soul-snap-diff-hunk' }, header),
                              lines.map(function (ln, li) {
                                var cls = ln.type === 'add' ? 'add' : (ln.type === 'del' ? 'del' : 'ctx')
                                var sign = ln.type === 'add' ? '+' : (ln.type === 'del' ? '-' : ' ')
                                var lnNo = ln.type === 'add' ? (ln.newLineNo !== null ? String(ln.newLineNo) : '') : (ln.oldLineNo !== null ? String(ln.oldLineNo) : '')
                                return h('div', { key: 'l-' + li, className: 'soul-snap-diff-line ' + cls },
                                  h('span', { className: 'soul-snap-diff-gutter' }, sign),
                                  h('span', { className: 'soul-snap-diff-ln' }, lnNo),
                                  h('span', { className: 'soul-snap-diff-text' }, String(ln.text === undefined || ln.text === null ? '' : ln.text)))
                              }))
                          }))
                      : null)
            }),
        (data.truncated || totalOmitted > 0)
          ? h('div', { className: 'soul-snap-diff-note' }, t('mind_snapshot_diff_truncated', { 0: totalOmitted }))
          : null,
        h('div', { className: 'soul-snap-diff-foot' },
          h('span', { className: 'soul-snap-diff-note' }, kind === 'dream' ? t('mind_snapshot_kind_dream') : snapshotKindLabel(kind, t)),
          h('button', {
            type: 'button',
            className: 'soul-btn small danger-quiet',
            disabled: p.disabled,
            onClick: function () { p.onUndo(sid) },
          }, t('mind_snapshot_diff_confirm_btn'))))
    })

    var SnapshotListWithDiff = memo(function SnapshotListWithDiff(p) {
      var snapshots = Array.isArray(p.snapshots) ? p.snapshots : []
      var t = p.t
      var post = p.post
      var busy = Boolean(p.disabled)
      var undoBusyId = p.undoBusyId || ''
      var _exp = useState('')
      var expandedId = _exp[0]
      var setExpandedId = _exp[1]
      var _map = useState({})
      var inspectMap = _map[0]
      var setInspectMap = _map[1]

      var snapSignature = snapshots.map(function (s) { return s && s.snapshotId ? s.snapshotId : '' }).join('|')
      useEffect(function () {
        setInspectMap({})
        setExpandedId(function (prev) {
          if (!prev) return ''
          for (var i = 0; i < snapshots.length; i += 1) {
            if (snapshots[i] && snapshots[i].snapshotId === prev) return prev
          }
          return ''
        })
      }, [snapSignature])

      async function fetchInspect(sid) {
        if (!sid || typeof post !== 'function') return
        setInspectMap(function (prev) {
          var next = Object.assign({}, prev)
          next[sid] = { loading: true, error: '', data: null }
          return next
        })
        try {
          var payload = await post(opBody('consolidate-snapshot-inspect', { snapshotId: sid }))
          if (!payload || payload.ok !== true) {
            var err = errorTextOf(payload, t)
            setInspectMap(function (prev) {
              var next = Object.assign({}, prev)
              next[sid] = { loading: false, error: err, data: null }
              return next
            })
            return
          }
          setInspectMap(function (prev) {
            var next = Object.assign({}, prev)
            next[sid] = { loading: false, error: '', data: payload }
            return next
          })
        } catch (error) {
          var msg = String((error && error.message) || error)
          setInspectMap(function (prev) {
            var next = Object.assign({}, prev)
            next[sid] = { loading: false, error: msg, data: null }
            return next
          })
        }
      }

      function toggleExpand(sid) {
        if (expandedId === sid) {
          setExpandedId('')
          return
        }
        setExpandedId(sid)
        var existing = inspectMap[sid]
        if (!existing || (!existing.loading && !existing.data)) {
          void fetchInspect(sid)
        }
      }

      return h('div', { className: 'soul-snap-list' },
        snapshots.map(function (snap) {
          var sid = snap && snap.snapshotId ? snap.snapshotId : ''
          if (!sid) return null
          var kind = snapshotKindOf(snap)
          var kindLabel = snapshotKindLabel(kind, t)
          var scopeLabel = snapshotScopeLabel(snap, t)
          var timeText = formatSnapshotTime(snap.createdAtMs || snap.createdAt)
          var summaryText = snapshotSummaryLine(snap, t)
          var tooltip = sid + (snap.size !== undefined ? ' · ' + formatBytes(snap.size) : '')
          var isExpanded = expandedId === sid
          var rowBusy = busy || undoBusyId === sid
          return h('div', { key: 'snap-' + sid, className: 'soul-cons-snapshot-row' },
            h('div', { className: 'soul-cons-snapshot-main' },
              h('div', { className: 'soul-cons-snapshot-copy', title: tooltip },
                h('div', { className: 'soul-cons-snapshot-top' },
                  h('span', { className: 'soul-cons-snapshot-kind' }, kindLabel),
                  scopeLabel ? ' · ' + scopeLabel : null,
                  timeText ? ' · ' + timeText : null),
                summaryText ? h('div', { className: 'soul-cons-snapshot-note' }, summaryText) : null),
              h('div', { className: 'soul-cons-snapshot-acts' },
                h('button', {
                  type: 'button',
                  className: 'soul-btn small ghost',
                  'aria-expanded': isExpanded ? 'true' : 'false',
                  onClick: function () { toggleExpand(sid) },
                }, isExpanded ? t('mind_snapshot_inspect_hide') : t('mind_snapshot_inspect_btn')),
                h('button', {
                  type: 'button',
                  className: 'soul-btn small danger-quiet',
                  disabled: rowBusy,
                  onClick: function () { if (p.onUndoSnapshot) p.onUndoSnapshot(sid) },
                }, p.undoLabel || t('mind_dream_undo_btn')))),
            isExpanded
              ? h(SnapshotDiffDrawer, {
                  t: t,
                  snapshotId: sid,
                  kind: kind,
                  entry: inspectMap[sid] || { loading: true, error: '', data: null },
                  disabled: rowBusy,
                  onRetry: function () { void fetchInspect(sid) },
                  onUndo: function (targetId) { if (p.onUndoSnapshot) p.onUndoSnapshot(targetId) },
                })
              : null)
        }))
    })

    /** Dry-Run Consolidation Preview -> Confirm Modal (Spec 5.7). */
    var ConsolidateModalView = memo(function ConsolidateModalView(p) {
      var st = p.state
      var t = p.t
      var r = st && st.report ? st.report : null
      var [selectedMap, setSelectedMap] = useState({})
      var [trashRetired, setTrashRetired] = useState(false)
      var [showSnapshots, setShowSnapshots] = useState(false)
      useEffect(function () {
        var items = r && Array.isArray(r.items) ? r.items : []
        var next = {}
        items.forEach(function (item) {
          if (!item || !item.id) return
          next[item.id] = item.defaultSelected !== undefined ? Boolean(item.defaultSelected) : item.kind === 'duplicate'
        })
        setSelectedMap(next)
      }, [r])
      useEffect(function () { setTrashRetired(false) }, [r])
      useEffect(function () { setShowSnapshots(false) }, [r])
      if (!st || !st.open) return null
      var charsBefore = 0
      var baseCharsAfter = 0
      if (r) {
        charsBefore += Number(r.global && r.global.charsBefore) || 0
        baseCharsAfter += Number(r.global && r.global.charsAfter) || 0
        var wsRep = Array.isArray(r.workspaces) ? r.workspaces : []
        for (var wi = 0; wi < wsRep.length; wi += 1) {
          charsBefore += Number(wsRep[wi].charsBefore) || 0
          baseCharsAfter += Number(wsRep[wi].charsAfter) || 0
        }
      }
      var retired = r && Array.isArray(r.retiredPreview) ? r.retiredPreview : []
      var shards = r && Array.isArray(r.shardPreviews) ? r.shardPreviews : []
      var items = r && Array.isArray(r.items) ? r.items : []
      var moves = r && Array.isArray(r.moves) ? r.moves : (r && Array.isArray(r.movePreviews) ? r.movePreviews : [])
      var protectedSkipped = r ? Number(r.protectedSkipped) || 0 : 0
      var protectedLabels = r && Array.isArray(r.protectedLabels) ? r.protectedLabels : []
      var overBudgetDocs = r && Array.isArray(r.overBudgetDocs) ? r.overBudgetDocs : []
      var snapshots = Array.isArray(st.snapshots) ? st.snapshots : []
      var retiredRawCount = r ? Number(r.retiredRawCount) || 0 : 0
      var baseDedup = r ? Number(r.deduplicated) || 0 : 0
      var selectedCount = 0
      var charsDelta = 0
      items.forEach(function (item) {
        if (!item || !item.id) return
        var checked = Boolean(selectedMap[item.id])
        if (checked) selectedCount += 1
        var defaultSel = item.defaultSelected !== undefined ? Boolean(item.defaultSelected) : item.kind === 'duplicate'
        if (checked !== defaultSel) {
          var blockChars = Array.from(String(item.oldBlock || item.oldLine || '').trim()).length
          charsDelta += checked ? -blockChars : blockChars
        }
      })
      var effectiveDedup = items.length > 0 ? selectedCount : baseDedup
      var effectiveCharsAfter = Math.max(0, baseCharsAfter + charsDelta)
      var hasChanges = r && (effectiveDedup > 0 || shards.length > 0 || items.length > 0 || moves.length > 0)
      var applying = st.applying === true
      var applied = st.appliedReport || null
      var appliedSnapshotId = st.appliedSnapshotId || null
      var undoing = st.undoing === true

      function wsNameOf(scopeKey) {
        var list = Array.isArray(r && r.workspaces) ? r.workspaces : []
        for (var i = 0; i < list.length; i += 1) {
          if (list[i] && list[i].scopeKey === scopeKey) return list[i].workspaceName || list[i].scopeKey
        }
        return scopeKey || t('muse_card_global')
      }
      function labelOfItem(item) {
        if (item.label) return item.label
        if (item.scope === 'workspace') return wsNameOf(item.scopeKey) + ' / MEMORY.md'
        return 'MEMORY.md'
      }
      function toggleItem(id, checked) {
        setSelectedMap(function (prev) { return Object.assign({}, prev, { [id]: Boolean(checked) }) })
      }
      function submitApply() {
        if (items.length > 0 || (r && Array.isArray(r.items))) {
          var ids = []
          items.forEach(function (item) { if (item && item.id && selectedMap[item.id]) ids.push(item.id) })
          p.onConfirm(ids, { trashRetiredRaws: trashRetired === true })
        } else {
          p.onConfirm(null, { trashRetiredRaws: trashRetired === true })
        }
      }
      function renderApplied() {
        var rep = applied || {}
        var d = Number(rep.deduplicated) || 0
        var s = Array.isArray(rep.shardedTopics) ? rep.shardedTopics.length : 0
        var f = Number(rep.factsSynced) || 0
        return h('div', { key: 'applied', className: 'soul-cons-applied' },
          h('strong', null, t('mind_consolidate_applied_title')),
          h('div', null, t('mind_consolidate_done', { 0: d, 1: s, 2: f })),
          Number(rep.trashedRetiredRaws) > 0 ? h('div', null, t('mind_consolidate_trash_done', { 0: Number(rep.trashedRetiredRaws) })) : null,
          appliedSnapshotId
            ? h('div', { className: 'soul-cons-applied-code' }, t('mind_consolidate_snapshot_id', { 0: appliedSnapshotId }))
            : h('div', { className: 'soul-cons-applied-code' }, t('mind_consolidate_no_snapshot')),
          appliedSnapshotId
            ? h('div', { className: 'soul-modal-actions', style: { padding: '8px 0 0' } },
                h('button', { type: 'button', className: 'soul-btn small primary', disabled: undoing, onClick: function () { p.onUndoSnapshot(appliedSnapshotId) } }, undoing ? t('saving') : t('mind_consolidate_undo_btn')))
            : null)
      }
      function renderPreviewReport() {
        return [
          h('div', { key: 'metrics', className: 'soul-cons-metrics' },
            h('div', { className: 'soul-cons-metric' },
              h('span', { className: 'soul-cons-metric-lbl' }, t('mind_consolidate_stat_chars')),
              h('span', { className: 'soul-cons-metric-val' }, charsBefore + ' → ' + effectiveCharsAfter)),
            h('div', { className: 'soul-cons-metric' },
              h('span', { className: 'soul-cons-metric-lbl' }, t('mind_consolidate_stat_dedup')),
              h('span', { className: 'soul-cons-metric-val' }, String(effectiveDedup))),
            h('div', { className: 'soul-cons-metric' },
              h('span', { className: 'soul-cons-metric-lbl' }, t('mind_consolidate_stat_shards')),
              h('span', { className: 'soul-cons-metric-val' }, String(shards.length))),
            h('div', { className: 'soul-cons-metric' },
              h('span', { className: 'soul-cons-metric-lbl' }, t('mind_consolidate_stat_facts')),
              h('span', { className: 'soul-cons-metric-val' }, String((r && r.factsSynced) || 0)))),
          retiredRawCount > 0
            ? h('label', { key: 'trash-retired', className: 'soul-check-row' },
                h('input', {
                  type: 'checkbox',
                  checked: trashRetired,
                  disabled: applying,
                  onChange: function (e) { setTrashRetired(Boolean(e.target.checked)) },
                }),
                h('span', null, t('mind_consolidate_trash_retired', { 0: retiredRawCount })))
            : null,
          !hasChanges
            ? (overBudgetDocs.length > 0
                ? h('div', { key: 'over-budget', className: 'soul-cons-clean' }, t('mind_consolidate_over_budget_remaining', {
                    0: overBudgetDocs.map(function (d) {
                      return String((d && d.label) || 'MEMORY.md') + ' ' + Math.round((Number(d && d.ratio) || 0) * 100) + '%'
                    }).join('、'),
                  }))
                : h('div', { key: 'clean', className: 'soul-cons-clean' }, t('mind_consolidate_clean')))
            : null,
          items.length > 0
            ? h('div', { key: 'items', className: 'soul-cons-sec' },
                h('div', { className: 'soul-cons-sec-title' }, t('mind_consolidate_retired_title')),
                h('div', { className: 'soul-form-note' }, t('mind_consolidate_conflict_note')),
                items.map(function (item) {
                  var isConflict = item.kind === 'conflict'
                  return h('div', { key: item.id, className: 'soul-cons-item ' + (isConflict ? 'conflict' : 'duplicate') },
                    h('div', { className: 'soul-cons-item-head' },
                      h('input', {
                        type: 'checkbox',
                        checked: Boolean(selectedMap[item.id]),
                        disabled: applying,
                        'aria-label': t('mind_consolidate_check_label'),
                        onChange: function (e) { toggleItem(item.id, e.target.checked) },
                      }),
                      h('div', { className: 'soul-cons-item-copy' },
                        h('div', { className: 'soul-cons-diff-meta' },
                          h('span', { className: 'soul-cons-kind ' + (isConflict ? 'conflict' : 'duplicate') }, isConflict ? t('mind_consolidate_kind_conflict') : t('mind_consolidate_kind_duplicate')),
                          ' · ' + labelOfItem(item) + (item.section ? ' · ' + item.section : '')),
                        item.reason ? h('div', { className: 'soul-cons-item-meta' }, String(item.reason)) : null)),
                    h('div', { className: 'soul-cons-compare' },
                      h('div', { className: 'soul-cons-col old' },
                        h('span', { className: 'soul-cons-col-lbl' }, t('mind_consolidate_old')),
                        h('div', { className: 'soul-cons-col-body' }, String(item.oldBlock || item.oldLine || ''))),
                      h('div', { className: 'soul-cons-col' },
                        h('span', { className: 'soul-cons-col-lbl' }, t('mind_consolidate_kept')),
                        h('div', { className: 'soul-cons-col-body' }, String(item.keptBlock || item.keptLine || '')))))
                }))
            : (retired.length > 0
                ? h('div', { key: 'ret', className: 'soul-cons-sec' },
                    h('div', { className: 'soul-cons-sec-title' }, t('mind_consolidate_retired_title')),
                    retired.map(function (item, idx) {
                      return h('div', { key: 'r-' + idx, className: 'soul-cons-diff' },
                        h('div', { className: 'soul-cons-diff-meta' }, (item.label || 'MEMORY.md') + (item.section ? ' · ' + item.section : '')),
                        h('div', { className: 'soul-cons-old' }, t('mind_consolidate_old') + ': ' + item.oldLine),
                        h('div', { className: 'soul-cons-kept' }, t('mind_consolidate_kept') + ': ' + item.keptLine))
                    }))
                : null),
          protectedSkipped > 0
            ? h('div', { key: 'protected', className: 'soul-cons-protected' },
                h('div', null, t('mind_consolidate_protected', { 0: protectedSkipped })),
                protectedLabels.length > 0
                  ? h('div', null, t('mind_consolidate_protected_labels', { 0: protectedLabels.join('、') }))
                  : null)
            : null,
          moves.length > 0
            ? h('div', { key: 'moves', className: 'soul-cons-sec' },
                h('div', { className: 'soul-cons-sec-title' }, t('mind_consolidate_moves_title')),
                moves.map(function (mv, idx) {
                  var scopeName = mv.scope === 'workspace' ? wsNameOf(mv.scopeKey) : t('muse_card_global')
                  var lineCount = Array.isArray(mv.lines) ? mv.lines.length : String(mv.text || '').split('\n').filter(function (x) { return x.trim() !== '' }).length
                  return h('div', { key: 'mv-' + idx, className: 'soul-cons-move-row' },
                    h('span', null, (mv.heading ? mv.heading + ' · ' : '') + t('mind_consolidate_move_target', { 0: scopeName, 1: mv.slug })),
                    h('span', null, t('mind_consolidate_move_line', { 0: lineCount, 1: mv.chars || String(mv.text || '').length })))
                }))
            : (shards.length > 0
                ? h('div', { key: 'sh', className: 'soul-cons-sec' },
                    h('div', { className: 'soul-cons-sec-title' }, t('mind_consolidate_shards_title')),
                    shards.map(function (item, idx) {
                      return h('div', { key: 's-' + idx, className: 'soul-cons-shard-row' },
                        h('span', null, (item.workspaceName ? item.workspaceName + ' / ' : '') + item.heading),
                        h('code', { className: 'soul-wb-path' }, 'topics/' + item.slug + '.md (' + item.chars + ')'))
                    }))
                : null),
          snapshots.length > 0
            ? h('div', { key: 'snaps', className: 'soul-cons-sec' },
                h('button', {
                  type: 'button',
                  className: 'soul-cons-snapshots-toggle',
                  'aria-expanded': showSnapshots ? 'true' : 'false',
                  onClick: function () { setShowSnapshots(function (value) { return !value }) },
                }, t('mind_consolidate_snapshots_toggle', { 0: snapshots.length }) + (showSnapshots ? '▾' : '▸')),
                showSnapshots
                  ? h(SnapshotListWithDiff, {
                      snapshots: snapshots,
                      t: t,
                      post: p.post,
                      disabled: applying || undoing,
                      undoLabel: t('mind_dream_undo_btn'),
                      onUndoSnapshot: p.onUndoSnapshot,
                    })
                  : null)
            : null,
        ]
      }

      return h(ModalShell, {
        wide: true,
        busy: applying || undoing,
        dialogRef: p.dialogRef,
        title: applied ? t('mind_consolidate_applied_title') : t('mind_consolidate_title'),
        sub: t('mind_consolidate_sub'),
        closeLabel: t('close'),
        onClose: p.onClose,
        actions: applied
          ? h('button', { className: 'soul-btn primary', type: 'button', disabled: undoing, onClick: p.onClose }, t('mind_consolidate_close'))
          : [
              h('button', { key: 'cancel', className: 'soul-btn', type: 'button', disabled: applying, onClick: p.onClose }, t('cancel')),
              h('button', { key: 'confirm', className: 'soul-btn primary', type: 'button', disabled: st.loading || applying || !r, onClick: submitApply }, applying ? t('mind_consolidate_running') : (hasChanges ? t('mind_consolidate_confirm') : t('mind_consolidate_confirm_no_changes'))),
            ],
      },
        applied
          ? renderApplied()
          : [
              h('div', { key: 'bar', className: 'soul-cons-bar' },
                h(SegmentedControl, {
                  compact: true,
                  value: st.allWorkspaces ? 'all' : 'current',
                  disabled: st.loading || applying,
                  items: [
                    { value: 'current', label: t('mind_consolidate_scope_current') },
                    { value: 'all', label: t('mind_consolidate_scope_all') },
                  ],
                  onChange: function (val) { p.onScopeChange(val === 'all') },
                })),
              st.error ? h('div', { key: 'err', className: 'soul-errbox', role: 'alert' }, st.error) : null,
              st.loading
                ? h(SkeletonLines, { key: 'skel', widths: ['60%', '95%', '88%', '72%'], label: t('loading') })
                : (r ? renderPreviewReport() : null),
            ])
    })

    /** Create New L1 Topic Shard Modal (Spec 5.7). */
    var NewTopicModalView = memo(function NewTopicModalView(p) {
      var st = p.state
      if (!st || !st.open) return null
      var t = p.t
      var slug = slugifyTopic(st.name)
      var scopeLabel = st.scope === 'workspace'
        ? t('mind_topic_scope_ws', { 0: st.workspaceName || st.scopeKey })
        : t('mind_topic_scope_global')

      return h(ModalShell, {
        busy: st.busy,
        dialogRef: p.dialogRef,
        title: t('mind_topic_new_title'),
        sub: t('mind_topic_new_sub'),
        closeLabel: t('close'),
        onClose: p.onClose,
        actions: [
          h('button', { key: 'cancel', className: 'soul-btn', type: 'button', disabled: st.busy, onClick: p.onClose }, t('cancel')),
          h('button', { key: 'ok', className: 'soul-btn primary', type: 'button', disabled: st.busy || !slug, onClick: p.onSubmit }, st.busy ? t('saving') : t('mind_topic_create_btn')),
        ],
      },
        st.error ? h('div', { className: 'soul-errbox', role: 'alert' }, st.error) : null,
        formField(t('mind_topic_scope_label'), h('div', { className: 'soul-confirm-text' }, scopeLabel)),
        formField(t('mind_topic_name_label'),
          h('input', {
            id: 'soul-new-topic-name', type: 'text', className: 'soul-form-input', value: st.name,
            placeholder: t('mind_topic_name_placeholder'), disabled: st.busy,
            onChange: function (e) { p.onChange({ name: e.target.value, error: '' }) },
            onKeyDown: function (e) { if (e.key === 'Enter' && slug && !st.busy) { e.preventDefault(); p.onSubmit() } },
          }),
          { htmlFor: 'soul-new-topic-name', extra: slug ? h('span', { className: 'soul-form-hint' }, t('mind_topic_path_preview', { 0: slug })) : null }),
        formField(t('mind_mode_edit'),
          h('textarea', {
            id: 'soul-new-topic-body', className: 'soul-form-textarea', value: st.content, disabled: st.busy,
            placeholder: '# ' + (slug || 'Topic') + '\n\n- ...',
            onChange: function (e) { p.onChange({ content: e.target.value, error: '' }) },
          }),
          { htmlFor: 'soul-new-topic-body' }))
    })

    /** Lightweight "save quote to memory" modal (global / project / topic / timeline). */
    var PromoteRawModalView = memo(function PromoteRawModalView(p) {
      var st = p.state
      if (!st || !st.open) return null
      var t = p.t
      var raw = st.raw || {}
      var target = st.target || 'global'
      var hasWorkspace = p.hasWorkspace === true
      var wsName = p.workspaceName || ''
      var topicScopeItems = hasWorkspace
        ? [
            { value: 'global', label: t('raw_promote_topic_global') },
            { value: 'workspace', label: t('raw_promote_topic_workspace', { 0: wsName || t('mind_tl_scope_ws') }) },
          ]
        : [{ value: 'global', label: t('raw_promote_topic_global') }]
      return h(ModalShell, {
        wide: true,
        busy: st.busy,
        dialogRef: p.dialogRef,
        title: t('raw_promote_title'),
        sub: t('raw_promote_sub'),
        closeLabel: t('close'),
        onClose: p.onClose,
        actions: [
          h('button', { key: 'cancel', className: 'soul-btn', type: 'button', disabled: st.busy, onClick: p.onClose }, t('cancel')),
          h('button', { key: 'ok', className: 'soul-btn primary', type: 'button', disabled: st.busy || (target === 'workspace' && !hasWorkspace), onClick: p.onSubmit }, st.busy ? t('saving') : t('raw_promote_submit')),
        ],
      },
        st.error ? h('div', { className: 'soul-errbox', role: 'alert' }, st.error) : null,
        formField(t('raw_promote_target_label'),
          h(SegmentedControl, {
            compact: true, ariaLabel: t('raw_promote_target_label'), value: target, disabled: st.busy,
            items: [
              { value: 'global', label: t('raw_promote_target_global') },
              { value: 'workspace', label: t('raw_promote_target_workspace'), disabled: !hasWorkspace },
              { value: 'topic', label: t('raw_promote_target_topic') },
              { value: 'timeline', label: t('raw_promote_target_timeline') },
            ],
            onChange: function (val) { p.onChange({ target: val, error: '' }) },
          })),
        target === 'workspace' && !hasWorkspace ? h('div', { className: 'soul-form-note' }, t('raw_promote_need_workspace')) : null,
        target === 'topic'
          ? [
              formField(t('raw_promote_topic_label'),
                h('input', { id: 'soul-promote-topic', type: 'text', className: 'soul-form-input', value: st.topic || '', placeholder: t('raw_promote_topic_ph'), disabled: st.busy, onChange: function (e) { p.onChange({ topic: e.target.value, error: '' }) } }),
                { key: 'topic-name', htmlFor: 'soul-promote-topic' }),
              formField(t('raw_promote_topic_scope_label'),
                h(SegmentedControl, { compact: true, ariaLabel: t('raw_promote_topic_scope_label'), value: st.topicScope === 'workspace' && hasWorkspace ? 'workspace' : 'global', disabled: st.busy, items: topicScopeItems, onChange: function (val) { p.onChange({ topicScope: val, error: '' }) } }),
                { key: 'topic-scope' }),
            ]
          : null,
        target === 'timeline'
          ? [
              formField(t('raw_promote_subject_label'),
                h('input', { id: 'soul-promote-subject', type: 'text', className: 'soul-form-input', value: st.subject || '', placeholder: todayStamp(), disabled: st.busy, onChange: function (e) { p.onChange({ subject: e.target.value, error: '' }) } }),
                { key: 'subject', htmlFor: 'soul-promote-subject' }),
              formField(t('raw_promote_predicate_label'),
                h('input', { id: 'soul-promote-predicate', type: 'text', className: 'soul-form-input', value: st.predicate || '', placeholder: t('raw_promote_predicate_ph'), disabled: st.busy, onChange: function (e) { p.onChange({ predicate: e.target.value, error: '' }) } }),
                { key: 'predicate', htmlFor: 'soul-promote-predicate' }),
            ]
          : null,
        formField(t('raw_detail_title'), h('div', { className: 'soul-promo-preview' }, String(raw.text || ''))))
    })

    /** Global Ctrl+K Command Palette: unified instant search across docs, topics, timeline, quotes, digests + actions. */
    var CommandPaletteModal = memo(function CommandPaletteModal(p) {
      var t = p.t
      var [term, setTerm] = useState('')
      var [idx, setIdx] = useState(0)
      var [remote, setRemote] = useState({ loading: false, timeline: [], raws: [], digests: [], totals: {}, query: '' })
      var searchSeq = useRef(0)
      var q = term.trim().toLowerCase()
      var rawTerm = term.trim()

      useEffect(function () {
        if (!p.open) return undefined
        var seqId = searchSeq.current + 1
        searchSeq.current = seqId
        if (rawTerm === '') {
          setRemote({ loading: false, timeline: [], raws: [], digests: [], totals: {}, query: '' })
          return undefined
        }
        setRemote({ loading: true, timeline: [], raws: [], digests: [], totals: {}, query: rawTerm })
        var timer = setTimeout(function () {
          var enc = encodeURIComponent(rawTerm)
          function fetchJson(url) {
            try {
              return fetch(url).then(function (r) { return r.json() }).catch(function () { return null })
            } catch (e) { return Promise.resolve(null) }
          }
          Promise.all([
            fetchJson(API + '?view=timeline&q=' + enc + '&status=all&limit=8'),
            fetchJson(API + '?view=raws&q=' + enc + '&status=active&limit=8'),
            fetchJson(API + '?view=digests&q=' + enc + '&status=active&scope=all&limit=8'),
          ]).then(function (results) {
            if (searchSeq.current !== seqId) return
            var tlRes = results[0]
            var rwRes = results[1]
            var dgRes = results[2]
            var tl = tlRes && tlRes.ok === true && Array.isArray(tlRes.rows) ? tlRes.rows : []
            var rw = rwRes && rwRes.ok === true ? (Array.isArray(rwRes.rows) ? rwRes.rows : (Array.isArray(rwRes.raws) ? rwRes.raws : [])) : []
            var dg = dgRes && dgRes.ok === true && Array.isArray(dgRes.rows) ? dgRes.rows : []
            setRemote({
              loading: false,
              timeline: tl,
              raws: rw,
              digests: dg,
              totals: {
                timeline: Number(tlRes && tlRes.total) || tl.length,
                raws: Number(rwRes && rwRes.total) || rw.length,
                digests: Number(dgRes && dgRes.total) || dg.length,
              },
              query: rawTerm,
            })
          }).catch(function () {
            if (searchSeq.current === seqId) setRemote({ loading: false, timeline: [], raws: [], digests: [], totals: {}, query: rawTerm })
          })
        }, 250)
        return function () { clearTimeout(timer) }
      }, [rawTerm, p.open])
      if (!p.open) return null

      var allLocal = Array.isArray(p.items) ? p.items : []
      var filteredLocal = allLocal.filter(function (it) {
        if (!q) return true
        var hay = [it.label || '', it.sub || '', it.keywords || '', it.content || ''].join('\n').toLowerCase()
        return hay.indexOf(q) >= 0
      })
      var actGrp = t('mind_cmdk_group_actions')
      var docGrp = t('mind_cmdk_group_docs')
      var tlGrp = t('mind_cmdk_group_timeline')
      var rawGrp = t('mind_cmdk_group_raws')
      var dgGrp = t('mind_cmdk_group_digests')
      var navGrp = t('mind_cmdk_group_nav')

      var localActions = filteredLocal.filter(function (it) { return it.group === actGrp })
      var localDocs = filteredLocal.filter(function (it) { return it.group === docGrp })
      var localNav = filteredLocal.filter(function (it) { return it.group === navGrp })
      var otherLocal = filteredLocal.filter(function (it) { return it.group !== actGrp && it.group !== docGrp && it.group !== navGrp })

      var remoteCurrent = remote.query === rawTerm
      var tlItems = (remoteCurrent ? remote.timeline || [] : []).map(function (row, i) {
        var label = (String(row.subject || '') + ' · ' + String(row.predicate || '')).replace(/^ · | · $/g, '')
        return {
          id: 'rtl-' + (row.id || i),
          remoteQuery: rawTerm,
          group: tlGrp,
          label: label,
          sub: String(row.object || '').slice(0, 60),
          run: function () { if (typeof p.onOpenTimeline === 'function') p.onOpenTimeline(row, rawTerm) },
        }
      })
      var rawItems = (remoteCurrent ? remote.raws || [] : []).map(function (row, i) {
        var txt = String(row.text || '').replace(/\s+/g, ' ').trim()
        return {
          id: 'rraw-' + (row.id || i),
          remoteQuery: rawTerm,
          group: rawGrp,
          label: txt.length > 72 ? txt.slice(0, 72) + '…' : txt,
          sub: row.role === 'assistant' ? t('mind_role_assistant') : t('mind_role_user'),
          run: function () { if (typeof p.onOpenRaw === 'function') p.onOpenRaw(row, rawTerm) },
        }
      })
      var digestItems = (remoteCurrent ? remote.digests || [] : []).map(function (row, i) {
        var label = String(row.taskHint || row.summary || '').replace(/\s+/g, ' ').trim()
        return {
          id: 'rdg-' + (row.id || i),
          remoteQuery: rawTerm,
          group: dgGrp,
          label: label.length > 72 ? label.slice(0, 72) + '…' : label,
          sub: row.workspaceName || (row.scopeKind === 'project' ? String(row.scopeKey || '') : t('muse_card_global')),
          run: function () { if (typeof p.onOpenDigest === 'function') p.onOpenDigest(row, rawTerm) },
        }
      })

      var categories = [{ key: 'actions', label: actGrp, items: localActions }]
      if (localDocs.length + otherLocal.length > 0 || rawTerm !== '') {
        categories.push({ key: 'docs', label: docGrp, items: localDocs.concat(otherLocal), showCount: true })
      }
      if (rawTerm !== '') {
        categories.push({ key: 'timeline', label: tlGrp, items: tlItems, showCount: true, total: remoteCurrent ? remote.totals && remote.totals.timeline : undefined })
        categories.push({ key: 'raws', label: rawGrp, items: rawItems, showCount: true, total: remoteCurrent ? remote.totals && remote.totals.raws : undefined })
        categories.push({ key: 'digests', label: dgGrp, items: digestItems, showCount: true, total: remoteCurrent ? remote.totals && remote.totals.digests : undefined })
      }
      categories.push({ key: 'nav', label: navGrp, items: localNav })

      var flatItems = []
      categories.forEach(function (cat) { cat.items.forEach(function (it) { flatItems.push(it) }) })
      var activeIdx = flatItems.length > 0 ? Math.min(idx, flatItems.length - 1) : 0

      function runItem(item) {
        if (!item) return
        if (item.remoteQuery !== undefined && item.remoteQuery !== rawTerm) return
        p.onClose()
        if (typeof item.run === 'function') item.run()
      }

      var listNodes = []
      var optionCounter = 0
      categories.forEach(function (cat) {
        if (cat.key === 'actions' && cat.items.length === 0 && rawTerm !== '') return
        if (cat.key === 'nav' && cat.items.length === 0) return
        if (cat.items.length === 0 && !cat.showCount) return
        listNodes.push(h('div', { key: 'g-' + cat.key, className: 'soul-cmdk-group' },
          h('span', null, cat.label),
          cat.showCount || cat.key === 'docs'
            ? h('span', { className: 'soul-cmdk-group-count' }, Number.isFinite(cat.total) && cat.total > cat.items.length ? cat.items.length + ' / ' + cat.total : String(cat.items.length))
            : null))
        cat.items.forEach(function (item) {
          var myIdx = optionCounter
          optionCounter += 1
          var isActive = myIdx === activeIdx
          listNodes.push(h('button', {
            key: 'opt-' + item.id + '-' + myIdx,
            type: 'button',
            role: 'option',
            'aria-selected': isActive ? 'true' : 'false',
            className: 'soul-cmdk-item' + (isActive ? ' active' : ''),
            onMouseEnter: function () { setIdx(myIdx) },
            onClick: function () { runItem(item) },
          },
            h('span', { className: 'soul-cmdk-item-text' }, item.label),
            item.sub ? h('span', { className: 'soul-cmdk-item-sub' }, item.sub) : null))
        })
      })
      if (flatItems.length === 0) {
        listNodes.push(h('div', { key: 'empty', className: 'soul-cmdk-empty' }, t('mind_cmdk_empty')))
      }
      if (rawTerm !== '' && remote.loading) {
        listNodes.push(h('div', { key: 'searching', className: 'soul-cmdk-empty' }, t('mind_cmdk_searching')))
      }

      return h('div', { className: 'soul-cmdk-root', onClick: function (e) { if (e.target === e.currentTarget) p.onClose() } },
        h('section', {
          className: 'soul-cmdk',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t('mind_cmdk_trigger'),
          tabIndex: -1,
          ref: function (el) { p.dialogRef.current = el },
          onKeyDown: function (e) {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); p.onClose(); return }
            if (e.key === 'ArrowDown' && flatItems.length > 0) { e.preventDefault(); setIdx((activeIdx + 1) % flatItems.length); return }
            if (e.key === 'ArrowUp' && flatItems.length > 0) { e.preventDefault(); setIdx((activeIdx - 1 + flatItems.length) % flatItems.length); return }
            if (e.key === 'Enter' && flatItems.length > 0) { e.preventDefault(); runItem(flatItems[activeIdx]); return }
            trapDialogFocus(p.dialogRef.current, e)
          },
        },
          h('div', { className: 'soul-cmdk-head' },
            iconSearch(),
            h('input', {
              id: 'soul-cmdk-input',
              type: 'text',
              value: term,
              placeholder: t('mind_cmdk_placeholder'),
              'aria-label': t('mind_cmdk_placeholder'),
              title: t('mind_cmdk_hint'),
              onChange: function (e) { setTerm(e.target.value); setIdx(0) },
            }),
            h('span', { className: 'soul-kbd', 'aria-hidden': 'true' }, 'Esc')),
          h('div', { className: 'soul-cmdk-list', role: 'listbox' }, listNodes)))
    })

    function formatShortDateRange(since, until, nowMsFn) {
      if (!since && !until) return ''
      var curYearPrefix = String(new Date(nowMsFn()).getFullYear()) + '-'
      function shortPart(iso) {
        if (!iso) return ''
        var s = String(iso)
        if (s.indexOf(curYearPrefix) === 0) return s.slice(5).replace('-', '/')
        return s.replace(/-/g, '/')
      }
      if (since && until) return shortPart(since) + ' – ' + shortPart(until)
      if (since) return shortPart(since) + ' –'
      return '– ' + shortPart(until)
    }

    function renderInlineCalendar(opts) {
      var t = opts.t
      var calView = opts.calView
      var setCalView = opts.setCalView
      var since = opts.since || ''
      var until = opts.until || ''
      var hasCustomDates = Boolean(since || until)
      function pad2(n) { return n < 10 ? '0' + n : String(n) }
      function toIso(y, m, d) { return y + '-' + pad2(m + 1) + '-' + pad2(d) }
      function shiftMonth(delta) {
        setCalView(function (prev) {
          var dt = new Date(prev.year, prev.month + delta, 1)
          return { year: dt.getFullYear(), month: dt.getMonth() }
        })
      }
      var nowDate = new Date(opts.nowMs())
      var todayIso = toIso(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate())
      var firstDay = new Date(calView.year, calView.month, 1)
      var startOffset = (firstDay.getDay() + 6) % 7
      var daysInMonth = new Date(calView.year, calView.month + 1, 0).getDate()
      var prevDays = new Date(calView.year, calView.month, 0).getDate()
      var totalCells = (startOffset + daysInMonth) <= 35 ? 35 : 42
      var cells = []
      var ci
      for (ci = 0; ci < totalCells; ci += 1) {
        var cellY = calView.year
        var cellM = calView.month
        var cellD = 1
        var inMonth = true
        if (ci < startOffset) {
          var prevDt = new Date(calView.year, calView.month - 1, 1)
          cellY = prevDt.getFullYear()
          cellM = prevDt.getMonth()
          cellD = prevDays - startOffset + ci + 1
          inMonth = false
        } else if (ci < startOffset + daysInMonth) {
          cellD = ci - startOffset + 1
        } else {
          var nextDt = new Date(calView.year, calView.month + 1, 1)
          cellY = nextDt.getFullYear()
          cellM = nextDt.getMonth()
          cellD = ci - startOffset - daysInMonth + 1
          inMonth = false
        }
        cells.push({ iso: toIso(cellY, cellM, cellD), day: cellD, inMonth: inMonth })
      }
      var isZhLocale = t('mind_raw_days_all') === '不限时间'
      var wkLabels = isZhLocale ? ['一', '二', '三', '四', '五', '六', '日'] : ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']
      return h('div', { className: 'soul-raws-date-section' },
        h('div', { className: 'soul-tl-dd-sep', role: 'separator' }),
        h('div', { className: 'soul-raws-date-pop' },
          h('div', { className: 'soul-raws-date-pop-head' },
            h('span', { className: 'soul-raws-date-pop-title' }, t('mind_raw_date_custom')),
            hasCustomDates
              ? h('button', {
                  type: 'button',
                  className: 'soul-raws-date-clear',
                  title: t('mind_raw_date_clear'),
                  'aria-label': t('mind_raw_date_clear'),
                  onClick: opts.onClear,
                }, t('mind_raw_date_clear'))
              : null),
          hasCustomDates
            ? h('div', { className: 'soul-raws-cal-range' },
                h('span', null, since || '…'),
                h('span', { 'aria-hidden': 'true' }, '→'),
                h('span', null, until || '…'))
            : null,
          h('div', { className: 'soul-raws-cal-nav' },
            h('button', {
              type: 'button',
              className: 'soul-raws-cal-nav-btn soul-raws-cal-prev',
              'aria-label': 'Previous month',
              onClick: function () { shiftMonth(-1) },
            }, '‹'),
            h('span', { className: 'soul-raws-cal-month' }, calView.year + ' / ' + pad2(calView.month + 1)),
            h('button', {
              type: 'button',
              className: 'soul-raws-cal-nav-btn soul-raws-cal-next',
              'aria-label': 'Next month',
              onClick: function () { shiftMonth(1) },
            }, '›')),
          h('div', { className: 'soul-raws-cal-grid' },
            wkLabels.map(function (wk, wi) {
              return h('span', { key: 'wk-' + wi, className: 'soul-raws-cal-wk' }, wk)
            }).concat(cells.map(function (c) {
              var isStart = since === c.iso
              var isEnd = until === c.iso
              var isSelected = isStart || isEnd
              var inRange = Boolean(since && until && c.iso > since && c.iso < until)
              var isToday = c.iso === todayIso
              var cls = 'soul-raws-cal-day'
                + (c.inMonth ? '' : ' muted')
                + (isToday ? ' today' : '')
                + (inRange ? ' in-range' : '')
                + (isSelected ? ' selected' : '')
              return h('button', {
                key: c.iso,
                type: 'button',
                className: cls,
                'data-date': c.iso,
                'aria-label': c.iso,
                'aria-pressed': isSelected ? 'true' : 'false',
                onClick: function () { opts.onPickDate(c.iso) },
              }, String(c.day))
            })))))
    }

    /** Long-term conclusion timeline & related records workspace. */
    var TimelineWorkspace = memo(function TimelineWorkspace(p) {
      var t = p.t
      var tl = p.timeline
      var rows = Array.isArray(tl.rows) ? tl.rows : []
      var counts = tl.counts || { active: 0, superseded: 0, all: 0 }
      var sel = p.selectedRow
      var detail = p.detail
      var workspaces = Array.isArray(p.workspaces) ? p.workspaces : []
      var nowMsFn = typeof p.nowMs === 'function' ? p.nowMs : function () { return Date.now() }
      var [revising, setRevising] = useState(false)
      var [reviseVal, setReviseVal] = useState('')
      var [showAllVersions, setShowAllVersions] = useState(false)
      var [showRawHistory, setShowRawHistory] = useState(false)
      var [openMenu, setOpenMenu] = useState(null)
      var [calView, setCalView] = useState(function () {
        var d = new Date(nowMsFn())
        return { year: d.getFullYear(), month: d.getMonth() }
      })
      var filterRowRef = useRef(null)
      var detailMoreRef = useRef(null)

      useEffect(function () {
        setRevising(false)
        setReviseVal('')
        setShowAllVersions(false)
        setShowRawHistory(false)
        setOpenMenu(null)
      }, [sel && sel.id])

      useEffect(function () {
        if (openMenu === null) return undefined
        function onDocDown(e) {
          var root = filterRowRef.current
          if (root && e && e.target && typeof root.contains === 'function' && root.contains(e.target)) return
          var moreRoot = detailMoreRef.current
          if (moreRoot && e && e.target && typeof moreRoot.contains === 'function' && moreRoot.contains(e.target)) return
          setOpenMenu(null)
        }
        function onDocKey(e) {
          if (e && e.key === 'Escape') setOpenMenu(null)
        }
        if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
          document.addEventListener('mousedown', onDocDown)
          document.addEventListener('keydown', onDocKey)
          return function () {
            if (typeof document.removeEventListener === 'function') {
              document.removeEventListener('mousedown', onDocDown)
              document.removeEventListener('keydown', onDocKey)
            }
          }
        }
        return undefined
      }, [openMenu])

      function onListKeyDown(e) {
        if (!e || rows.length === 0) return
        var curIdx = sel ? rows.findIndex(function (r) { return r && r.id === sel.id }) : -1
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          var next = rows[Math.min(rows.length - 1, curIdx + 1)]
          if (next) p.onSelect(next)
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          var prev = rows[Math.max(0, curIdx - 1)]
          if (prev) p.onSelect(prev)
        }
      }

      var scopeOptions = [{ value: 'all', label: t('mind_tl_scope_all') }, { value: 'global', label: t('mind_tl_scope_global') }].concat(
        workspaces.map(function (w) { return { value: 'ws:' + w.scopeKey, label: w.workspaceName || w.scopeKey } }),
      )
      var tlDays = Number(p.daysFilter) || 0
      var tlSince = p.sinceFilter || ''
      var tlUntil = p.untilFilter || ''
      var hasCustomDates = Boolean(tlSince || tlUntil)
      var hasTimeFilter = hasCustomDates || tlDays > 0
      var dayOptions = [
        { value: 0, label: t('mind_raw_days_all') },
        { value: 7, label: t('mind_raw_days_7') },
        { value: 30, label: t('mind_raw_days_30') },
      ]
      var selectedDayOpt = dayOptions.filter(function (dw) { return dw.value === tlDays })[0] || dayOptions[0]
      var timeTriggerLabel = hasCustomDates ? formatShortDateRange(tlSince, tlUntil, nowMsFn) : selectedDayOpt.label
      var timeTriggerTitle = hasCustomDates ? ((tlSince || '…') + ' ~ ' + (tlUntil || '…')) : selectedDayOpt.label
      var selectedScope = scopeOptions.filter(function (sc) { return sc.value === p.scopeFilter })[0] || scopeOptions[0]
      var emptyMessage = p.query
        ? t('no_match')
        : (p.statusFilter === 'superseded'
            ? t('mind_tl_empty_history')
            : ((p.onlyChanged || hasTimeFilter) ? t('mind_tl_empty_filtered') : t('mind_tl_empty')))

      var leftPane = h('aside', { className: 'soul-tl-pane', 'aria-label': t('muse_tab_timeline') },
        h('div', { className: 'soul-tl-head' },
          h('div', { className: 'soul-tl-top-row' },
            h('label', { className: 'soul-raws-search' },
              iconSearch(),
              h('input', {
                id: 'soul-tl-search',
                type: 'text',
                value: p.query,
                placeholder: t('mind_tl_search_placeholder'),
                'aria-label': t('mind_tl_search_placeholder'),
                onChange: function (e) { p.onQueryChange(e.target.value) },
              }),
              p.query ? h('button', {
                type: 'button',
                className: 'soul-raws-clear',
                'aria-label': t('mind_raw_search_clear'),
                onClick: function () { p.onQueryChange('') },
              }, '×') : null)),
          h(SegmentedControl, {
            compact: true,
            ariaLabel: t('muse_tab_timeline'),
            value: p.statusFilter,
            items: [
              { value: 'active', label: t('mind_tl_filter_active'), count: counts.active || 0 },
              { value: 'superseded', label: t('mind_tl_filter_superseded'), count: counts.superseded || 0 },
              { value: 'all', label: t('mind_tl_filter_all'), count: counts.all || 0 },
            ],
            onChange: p.onStatusChange,
          }),
          h('div', { className: 'soul-tl-filter-row', ref: filterRowRef },
            h('div', { className: 'soul-tl-dd' },
              h('button', {
                type: 'button',
                className: 'soul-tl-dd-trigger soul-tl-time-trigger' + (hasTimeFilter ? ' active' : ''),
                'aria-haspopup': 'listbox',
                'aria-expanded': openMenu === 'time' ? 'true' : 'false',
                title: timeTriggerTitle,
                onClick: function () { setOpenMenu(function (prev) { return prev === 'time' ? null : 'time' }) },
              },
                h('span', { className: 'soul-tl-dd-value' }, timeTriggerLabel),
                h('span', { className: 'soul-tl-dd-arrow' + (openMenu === 'time' ? ' open' : '') }, iconChevronDown())),
              openMenu === 'time'
                ? h('div', { className: 'soul-tl-dd-menu soul-raws-dd-menu has-dates', role: 'listbox', 'aria-label': t('mind_raw_meta_time') },
                    dayOptions.map(function (dw) {
                      var active = !hasCustomDates && tlDays === dw.value
                      return h('button', {
                        key: 'tl-d-' + dw.value,
                        type: 'button',
                        role: 'option',
                        'aria-selected': active ? 'true' : 'false',
                        title: dw.label,
                        className: 'soul-tl-dd-item soul-tl-time-option' + (active ? ' active' : ''),
                        onClick: function () { p.onDaysChange(dw.value); setOpenMenu(null) },
                      },
                        active ? h('span', { className: 'soul-tl-dd-check' }, iconCheck()) : h('span', { className: 'soul-tl-dd-check', 'aria-hidden': 'true' }),
                        h('span', { className: 'soul-tl-dd-item-label' }, dw.label))
                    }),
                    renderInlineCalendar({
                      t: t,
                      nowMs: nowMsFn,
                      calView: calView,
                      setCalView: setCalView,
                      since: tlSince,
                      until: tlUntil,
                      onPickDate: p.onPickDate,
                      onClear: p.onClearDates,
                    }))
                : null),
            h('div', { className: 'soul-tl-dd' },
              h('button', {
                type: 'button',
                className: 'soul-tl-dd-trigger soul-tl-scope-trigger' + (p.scopeFilter !== 'all' ? ' active' : ''),
                'aria-haspopup': 'listbox',
                'aria-expanded': openMenu === 'scope' ? 'true' : 'false',
                title: selectedScope.label,
                onClick: function () { setOpenMenu(function (prev) { return prev === 'scope' ? null : 'scope' }) },
              },
                h('span', { className: 'soul-tl-dd-value' }, selectedScope.label),
                h('span', { className: 'soul-tl-dd-arrow' + (openMenu === 'scope' ? ' open' : '') }, iconChevronDown())),
              openMenu === 'scope'
                ? h('div', { className: 'soul-tl-dd-menu', role: 'listbox', 'aria-label': t('mind_tl_scope_label') },
                    (function () {
                      var nodes = []
                      scopeOptions.forEach(function (sc, idx) {
                        if (idx === 2) nodes.push(h('div', { key: 'tl-scope-sep', className: 'soul-tl-dd-sep', 'aria-hidden': 'true' }))
                        var active = p.scopeFilter === sc.value
                        nodes.push(h('button', {
                          key: sc.value,
                          type: 'button',
                          role: 'option',
                          'aria-selected': active ? 'true' : 'false',
                          title: sc.label,
                          className: 'soul-tl-dd-item soul-tl-scope-btn' + (active ? ' active' : ''),
                          onClick: function () { p.onScopeChange(sc.value); setOpenMenu(null) },
                        },
                          active ? h('span', { className: 'soul-tl-dd-check' }, iconCheck()) : h('span', { className: 'soul-tl-dd-check', 'aria-hidden': 'true' }),
                          h('span', { className: 'soul-tl-dd-item-label' }, sc.label)))
                      })
                      return nodes
                    })())
                : null),
            h('button', {
              type: 'button',
              'aria-pressed': p.onlyChanged ? 'true' : 'false',
              className: 'soul-tl-chip' + (p.onlyChanged ? ' active' : ''),
              onClick: function () { setOpenMenu(null); p.onOnlyChangedChange(!p.onlyChanged) },
            }, t('mind_tl_only_changed')))),
        h(VirtualList, {
          items: rows,
          rowHeight: 92,
          className: 'soul-raws-scroll',
          loading: tl.loading,
          loadingLabel: t('loading'),
          onKeyDown: onListKeyDown,
          empty: h('div', { className: 'soul-raws-empty' }, emptyMessage),
          renderItem: function (row) {
            var active = sel !== null && sel.id === row.id
            var versionCount = Math.max(Number(row.versionCount) || 1, Array.isArray(row.versions) ? row.versions.length : 1)
            var scopeName = typeof p.scopeNameOf === 'function' ? p.scopeNameOf(row) : workspaceDisplayName(null, row.scopeKind, row.scopeKey, row, t)
            var isActive = row.active === true || (row.active === undefined && row.validTo == null)
            return h('button', {
              key: row.id,
              type: 'button',
              className: 'soul-tl-item' + (active ? ' active' : '') + (!isActive ? ' superseded' : ''),
              'aria-current': active ? 'true' : undefined,
              onClick: function () { p.onSelect(row) },
            },
              h('div', { className: 'soul-tl-item-top' },
                h('span', { className: 'soul-tl-subj' }, row.subject + ' · ' + row.predicate),
                h('span', { className: 'soul-tl-meta' },
                  row.pinned ? h('span', { className: 'soul-tl-pin-ico', title: t('mind_tl_pinned_tag') }, iconPin()) : null,
                  h('span', null, formatDate(row.validFrom || row.eventTs)))),
              h('div', { className: 'soul-tl-item-meta' },
                h('span', { className: 'soul-tl-ws-tag' }, scopeName),
                versionCount > 1
                  ? h('span', { className: 'soul-tl-ver-pill' }, t('mind_tl_versions_total', { 0: versionCount }))
                  : null,
                !isActive ? h('span', { className: 'soul-tl-ver-stale' }, t('mind_tl_status_superseded')) : null),
              h('div', { className: 'soul-tl-obj soul-tl-fact-md' }, renderFactMarkdown(row.object, 'tlrow-' + row.id)))
          },
          footer: (function () {
            var loaded = Number.isFinite(tl.loadedCount) ? tl.loadedCount : rows.length
            return loaded < tl.total
              ? h('button', { type: 'button', className: 'soul-raws-more', disabled: tl.loadingMore === true, onClick: p.onLoadMore }, tl.loadingMore === true ? t('loading') : t('raw_load_more', { 0: Math.max(0, tl.total - loaded) }))
              : null
          })(),
        }))

      var rightPane = null
      if (!sel) {
        rightPane = h('div', { className: 'soul-raws-empty-reader' }, t('mind_tl_empty_pick'))
      } else {
        var effectiveHistory = detail && Array.isArray(detail.history) && detail.history.length > 0 ? detail.history.slice() : [sel]
        effectiveHistory.sort(function (a, b) { return Number(a.validFrom || 0) - Number(b.validFrom || 0) })
        var history = effectiveHistory.slice().reverse()
        var totalVersions = Math.max(history.length, Number(sel.versionCount) || 0)
        var rawAuditHistory = detail && Array.isArray(detail.rawHistory) && detail.rawHistory.length > 0
          ? detail.rawHistory.slice().sort(function (a, b) { return Number(b.validFrom || 0) - Number(a.validFrom || 0) })
          : []
        var rawAuditCount = Number(detail && detail.rawHistoryCount) || rawAuditHistory.length
        var sourceRaws = detail && Array.isArray(detail.sourceRaws) ? detail.sourceRaws : []
        var activeVer = null
        for (var hi = 0; hi < effectiveHistory.length; hi += 1) {
          if (effectiveHistory[hi] && effectiveHistory[hi].active) activeVer = effectiveHistory[hi]
        }
        if (!activeVer) activeVer = history[0] || sel
        var focusQuery = [sel && sel.subject, sel && sel.predicate, activeVer && activeVer.object].filter(Boolean).join(' ')
        var visibleHistory = history.length > 3 && !showAllVersions ? history.slice(0, 2) : history
        var selScopeName = typeof p.scopeNameOf === 'function' ? p.scopeNameOf(sel) : workspaceDisplayName(null, sel.scopeKind, sel.scopeKey, sel, t)
        var activeIsActive = activeVer && activeVer.active === true
        var headActs = [
          h('button', { key: 'doc', type: 'button', className: 'soul-btn small ghost', onClick: function () { p.onOpenDoc(sel) } }, t('mind_tl_open_doc_btn')),
          h('div', { key: 'more', className: 'soul-tl-dd', ref: detailMoreRef },
            h('button', {
              type: 'button',
              className: 'soul-btn small ghost soul-tl-more-btn',
              disabled: p.busy,
              title: t('mind_tl_more_actions'),
              'aria-label': t('mind_tl_more_actions'),
              'aria-haspopup': 'menu',
              'aria-expanded': openMenu === 'detail-more' ? 'true' : 'false',
              onClick: function () { setOpenMenu(function (prev) { return prev === 'detail-more' ? null : 'detail-more' }) },
            }, '⋯'),
            openMenu === 'detail-more'
              ? h('div', { className: 'soul-tl-dd-menu align-right', role: 'menu', 'aria-label': t('mind_tl_more_actions') },
                  activeIsActive
                    ? h('button', {
                        key: 'retract',
                        type: 'button',
                        role: 'menuitem',
                        className: 'soul-tl-dd-item',
                        disabled: p.busy,
                        onClick: function () { setOpenMenu(null); p.onRetract(activeVer) },
                      }, h('span', { className: 'soul-tl-dd-item-label' }, t('mind_tl_retract_btn')))
                    : h('button', {
                        key: 'restore',
                        type: 'button',
                        role: 'menuitem',
                        className: 'soul-tl-dd-item',
                        disabled: p.busy,
                        onClick: function () { setOpenMenu(null); p.onRestore(activeVer) },
                      }, h('span', { className: 'soul-tl-dd-item-label' }, t('mind_tl_restore_btn'))),
                  h('button', {
                    key: 'pin',
                    type: 'button',
                    role: 'menuitem',
                    className: 'soul-tl-dd-item' + (activeVer && activeVer.pinned ? ' active' : ''),
                    disabled: p.busy,
                    onClick: function () { setOpenMenu(null); p.onTogglePin(activeVer) },
                  }, h('span', { className: 'soul-tl-dd-check' }, iconPin()), h('span', { className: 'soul-tl-dd-item-label' }, activeVer && activeVer.pinned ? t('mind_tl_unpin_btn') : t('mind_tl_pin_btn'))),
                  h('button', {
                    key: 'revise',
                    type: 'button',
                    role: 'menuitem',
                    className: 'soul-tl-dd-item',
                    disabled: p.busy,
                    onClick: function () { setOpenMenu(null); setRevising(!revising); setReviseVal((activeVer && activeVer.object) || '') },
                  }, h('span', { className: 'soul-tl-dd-item-label' }, t('mind_tl_revise_btn'))))
              : null),
        ]

        rightPane = [
          h('div', { key: 'head', className: 'soul-tl-detail-head' },
            h('div', { className: 'soul-tl-detail-copy' },
              h('h2', { className: 'soul-tl-detail-title' }, sel.subject + ' · ' + sel.predicate),
              h('div', { className: 'soul-tl-detail-sub' },
                selScopeName + ' · ' + (activeIsActive ? t('mind_tl_status_active') : t('mind_tl_status_superseded')) + ' · ' + t('mind_tl_versions_total', { 0: totalVersions }))),
            h('div', { className: 'soul-tl-detail-acts' }, headActs)),
          revising
            ? h('div', { key: 'rev', className: 'soul-tl-revise' },
                h('textarea', {
                  value: reviseVal,
                  placeholder: t('mind_tl_revise_placeholder'),
                  'aria-label': t('mind_tl_revise_placeholder'),
                  disabled: p.busy,
                  onChange: function (e) { setReviseVal(e.target.value) },
                  onKeyDown: function (e) {
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && reviseVal.trim() !== '' && !p.busy) {
                      e.preventDefault()
                      p.onRevise(sel, reviseVal.trim())
                      setRevising(false)
                    } else if (e.key === 'Escape') {
                      setRevising(false)
                    }
                  },
                }),
                h('div', { className: 'soul-tl-revise-acts' },
                  h('button', { type: 'button', className: 'soul-btn small', onClick: function () { setRevising(false) } }, t('cancel')),
                  h('button', {
                    type: 'button',
                    className: 'soul-btn small primary',
                    disabled: p.busy || reviseVal.trim() === '' || reviseVal.trim() === (activeVer && activeVer.object),
                    onClick: function () { p.onRevise(sel, reviseVal.trim()); setRevising(false) },
                  }, t('save'))))
            : null,
          h('div', { key: 'body', className: 'soul-tl-body' },
            h('div', { className: 'soul-tl-sheet' },
              detail && detail.loading
                ? h(SkeletonLines, { widths: ['35%', '90%', '72%', '84%'], label: t('loading') })
                : [
                    h('section', { key: 'rail', className: 'soul-tl-sec' },
                      h('h3', { className: 'soul-tl-sec-title' }, t('mind_tl_rail_title') + ' (' + totalVersions + ')'),
                      h('div', { className: 'soul-tl-rail' },
                        visibleHistory.map(function (ver) {
                          var descIdx = history.indexOf(ver)
                          var verNum = history.length - descIdx
                          var older = descIdx + 1 < history.length ? history[descIdx + 1] : null
                          var timeLabel = ver.active
                            ? t('mind_tl_valid_from', { 0: formatFullDate(ver.validFrom) })
                            : t('mind_tl_valid_range', { 0: formatFullDate(ver.validFrom), 1: formatFullDate(ver.validTo) })
                          var diffNodes = older
                            ? renderFactDiff(older.object, ver.object, 'fd-' + (ver.id || descIdx))
                            : renderFactMarkdown(ver.object, 'fv-' + (ver.id || descIdx))
                          return h('div', { key: ver.id, className: 'soul-tl-node' + (ver.active ? ' active' : '') },
                            h('span', { className: 'soul-tl-dot', 'aria-hidden': 'true' }),
                            h('div', { className: 'soul-tl-node-main' },
                              h('div', { className: 'soul-tl-node-head' },
                                h('span', { className: 'soul-tl-node-state' }, 'v' + verNum + ' · ' + (ver.active ? t('mind_tl_status_active') : t('mind_tl_status_superseded'))),
                                ver.pinned ? h('span', { className: 'soul-tl-release-tag' }, t('mind_tl_pinned_tag')) : null,
                                h('span', { className: 'soul-tl-node-time' }, timeLabel)),
                              h('div', { className: 'soul-tl-node-val soul-tl-fact-md' }, diffNodes),
                              Number(ver.duplicateCount) > 1
                                ? h('div', { className: 'soul-tl-node-note' }, t('mind_tl_merged_versions', { 0: Number(ver.duplicateCount) - 1 }))
                                : null))
                        })),
                      history.length > 3
                        ? h('button', {
                            type: 'button',
                            className: 'soul-tl-hist-more',
                            onClick: function () { setShowAllVersions(!showAllVersions) },
                          }, showAllVersions ? t('mind_tl_hide_older') : t('mind_tl_show_older', { 0: history.length - 2 }))
                        : null,
                      rawAuditCount > totalVersions
                        ? h('div', { className: 'soul-tl-audit' },
                            h('button', {
                              type: 'button',
                              className: 'soul-tl-hist-more',
                              'aria-expanded': showRawHistory ? 'true' : 'false',
                              onClick: function () { setShowRawHistory(!showRawHistory) },
                            }, showRawHistory ? t('mind_tl_hide_raw_history') : t('mind_tl_show_raw_history', { 0: rawAuditCount })),
                            showRawHistory
                              ? h('div', { className: 'soul-tl-audit-list' },
                                  rawAuditHistory.map(function (ver) {
                                    var auditTime = ver.active
                                      ? t('mind_tl_valid_from', { 0: formatFullDate(ver.validFrom) })
                                      : t('mind_tl_valid_range', { 0: formatFullDate(ver.validFrom), 1: formatFullDate(ver.validTo) })
                                    return h('div', { key: ver.id, className: 'soul-tl-audit-row' },
                                      h('div', { className: 'soul-tl-audit-time' }, auditTime),
                                      h('div', { className: 'soul-tl-audit-val' }, renderFactMarkdown(ver.object, 'fa-' + (ver.id || ''))))
                                  }))
                              : null)
                        : null),
                    sourceRaws.length > 0
                      ? h('section', { key: 'src', className: 'soul-tl-sec' },
                          h('h3', { className: 'soul-tl-sec-title' }, t('mind_tl_sources_title')),
                          sourceRaws.map(function (raw) {
                            if (raw && raw.tombstone === true) {
                              var tombLabel = raw.status === 'deleted'
                                ? t('mind_tl_src_tombstone_deleted')
                                : (raw.status === 'retired' ? t('mind_tl_src_tombstone_retired') : t('mind_tl_src_tombstone_missing'))
                              return h('div', { key: raw.id, className: 'soul-tl-src-tombstone', role: 'note' },
                                h('span', { className: 'soul-tl-src-tombstone-badge' }, tombLabel),
                                raw.ts ? h('span', { className: 'soul-tl-src-tombstone-time' }, formatFullDate(raw.ts)) : null)
                            }
                            return h(QuotePreviewCard, {
                              key: raw.id,
                              role: raw.role,
                              timestamp: formatFullDate(raw.ts),
                              text: raw.text,
                              previewText: focusQuoteExcerpt(raw.text, focusQuery, 240),
                              expandable: true,
                              jumpLabel: t('mind_tl_jump_raw') + ' →',
                              onJump: function () { p.onJumpRaw(raw) },
                              onOpen: function () { p.onJumpRaw(raw) },
                              t: t,
                              keyPrefix: 'tl-src-' + raw.id,
                            })
                          }))
                      : null,
                  ])),
        ]
      }

      return h('div', { className: 'soul-tl-split' },
        leftPane,
        h('section', { className: 'soul-tl-detail', 'aria-label': t('mind_tl_rail_title') }, rightPane))
    })

    /** Isolated left tree for Documents & L1 Topic Shards. */
    var DocTreeNav = memo(function DocTreeNav(p) {
      var t = p.t
      var [filter, setFilter] = useState('')
      var q = filter.trim().toLowerCase()
      // Collapsed/expanded state of each workspace's shard group, keyed by scopeKey.
      // Kept in memory only: reopening the panel falls back to the defaults below.
      var [openMap, setOpenMap] = useState({})
      var [moreTopicsMap, setMoreTopicsMap] = useState({})
      var TOPIC_COLLAPSE_LIMIT = 6

      function toggleMoreTopics(groupKey) {
        setMoreTopicsMap(function (prev) {
          var next = Object.assign({}, prev)
          next[groupKey] = prev[groupKey] !== true
          return next
        })
      }

      function sliceTopicsWithActive(list, keyFn, groupKey) {
        var expanded = moreTopicsMap[groupKey] === true
        if (q !== '' || expanded || list.length <= TOPIC_COLLAPSE_LIMIT) {
          return { items: list, hidden: 0, hiddenDirty: false, expandable: q === '' && list.length > TOPIC_COLLAPSE_LIMIT, expanded: expanded }
        }
        var sliced = list.slice(0, TOPIC_COLLAPSE_LIMIT)
        var activeIdx = -1
        for (var i = TOPIC_COLLAPSE_LIMIT; i < list.length; i += 1) {
          if (p.activeKey === keyFn(list[i])) { activeIdx = i; break }
        }
        if (activeIdx >= 0) sliced[TOPIC_COLLAPSE_LIMIT - 1] = list[activeIdx]
        var shownKeys = {}
        for (var j = 0; j < sliced.length; j += 1) shownKeys[keyFn(sliced[j])] = true
        var hiddenDirty = false
        for (var k = 0; k < list.length; k += 1) {
          var lk = keyFn(list[k])
          if (!shownKeys[lk] && p.dirtyKeys[lk] === true) { hiddenDirty = true; break }
        }
        return { items: sliced, hidden: list.length - sliced.length, hiddenDirty: hiddenDirty, expandable: true, expanded: false }
      }

      function matches(str) { return !q || String(str || '').toLowerCase().indexOf(q) >= 0 }

      function topicKeyOf(w, tp) { return 'topic:ws:' + w.scopeKey + ':' + tp.topic }
      function hasActiveTopic(w) {
        return (Array.isArray(w.topics) ? w.topics : []).some(function (tp) { return p.activeKey === topicKeyOf(w, tp) })
      }
      function hasDirtyTopic(w) {
        return (Array.isArray(w.topics) ? w.topics : []).some(function (tp) { return p.dirtyKeys[topicKeyOf(w, tp)] === true })
      }
      // hasActiveTopic must win over a manual collapse: opening a shard from the
      // command palette / a new-topic dialog / an inline link switches activeKey,
      // and the group has to show the shard that is now open.
      function isGroupOpen(w) {
        if (q !== '') return true
        if (hasActiveTopic(w)) return true
        return w.scopeKey in openMap ? openMap[w.scopeKey] === true : hasDirtyTopic(w)
      }
      function toggleGroup(w) {
        var open = isGroupOpen(w)
        setOpenMap(function (prev) {
          var next = Object.assign({}, prev)
          next[w.scopeKey] = !open
          return next
        })
        if (open && hasActiveTopic(w)) p.onSelect('ws:' + w.scopeKey)
      }

      var globalDocs = p.globalDocs || []
      var globalTopics = p.globalTopics || []
      var wsList = p.wsList || []

      function globalTopicKeyOf(tp) { return 'topic:global:' + tp.topic }
      function hasActiveGlobalTopic() {
        return globalTopics.some(function (tp) { return p.activeKey === globalTopicKeyOf(tp) })
      }
      function hasDirtyGlobalTopic() {
        return globalTopics.some(function (tp) { return p.dirtyKeys[globalTopicKeyOf(tp)] === true })
      }
      function isGlobalTopicsOpen() {
        if (q !== '') return true
        if (hasActiveGlobalTopic()) return true
        return '__global__' in openMap ? openMap['__global__'] === true : hasDirtyGlobalTopic()
      }
      function toggleGlobalTopics() {
        var open = isGlobalTopicsOpen()
        setOpenMap(function (prev) {
          var next = Object.assign({}, prev)
          next['__global__'] = !open
          return next
        })
        if (open && hasActiveGlobalTopic()) p.onSelect('global-memory')
      }

      var shownGlobalDocs = globalDocs.filter(function (d) { return matches(d.name) || matches(d.sub) })
      var shownGlobalTopics = globalTopics.filter(function (tp) { return matches(tp.topic) || matches('topics/' + tp.topic) })
      var shownWs = wsList.filter(function (w) {
        if (matches(w.workspaceName) || matches(w.scopeKey) || matches('MEMORY.md')) return true
        var topics = Array.isArray(w.topics) ? w.topics : []
        return topics.some(function (tp) { return matches(tp.topic) })
      })
      var totalMatches = shownGlobalDocs.length + shownGlobalTopics.length + shownWs.length

      return h('aside', { className: 'soul-wb-nav', 'aria-label': t('muse_tab_docs') },
        h('div', { className: 'soul-wb-nav-search' },
          h('label', { className: 'soul-wb-filter-box' },
            iconSearch(),
            h('input', {
              type: 'text',
              value: filter,
              placeholder: t('mind_doc_filter_placeholder'),
              'aria-label': t('mind_doc_filter_placeholder'),
              onChange: function (e) { setFilter(e.target.value) },
            }),
            filter ? h('button', {
              type: 'button',
              className: 'soul-raws-clear',
              'aria-label': t('mind_raw_search_clear'),
              onClick: function () { setFilter('') },
            }, '×') : null)),
        h('div', { className: 'soul-wb-nav-scroll' },
          totalMatches === 0 && q
            ? h('div', { className: 'soul-wb-nav-empty' }, t('mind_doc_filter_empty'))
            : null,
          shownGlobalDocs.length > 0 || shownGlobalTopics.length > 0 || !q
            ? h('div', { className: 'soul-wb-nav-group' },
                h('div', { className: 'soul-wb-nav-title' },
                  h('span', null, t('mind_group_global')),
                  h('button', {
                    type: 'button',
                    className: 'soul-wb-nav-add',
                    title: t('mind_topic_new'),
                    onClick: function () { p.onNewTopic('global', '', '') },
                  }, iconPlus(), t('mind_topic_new'))),
                shownGlobalDocs.map(function (item) {
                  var active = p.activeKey === item.key
                  var dirty = p.dirtyKeys[item.key] === true
                  var nearOrOver = item.budget !== null && item.chars >= Math.round(item.budget * 0.85)
                  var isGlobalMemory = item.key === 'global-memory'
                  var showGlobalCaret = isGlobalMemory && globalTopics.length > 0 && q === ''
                  var globalOpen = isGlobalMemory ? isGlobalTopicsOpen() : false
                  var globalCollapsed = showGlobalCaret && !globalOpen
                  var globalAggDirty = globalCollapsed && hasDirtyGlobalTopic()
                  var btn = h('button', {
                    key: item.key,
                    type: 'button',
                    className: 'soul-wb-nav-item' + (active ? ' active' : ''),
                    'aria-current': active ? 'page' : undefined,
                    onClick: function () { p.onSelect(item.key) },
                  },
                    h('div', { className: 'soul-wb-nav-row' },
                      h('span', { className: 'soul-wb-nav-name' }, item.name),
                      globalCollapsed ? h('span', { className: 'soul-wb-nav-count', title: t('mind_topics_badge', { 0: globalTopics.length }) }, String(globalTopics.length)) : null,
                      nearOrOver ? h('span', { className: 'soul-wb-nav-warn' }, Math.round((item.chars / item.budget) * 100) + '%') : null,
                      dirty || globalAggDirty ? h('span', { className: 'soul-wb-dot-dirty', title: t('muse_unsaved') }) : null),
                    h('div', { className: 'soul-wb-nav-meta' },
                      h('span', null, item.sub),
                      h('span', null, shortMonthDay(item.updatedAt))))
                  if (!showGlobalCaret) return btn
                  return h('div', { key: item.key, className: 'soul-wb-ws-row-wrap has-topics' },
                    btn,
                    h('button', {
                      type: 'button',
                      className: 'soul-wb-ws-caret',
                      'aria-expanded': globalOpen ? 'true' : 'false',
                      'aria-label': globalOpen ? t('mind_topic_collapse') : t('mind_topic_expand'),
                      title: globalOpen ? t('mind_topic_collapse') : t('mind_topic_expand'),
                      onClick: function (e) {
                        if (e && e.stopPropagation) e.stopPropagation()
                        toggleGlobalTopics()
                      },
                    }, iconCaret()))
                }),
                isGlobalTopicsOpen() ? (function () {
                  var globalSlice = sliceTopicsWithActive(shownGlobalTopics, globalTopicKeyOf, '__global__')
                  var nodes = globalSlice.items.map(function (tp) {
                    var key = 'topic:global:' + tp.topic
                    var active = p.activeKey === key
                    var dirty = p.dirtyKeys[key] === true
                    return h('button', {
                      key: key,
                      type: 'button',
                      className: 'soul-wb-nav-item topic' + (active ? ' active' : ''),
                      'aria-current': active ? 'page' : undefined,
                      title: tp.path,
                      onClick: function () { p.onSelect(key) },
                    },
                      h('div', { className: 'soul-wb-nav-row' },
                        h('span', { className: 'soul-wb-nav-name' }, tp.topic),
                        dirty ? h('span', { className: 'soul-wb-dot-dirty', title: t('muse_unsaved') }) : null,
                        h('span', { className: 'soul-wb-nav-date' }, shortMonthDay(tp.updatedAt))))
                  })
                  if (globalSlice.expandable) {
                    nodes.push(h('button', {
                      key: 'global-topics-more',
                      type: 'button',
                      className: 'soul-wb-topic-more',
                      'aria-expanded': globalSlice.expanded ? 'true' : 'false',
                      onClick: function () { toggleMoreTopics('__global__') },
                    }, globalSlice.expanded ? t('mind_topic_show_less') : t('mind_topic_show_more', { 0: globalSlice.hidden }),
                    globalSlice.hiddenDirty ? h('span', { className: 'soul-wb-dot-dirty', title: t('muse_unsaved') }) : null))
                  }
                  return nodes
                })() : null)
            : null,
          h('div', { className: 'soul-wb-nav-group' },
            h('div', { className: 'soul-wb-nav-title' },
              h('span', null, t('mind_group_workspaces')),
              h('span', { className: 'soul-wb-nav-count' }, String(wsList.length))),
            wsList.length === 0
              ? h('div', { className: 'soul-wb-nav-empty' }, t('mind_ws_empty'))
              : shownWs.map(function (w) {
                  var itemKey = 'ws:' + w.scopeKey
                  var active = p.activeKey === itemKey
                  var dirty = p.dirtyKeys[itemKey] === true
                  var wsTopics = Array.isArray(w.topics) ? w.topics : []
                  var shownWsTopics = wsTopics.filter(function (tp) { return !q || matches(tp.topic) || matches(w.workspaceName) })
                  var wsChars = w.exists && typeof w.content === 'string' ? Array.from(w.content.trim()).length : 0
                  var wsWarn = p.wsBudget > 0 && wsChars >= Math.round(p.wsBudget * 0.85)
                  var groupOpen = isGroupOpen(w)
                  var showCaret = wsTopics.length > 0 && q === ''
                  var collapsed = showCaret && !groupOpen
                  var aggDirty = collapsed && hasDirtyTopic(w)
                  return h('div', { key: itemKey, className: 'soul-wb-ws-block' },
                    h('div', { className: 'soul-wb-ws-row-wrap' + (showCaret ? ' has-topics' : '') },
                      h('button', {
                        type: 'button',
                        className: 'soul-wb-nav-item' + (active ? ' active' : ''),
                        'aria-current': active ? 'page' : undefined,
                        onClick: function () { p.onSelect(itemKey) },
                      },
                        h('div', { className: 'soul-wb-nav-row' },
                          w.active ? h('span', { className: 'soul-wb-dot-live', title: t('mind_ws_current'), 'aria-label': t('mind_ws_current') }) : null,
                          h('span', { className: 'soul-wb-nav-name' }, w.workspaceName || w.scopeKey),
                          collapsed ? h('span', { className: 'soul-wb-nav-count', title: t('mind_topics_badge', { 0: wsTopics.length }) }, String(wsTopics.length)) : null,
                          wsWarn ? h('span', { className: 'soul-wb-nav-warn' }, Math.round((wsChars / p.wsBudget) * 100) + '%') : null,
                          dirty || aggDirty ? h('span', { className: 'soul-wb-dot-dirty', title: t('muse_unsaved') }) : null),
                        h('div', { className: 'soul-wb-nav-meta' },
                          h('span', null, w.active ? t('mind_ws_current') + ' · MEMORY.md' : 'MEMORY.md'),
                          h('span', null, w.exists ? shortMonthDay(w.updatedAt) : t('mind_ws_uncreated')))),
                      showCaret ? h('button', {
                        type: 'button',
                        className: 'soul-wb-ws-caret',
                        'aria-expanded': groupOpen ? 'true' : 'false',
                        'aria-label': groupOpen ? t('mind_topic_collapse') : t('mind_topic_expand'),
                        title: groupOpen ? t('mind_topic_collapse') : t('mind_topic_expand'),
                        onClick: function (e) {
                          if (e && e.stopPropagation) e.stopPropagation()
                          toggleGroup(w)
                        },
                      }, iconCaret()) : null,
                      h('button', {
                        type: 'button',
                        className: 'soul-wb-ws-add-topic',
                        title: t('mind_topic_new'),
                        'aria-label': t('mind_topic_new'),
                        onClick: function (e) {
                          if (e && e.stopPropagation) e.stopPropagation()
                          p.onNewTopic('workspace', w.scopeKey, w.workspaceName || w.scopeKey)
                        },
                      }, iconPlus())),
                    groupOpen ? (function () {
                      var wsSlice = sliceTopicsWithActive(shownWsTopics, function (tp) { return topicKeyOf(w, tp) }, w.scopeKey)
                      var nodes = wsSlice.items.map(function (tp) {
                        var tKey = 'topic:ws:' + w.scopeKey + ':' + tp.topic
                        var tActive = p.activeKey === tKey
                        var tDirty = p.dirtyKeys[tKey] === true
                        return h('button', {
                          key: tKey,
                          type: 'button',
                          className: 'soul-wb-nav-item topic' + (tActive ? ' active' : ''),
                          'aria-current': tActive ? 'page' : undefined,
                          title: tp.path,
                          onClick: function () { p.onSelect(tKey) },
                        },
                          h('div', { className: 'soul-wb-nav-row' },
                            h('span', { className: 'soul-wb-nav-name' }, tp.topic),
                            tDirty ? h('span', { className: 'soul-wb-dot-dirty', title: t('muse_unsaved') }) : null,
                            h('span', { className: 'soul-wb-nav-date' }, shortMonthDay(tp.updatedAt))))
                      })
                      if (wsSlice.expandable) {
                        nodes.push(h('button', {
                          key: 'ws-topics-more:' + w.scopeKey,
                          type: 'button',
                          className: 'soul-wb-topic-more',
                          'aria-expanded': wsSlice.expanded ? 'true' : 'false',
                          onClick: function () { toggleMoreTopics(w.scopeKey) },
                        }, wsSlice.expanded ? t('mind_topic_show_less') : t('mind_topic_show_more', { 0: wsSlice.hidden }),
                        wsSlice.hiddenDirty ? h('span', { className: 'soul-wb-dot-dirty', title: t('muse_unsaved') }) : null))
                      }
                      return nodes
                    })() : null)
                }))))
    })

    /** Isolated Document Editor + Preview + Split + TOC + Consolidate trigger. */
    var DocEditorPane = memo(function DocEditorPane(p) {
      var t = p.t
      var meta = p.meta
      var draft = p.draft
      var isDirty = p.isDirty
      var editorRef = useRef(null)
      var [tocExpanded, setTocExpanded] = useState(false)
      useEffect(function () { setTocExpanded(false) }, [meta.path, meta.file, meta.scopeKey])
      var TOC_COLLAPSE_LIMIT = 6

      var charCount = useMemo(function () { return Array.from(String(draft || '')).length }, [draft])
      var headings = useMemo(function () { return extractHeadings(draft) }, [draft])
      var visibleHeadings = tocExpanded || headings.length <= TOC_COLLAPSE_LIMIT ? headings : headings.slice(0, TOC_COLLAPSE_LIMIT)
      var hiddenHeadingsCount = headings.length - visibleHeadings.length
      var previewNodes = useMemo(function () {
        if (p.mode === 'edit') return null
        return renderMuseMarkdownPreview(draft, { t: t, onOpenTopicLink: p.onOpenTopicLink })
      }, [draft, p.mode, p.onOpenTopicLink])

      var overBudget = meta.budget !== null && charCount > meta.budget
      var nearBudget = meta.budget !== null && charCount >= Math.round(meta.budget * 0.85) && !overBudget
      var budgetPct = meta.budget !== null ? Math.min(100, Math.round((charCount / meta.budget) * 100)) : 0
      var showConsolidate = meta.budget !== null

      function applyFormat(kind) {
        if (meta.readonly) return
        if (p.mode === 'preview') p.onModeChange('edit')
        var el = editorRef.current
        var text = String(draft || '')
        var start = el && typeof el.selectionStart === 'number' ? el.selectionStart : text.length
        var end = el && typeof el.selectionEnd === 'number' ? el.selectionEnd : text.length
        var sel = text.slice(start, end)
        var next = text
        if (kind === 'bold') next = text.slice(0, start) + '**' + (sel || t('mind_fmt_bold_sample')) + '**' + text.slice(end)
        else if (kind === 'italic') next = text.slice(0, start) + '*' + (sel || t('mind_fmt_italic_sample')) + '*' + text.slice(end)
        else if (kind === 'code') next = text.slice(0, start) + '`' + (sel || t('mind_fmt_code_sample')) + '`' + text.slice(end)
        else if (kind === 'h1' || kind === 'h2' || kind === 'h3' || kind === 'ul') {
          var prefix = kind === 'h1' ? '# ' : kind === 'h2' ? '## ' : kind === 'h3' ? '### ' : '- '
          var lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1
          next = text.slice(0, lineStart) + prefix + text.slice(lineStart)
        }
        p.onChangeDraft(next)
      }

      function scrollToAnchor(id) {
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return
        var target = document.getElementById(id)
        if (target && typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }
      }

      var editorEl = h('textarea', {
        ref: editorRef,
        className: 'soul-muse-textarea',
        value: draft,
        readOnly: meta.readonly,
        spellCheck: false,
        'aria-label': meta.title,
        onChange: function (e) { p.onChangeDraft(e.target.value) },
        onKeyDown: function (e) {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            e.preventDefault()
            if (!p.saving && !meta.readonly && isDirty) p.onSave()
          }
        },
      })

      var previewEl = h('article', {
        className: 'soul-muse-preview',
        onDoubleClick: function () { if (!meta.readonly && p.mode === 'preview') p.onModeChange('edit') },
        title: !meta.readonly && p.mode === 'preview' ? t('mind_dblclick_edit') : '',
      }, previewNodes)

      return h('section', { className: 'soul-muse-editor-col', 'aria-label': meta.title },
        h('div', { className: 'soul-muse-editor-bar' },
          h('div', { className: 'soul-muse-editor-title' },
            meta.parentKey
              ? [
                  h('button', {
                    key: 'parent',
                    type: 'button',
                    className: 'soul-crumb-btn',
                    onClick: function () { p.onSelectKey(meta.parentKey) },
                  }, t('mind_back_to_parent')),
                  h('span', { key: 'sep', className: 'soul-crumb-sep', 'aria-hidden': 'true' }, '/'),
                ]
              : null,
            h('span', { className: 'soul-muse-file-pill' }, meta.title),
            meta.budget !== null
              ? h('span', {
                  className: 'soul-wb-budget' + (overBudget ? ' over' : nearBudget ? ' near' : ''),
                  title: overBudget ? t('mind_budget_over') : '',
                },
                  h('span', { className: 'soul-wb-budget-track', 'aria-hidden': 'true' },
                    h('span', { className: 'soul-wb-budget-fill', style: { width: budgetPct + '%' } })),
                  h('span', { className: 'soul-muse-char-count' + (overBudget ? ' warn' : '') }, charCount + ' / ' + meta.budget))
              : h('span', { className: 'soul-muse-char-count' }, charCount + ' ' + t('muse_chars'))),
          h('div', { className: 'soul-muse-editor-actions' },
            showConsolidate
              ? h('button', {
                  type: 'button',
                  className: 'soul-btn small' + (overBudget || nearBudget ? ' accent-quiet' : ' ghost'),
                  onClick: p.onOpenConsolidate,
                }, iconSpark(), overBudget || nearBudget ? t('mind_consolidate_slim_btn') : t('mind_consolidate_btn'))
              : null,
            h(SegmentedControl, {
              compact: true,
              value: p.mode,
              items: [
                { value: 'preview', label: t('mind_mode_read') },
                { value: 'edit', label: t('mind_mode_edit') },
                { value: 'split', label: t('mind_mode_split') },
              ],
              onChange: p.onModeChange,
            }),
            isDirty ? h('span', { className: 'soul-muse-dirty' }, t('muse_unsaved')) : null,
            isDirty
              ? h('button', { type: 'button', className: 'soul-btn small ghost', disabled: p.saving, onClick: p.onDiscard }, t('mind_discard_draft'))
              : null,
            meta.ws && meta.ws.exists
              ? h('button', { type: 'button', className: 'soul-btn small danger-quiet', disabled: p.saving, onClick: p.onDeleteWorkspace }, t('mind_ws_delete'))
              : null,
            meta.topicInfo
              ? h('button', { type: 'button', className: 'soul-btn small danger-quiet', disabled: p.saving, onClick: p.onDeleteTopic }, t('mind_topic_delete'))
              : null,
            h('button', {
              type: 'button',
              className: 'soul-btn small' + (isDirty ? ' primary' : ' ghost'),
              title: 'Ctrl+S',
              disabled: p.saving || meta.readonly || !isDirty,
              onClick: p.onSave,
            }, p.saving ? t('saving') : t('save')))),
        p.mode !== 'preview'
          ? h('div', { className: 'soul-muse-fmt-bar', role: 'toolbar', 'aria-label': 'Markdown' },
              h('button', { type: 'button', className: 'soul-muse-fmt-btn', title: t('mind_fmt_bold'), disabled: meta.readonly, onClick: function () { applyFormat('bold') } }, h('b', null, 'B')),
              h('button', { type: 'button', className: 'soul-muse-fmt-btn', title: t('mind_fmt_italic'), disabled: meta.readonly, onClick: function () { applyFormat('italic') } }, h('i', null, 'I')),
              h('button', { type: 'button', className: 'soul-muse-fmt-btn', title: t('mind_fmt_code'), disabled: meta.readonly, onClick: function () { applyFormat('code') } }, '</>'),
              h('span', { className: 'soul-muse-fmt-sep' }),
              h('button', { type: 'button', className: 'soul-muse-fmt-btn', title: t('mind_fmt_h1'), disabled: meta.readonly, onClick: function () { applyFormat('h1') } }, 'H1'),
              h('button', { type: 'button', className: 'soul-muse-fmt-btn', title: t('mind_fmt_h2'), disabled: meta.readonly, onClick: function () { applyFormat('h2') } }, 'H2'),
              h('button', { type: 'button', className: 'soul-muse-fmt-btn', title: t('mind_fmt_h3'), disabled: meta.readonly, onClick: function () { applyFormat('h3') } }, 'H3'),
              h('span', { className: 'soul-muse-fmt-sep' }),
              h('button', { type: 'button', className: 'soul-muse-fmt-btn', title: t('mind_fmt_ul'), disabled: meta.readonly, onClick: function () { applyFormat('ul') } }, '• ' + t('mind_fmt_ul')))
          : null,
        p.error ? h('div', { className: 'soul-errbox', role: 'alert', style: { margin: '12px 24px 0' } }, p.error) : null,
        h('div', { className: 'soul-muse-canvas' },
          p.welcomeBanner || null,
          h('div', { className: 'soul-muse-sheet' + (p.mode === 'split' ? ' split-wide' : '') },
            h('header', { className: 'soul-muse-sheet-head' },
              h('div', { className: 'soul-muse-sheet-top' },
                h('h1', { className: 'soul-muse-sheet-title' }, meta.title),
                meta.updatedAt ? h('span', { className: 'soul-wb-updated' }, formatFullDate(meta.updatedAt)) : null),
              h('div', { className: 'soul-muse-sheet-meta' },
                h('code', { className: 'soul-wb-path', title: meta.path }, compactDisplayPath(meta.path))),
              h('details', { className: 'soul-about-details' },
                h('summary', null, t('mind_about_summary')),
                h('blockquote', { className: 'soul-muse-about' },
                  h('strong', null, meta.aboutLead),
                  meta.aboutBody))),
            p.mode !== 'edit' && headings.length >= 2
              ? h('nav', { className: 'soul-toc-bar', 'aria-label': t('mind_outline_label') },
                  h('span', { className: 'soul-toc-ico', 'aria-hidden': 'true' },
                    svg(['M3 4.5h10', 'M3 8h7.5', 'M3 11.5h9'], { vb: '0 0 16 16', w: 13, h: 13, sw: 1.6 })),
                  visibleHeadings.map(function (hd) {
                    return h('button', { key: hd.id, type: 'button', className: 'soul-toc-btn', onClick: function () { scrollToAnchor(hd.id) } }, hd.title)
                  }),
                  headings.length > TOC_COLLAPSE_LIMIT
                    ? h('button', {
                        key: 'toc-more-toggle',
                        type: 'button',
                        className: 'soul-toc-btn more',
                        'aria-expanded': tocExpanded ? 'true' : 'false',
                        onClick: function () { setTocExpanded(!tocExpanded) },
                      }, tocExpanded ? t('mind_insp_topics_less') : t('mind_insp_topics_more', { 0: hiddenHeadingsCount }))
                    : null)
              : null,
            p.topicLoading
              ? h(SkeletonLines, { widths: ['45%', '92%', '86%', '74%', '60%'], label: t('loading') })
              : p.mode === 'preview'
                ? previewEl
                : p.mode === 'edit'
                  ? editorEl
                  : h('div', { className: 'soul-split-grid' },
                      h('div', { className: 'soul-split-pane' }, editorEl),
                      h('div', { className: 'soul-split-pane preview' }, previewEl)))))
    })

    function SettingsView(props) {
      var active = props.active === true
      var hidden = props.hidden === true
      var t = props.t
      var data = props.data
      var setData = props.setData
      var enabled = props.enabled
      var settingsError = props.settingsError
      var settingsBroken = props.settingsBroken
      var toggleEnabled = props.toggleEnabled
      var settingsTruth = props.settingsTruth
      var post = props.post
      var showToast = props.showToast
      var showError = props.showError
      var clearToast = props.clearToast
      var setConfirmState = props.setConfirmState
      var openConsolidateModal = props.openConsolidateModal
      var navigate = props.navigate
      var onUndoImportSnapshot = props.onUndoImportSnapshot
      var load = props.load
      var bumpRaws = props.bumpRaws
      var bumpDocs = props.bumpDocs
      var trashDays = props.trashDays
      var trashDraft = props.trashDraft
      var setTrashDraft = props.setTrashDraft
      var trashBusy = props.trashBusy
      var saveTrashDays = props.saveTrashDays
      var openTrashModal = props.openTrashModal

      var [proactiveRecall, setProactiveRecall] = useState(true)
      var [proactiveRerankEnabled, setProactiveRerankEnabled] = useState(true)
      var [autoRecord, setAutoRecord] = useState(true)
      var [autoConsolidate, setAutoConsolidate] = useState(true)
      var [showAdvanced, setShowAdvanced] = useState(false)
      var [rawSlim, setRawSlim] = useState(true)
      var [recallPreset, setRecallPreset] = useState('balanced')
      var [recallMutedCount, setRecallMutedCount] = useState(0)
      var [aiSlimDays, setAiSlimDays] = useState(30)
      var [aiSlimDraft, setAiSlimDraft] = useState('30')
      var [aiSlimBusy, setAiSlimBusy] = useState(false)
      var [maintBusy, setMaintBusy] = useState(false)
      var [presetBusy, setPresetBusy] = useState(false)
      var [sessionBusy, setSessionBusy] = useState(false)
      var [cleanupBusy, setCleanupBusy] = useState(false)
      var [cleanupNotice, setCleanupNotice] = useState(null)
      var importInputRef = useRef(null)
      var [importBusy, setImportBusy] = useState(false)
      var archiveInputRef = useRef(null)
      var [archiveBusy, setArchiveBusy] = useState(false)
      var [archiveNotice, setArchiveNotice] = useState(null)
      var [recentSnapshotCount, setRecentSnapshotCount] = useState(0)
      var [dreamModel, setDreamModel] = useState('')
      var [dreamEffort, setDreamEffort] = useState('')
      var [autoDream, setAutoDream] = useState(false)
      var [dreamModels, setDreamModels] = useState([])
      var [dreamModelsAvailable, setDreamModelsAvailable] = useState(true)
      var [dreamModelsBusy, setDreamModelsBusy] = useState(false)
      var [dreamModelMenuOpen, setDreamModelMenuOpen] = useState(false)
      var [dreamEfforts, setDreamEfforts] = useState(null)
      var dreamEffortsSeq = useRef(0)
      var [dreamEffortMenuOpen, setDreamEffortMenuOpen] = useState(false)
      var [dreamBusy, setDreamBusy] = useState(false)
      var [dreamTestBusy, setDreamTestBusy] = useState(false)
      var [dreamTestResult, setDreamTestResult] = useState(null)
      var [dreamSnapshots, setDreamSnapshots] = useState([])
      var [dreamUndoBusyId, setDreamUndoBusyId] = useState('')
      var [dreamRunNotice, setDreamRunNotice] = useState('')

      // Settings state follows the server payload; load() only refreshes data.
      useEffect(function () {
        var settings = (data && data.settings) || {}
        setProactiveRecall(settings.proactiveRecall !== false)
        setProactiveRerankEnabled(settings.proactiveRerankEnabled !== false)
        setAutoRecord(settings.autoRecord !== false)
        setAutoConsolidate(settings.autoConsolidate !== false)
        setRawSlim(settings.rawSlim !== false)
        setRecallPreset(settings.recallPreset === 'restrained' || settings.recallPreset === 'active' ? settings.recallPreset : 'balanced')
        setRecallMutedCount(Array.isArray(settings.recallMutedRefs) ? settings.recallMutedRefs.length : 0)
        var slimDays = Number.isInteger(settings.aiSlimDays) && settings.aiSlimDays >= 1 ? settings.aiSlimDays : 30
        setAiSlimDays(slimDays)
        setAiSlimDraft(String(slimDays))
        setDreamModel(typeof settings.dreamModel === 'string' ? settings.dreamModel : '')
        setDreamEffort(typeof settings.dreamEffort === 'string' ? settings.dreamEffort : '')
        setAutoDream(settings.autoDream === true)
      }, [data && data.settings])

      async function loadDreamModels(forceRefresh) {
        setDreamModelsBusy(true)
        try {
          var payload = await post(opBody('dream-models', { forceRefresh: forceRefresh === true }))
          if (payload && payload.ok === true) {
            setDreamModels(Array.isArray(payload.models) ? payload.models : [])
            setDreamModelsAvailable(payload.available !== false)
          } else {
            setDreamModelsAvailable(false)
          }
        } catch {
          setDreamModelsAvailable(false)
        } finally {
          setDreamModelsBusy(false)
        }
      }

      async function loadDreamEfforts(modelVal) {
        var reqSeq = dreamEffortsSeq.current + 1
        dreamEffortsSeq.current = reqSeq
        if (!modelVal) { setDreamEfforts(null); return }
        try {
          var payload = await post(opBody('dream-model-efforts', { model: modelVal }))
          if (dreamEffortsSeq.current !== reqSeq) return
          if (payload && payload.ok === true) {
            setDreamEfforts({
              supported: payload.supported === true,
              efforts: Array.isArray(payload.efforts) ? payload.efforts : [],
              defaultEffort: payload.defaultEffort || '',
            })
          } else {
            setDreamEfforts({ supported: false, efforts: [], defaultEffort: '' })
          }
        } catch {
          if (dreamEffortsSeq.current !== reqSeq) return
          setDreamEfforts({ supported: false, efforts: [], defaultEffort: '' })
        }
      }

      async function loadDreamSnapshots() {
        try {
          var payload = await post(opBody('consolidate-snapshots', { kind: 'dream' }))
          if (payload && payload.ok === true && Array.isArray(payload.snapshots)) {
            setDreamSnapshots(payload.snapshots.filter(function (s) {
              return snapshotKindOf(s) === 'dream'
            }))
          }
        } catch {}
      }

      useEffect(function () {
        if (!dreamModelMenuOpen && !dreamEffortMenuOpen) return
        function onKey(e) {
          if (e && e.key === 'Escape') {
            setDreamModelMenuOpen(false)
            setDreamEffortMenuOpen(false)
          }
        }
        function onDocClick(e) {
          var target = e && e.target
          if (target && typeof target.closest === 'function' && target.closest('.soul-dream-dd')) return
          setDreamModelMenuOpen(false)
          setDreamEffortMenuOpen(false)
        }
        if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
          document.addEventListener('keydown', onKey)
          document.addEventListener('click', onDocClick)
        }
        return function () {
          if (typeof document !== 'undefined' && document && typeof document.removeEventListener === 'function') {
            document.removeEventListener('keydown', onKey)
            document.removeEventListener('click', onDocClick)
          }
        }
      }, [dreamModelMenuOpen, dreamEffortMenuOpen])

      useEffect(function () {
        if (!active || !showAdvanced || (typeof settingsBroken === 'function' && settingsBroken())) return
        void loadDreamModels(false)
        void loadDreamSnapshots()
      }, [active, showAdvanced, props.dreamSnapshotEpoch])

      useEffect(function () {
        if (!active || !showAdvanced || !dreamModel || (typeof settingsBroken === 'function' && settingsBroken())) {
          if (!dreamModel) setDreamEfforts(null)
          return
        }
        void loadDreamEfforts(dreamModel)
      }, [active, showAdvanced, dreamModel])

      async function saveDreamSettings(patch) {
        try {
          var payload = await post(opBody('set-dream-settings', patch))
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          var next = payload.settings || {}
          setDreamModel(typeof next.dreamModel === 'string' ? next.dreamModel : '')
          setDreamEffort(typeof next.dreamEffort === 'string' ? next.dreamEffort : '')
          setAutoDream(next.autoDream === true)
          setData(function (prev) { return prev ? Object.assign({}, prev, { settings: next }) : prev })
          showToast(t('mind_dream_saved'))
        } catch (error) {
          showError(t('action_failed', { 0: String((error && error.message) || error) }))
        }
      }

      async function runDreamSelftestUi() {
        if (!dreamModel || dreamTestBusy) return
        setDreamTestBusy(true); clearToast()
        try {
          var payload = await post(opBody('dream-selftest', { model: dreamModel, effort: dreamEffort }))
          if (!payload || payload.ok !== true) {
            var errMsg = errorTextOf(payload, t)
            setDreamTestResult({ ok: false, status: 'fail', passed: 0, total: 6, safetyPassed: false, error: errMsg, results: [] })
            showError(errMsg)
            return
          }
          setDreamTestResult(payload)
        } catch (error) {
          var msg = t('action_failed', { 0: String((error && error.message) || error) })
          setDreamTestResult({ ok: false, status: 'fail', passed: 0, total: 6, safetyPassed: false, error: msg, results: [] })
          showError(msg)
        } finally {
          setDreamTestBusy(false)
        }
      }

      async function runDreamNow() {
        if (!dreamModel || dreamBusy) return
        setDreamBusy(true); setDreamRunNotice(''); clearToast()
        try {
          var payload = await post(opBody('dream-run', { model: dreamModel, effort: dreamEffort, scope: 'global' }))
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          var summary = typeof payload.summary === 'string' ? payload.summary : ''
          var usageText = formatDreamUsage(payload.usage, t)
          var notice = usageText ? (summary ? summary + ' · ' + usageText : usageText) : summary
          setDreamRunNotice(notice)
          if (Array.isArray(payload.dreamSnapshots)) setDreamSnapshots(payload.dreamSnapshots)
          if (payload.muse) {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
            bumpDocs()
          }
          showToast(t('mind_dream_run_done', { 0: notice || 'OK' }))
        } catch (error) {
          showError(t('action_failed', { 0: String((error && error.message) || error) }))
        } finally {
          setDreamBusy(false)
        }
      }

      async function undoDreamSnap(snapshotId) {
        if (!snapshotId || dreamUndoBusyId) return
        setDreamUndoBusyId(snapshotId); clearToast()
        try {
          var payload = await post(opBody('dream-undo', { snapshotId: snapshotId }))
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          if (Array.isArray(payload.dreamSnapshots)) setDreamSnapshots(payload.dreamSnapshots)
          if (payload.muse) {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
            bumpDocs()
          }
          showToast(t('mind_dream_undo_done'))
        } catch (error) {
          showError(t('action_failed', { 0: String((error && error.message) || error) }))
        } finally {
          setDreamUndoBusyId('')
        }
      }

      useEffect(function () {
        if (!active || (typeof settingsBroken === 'function' && settingsBroken())) {
          setRecentSnapshotCount(0)
          return
        }
        var cancelled = false
        Promise.resolve()
          .then(function () { return post(opBody('consolidate-snapshots', {})) })
          .then(function (payload) {
            if (cancelled) return
            setRecentSnapshotCount(payload && payload.ok === true && Array.isArray(payload.snapshots) ? payload.snapshots.length : 0)
          })
          .catch(function () { if (!cancelled) setRecentSnapshotCount(0) })
        return function () { cancelled = true }
      }, [active])

      // Legacy op kept reachable for older profiles / static contract checks; the UI no longer exposes it.
      async function legacySaveRawKeep(keepDays) {
        return post({ op: 'set-raw-keep-days', rawKeepDays: keepDays })
      }

      async function toggleBoolSetting(body, prev, setter, truthKey) {
        var next = !prev
        setter(next)
        var rollback = function () { setter(truthKey ? settingsTruth.current[truthKey] : prev) }
        await runPostAction({
          post: post, body: body, clearToast: clearToast, t: t,
          onFail: function (payload) { rollback(); showError(errorTextOf(payload, t)) },
          onCatch: function (msg) { rollback(); showError(msg) },
          onOk: function () { if (truthKey) settingsTruth.current[truthKey] = next; showToast(t('settings_saved')) },
        })
      }
      function toggleAutoRecord() { return toggleBoolSetting({ op: 'set-auto-record', autoRecord: !autoRecord }, autoRecord, setAutoRecord, 'autoRecord') }
      function toggleProactiveRecall() { return toggleBoolSetting({ op: 'set-proactive-recall', proactiveRecall: !proactiveRecall }, proactiveRecall, setProactiveRecall, 'proactiveRecall') }
      function toggleProactiveRerank() { return toggleBoolSetting({ op: 'set-proactive-rerank', proactiveRerankEnabled: !proactiveRerankEnabled }, proactiveRerankEnabled, setProactiveRerankEnabled, 'proactiveRerankEnabled') }
      function toggleAutoConsolidate() { return toggleBoolSetting({ op: 'set-auto-consolidate', autoConsolidate: !autoConsolidate }, autoConsolidate, setAutoConsolidate, 'autoConsolidate') }
      function toggleRawSlim() { return toggleBoolSetting({ op: 'set-raw-slim', rawSlim: !rawSlim }, rawSlim, setRawSlim, 'rawSlim') }
      function saveRecallPreset(value) {
        if (value !== 'restrained' && value !== 'balanced' && value !== 'active') return
        var prev = recallPreset
        setRecallPreset(value)
        return runPostAction({
          post: post, body: opBody('set-recall-preset', { recallPreset: value }), setBusy: setPresetBusy, clearToast: clearToast, showError: showError, t: t,
          onFail: function (payload) { setRecallPreset(prev); showError(errorTextOf(payload, t)) },
          onCatch: function (msg) { setRecallPreset(prev); showError(msg) },
          onOk: function (payload) {
            var saved = payload && payload.settings ? payload.settings.recallPreset : value
            if (saved === 'restrained' || saved === 'balanced' || saved === 'active') setRecallPreset(saved)
            if (payload && payload.settings && Array.isArray(payload.settings.recallMutedRefs)) setRecallMutedCount(payload.settings.recallMutedRefs.length)
            showToast(t('mind_set_recall_preset_saved'))
            if (typeof load === 'function') void load(true)
          },
        })
      }
      function clearRecallMutes() {
        return runPostAction({
          post: post, body: opBody('clear-recall-mutes', {}), clearToast: clearToast, showError: showError, t: t,
          onOk: function (payload) {
            setRecallMutedCount(payload && payload.settings && Array.isArray(payload.settings.recallMutedRefs) ? payload.settings.recallMutedRefs.length : 0)
            showToast(t('mind_set_recall_mutes_cleared'))
            if (typeof load === 'function') void load(true)
          },
        })
      }
      function restoreSessionMode() {
        var sessionId = data && typeof data.sessionId === 'string' ? data.sessionId : ''
        if (sessionId === '') return Promise.resolve()
        return runPostAction({
          post: post, body: opBody('set-session-mode', { sessionId: sessionId, mode: 'normal' }), setBusy: setSessionBusy, clearToast: clearToast, showError: showError, t: t,
          onOk: function () {
            showToast(t('mind_set_status_restored'))
            if (typeof load === 'function') return load(true)
          },
        })
      }
      function saveAiSlimDays() {
        var n = parseInt(aiSlimDraft, 10)
        if (!isFinite(n) || n < 1 || n > 3650) { showError(t('raw_keep_invalid')); return }
        return runPostAction({
          post: post, body: opBody('set-ai-slim-days', { aiSlimDays: n }), setBusy: setAiSlimBusy, clearToast: clearToast, showError: showError, t: t,
          onOk: function (payload) {
            var saved = payload.settings && Number.isInteger(payload.settings.aiSlimDays) ? payload.settings.aiSlimDays : n
            setAiSlimDays(saved); setAiSlimDraft(String(saved))
            showToast(t('mind_set_ai_slim_saved', { 0: saved }))
            if (typeof load === 'function') void load(true)
          },
        })
      }
      function runMaintenance() {
        return runPostAction({
          busy: maintBusy, setBusy: setMaintBusy, post: post, body: opBody('maintenance-run', {}), clearToast: clearToast, showError: showError, t: t,
          onOk: async function (payload) {
            if (typeof setData === 'function') {
              setData(function (prev) {
                if (!prev) return prev
                var next = Object.assign({}, prev)
                if (payload.muse) next.muse = payload.muse
                if (payload.reminders !== undefined) next.reminders = payload.reminders
                if (payload.diagnostics !== undefined) next.diagnostics = payload.diagnostics
                if (payload.health !== undefined) next.health = payload.health
                return next
              })
            }
            showToast(t('mind_set_maintenance_done'))
            if (typeof load === 'function') await load(true)
          },
        })
      }
      function doCleanupLegacy() {
        return runPostAction({
          busy: cleanupBusy, setBusy: setCleanupBusy, post: post, body: opBody('cleanup-legacy-tables', { dryRun: false }), clearToast: clearToast, showError: showError, t: t,
          onOk: function (payload) {
            var reclaimed = Number(payload.reclaimedBytes)
            if (!isFinite(reclaimed)) {
              var before = Number(payload.bytesBefore), after = Number(payload.bytesAfter)
              reclaimed = isFinite(before) && isFinite(after) ? Math.max(0, before - after) : 0
            }
            setCleanupNotice({ reclaimed: reclaimed, backupPath: typeof payload.backupPath === 'string' ? payload.backupPath : '' })
            showToast(reclaimed > 0 ? t('mind_set_cleanup_legacy_done', { 0: formatBytes(reclaimed) }) : t('mind_set_cleanup_legacy_nothing'))
            if (typeof load === 'function') void load(true)
          },
        })
      }
      function askCleanupLegacy() {
        clearToast()
        setConfirmState({
          title: t('mind_set_cleanup_legacy_confirm_title'),
          text: t('mind_set_cleanup_legacy_confirm'),
          label: t('mind_set_cleanup_legacy_confirm_action'),
          danger: false,
          onConfirm: function () { void doCleanupLegacy() },
        })
      }
      async function copyDataDir(dataDir) {
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(dataDir)
            showToast(t('mind_set_path_copied'))
            return
          }
        } catch {}
        showToast(t('mind_set_copy_fallback', { 0: dataDir }))
      }
      async function openDataDir(dataDir) {
        clearToast()
        try {
          var payload = await post(opBody('open-data-dir', {}))
          if (payload && payload.ok === true) { showToast(t('mind_set_dir_opened')); return }
        } catch {}
        showToast(t('mind_set_dir_opened_hint', { 0: dataDir }))
      }
      async function runExport(opts) {
        clearToast()
        try {
          var saved = await saveWithPickerOrDownload(opts)
          if (saved) showToast(opts.doneToast)
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
      }
      function exportJson() {
        return runExport({
          suggestedName: 'dsh-memora-' + fileStamp(false) + '.json', description: t('export_json'), mime: 'application/json', ext: '.json', doneToast: t('export_done'),
          getBlob: async function () {
            var payload = await post({ op: 'export-json' })
            if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return null }
            return new Blob([JSON.stringify(payload.export, null, 2)], { type: 'application/json' })
          },
        })
      }
      function exportMarkdown() {
        return runExport({
          suggestedName: 'dsh-memora-export.md', description: t('export_md'), mime: 'text/markdown', ext: '.md', doneToast: t('export_markdown_done'),
          getBlob: async function () {
            var payload = await post({ op: 'export-markdown' })
            if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return null }
            return new Blob([String(payload.markdown || '')], { type: 'text/markdown;charset=utf-8' })
          },
        })
      }
      function exportBackup() {
        return runExport({
          suggestedName: 'mind-' + fileStamp(true) + '.db', description: t('mind_export_backup'), mime: 'application/octet-stream', ext: '.db', doneToast: t('backup_done'),
          getBlob: async function () {
            var response = await fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'export-backup' }) })
            var type = response.headers && typeof response.headers.get === 'function' ? String(response.headers.get('content-type') || '') : ''
            if (!response.ok || type.indexOf('application/json') >= 0) {
              var payload = null
              try { payload = await response.json() } catch { payload = null }
              var message = payload && (payload.error || payload.message)
              showError(typeof message === 'string' && message !== '' ? message : t('error_body'))
              return null
            }
            return response.blob()
          },
        })
      }
      function exportArchive() {
        return runExport({
          suggestedName: 'dsh-memora-' + fileStamp(true) + '.memora.gz', description: t('mind_archive_export'), mime: 'application/gzip', ext: '.memora.gz', doneToast: t('mind_archive_export_done'),
          getBlob: async function () {
            var response = await fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'export-archive' }) })
            var type = response.headers && typeof response.headers.get === 'function' ? String(response.headers.get('content-type') || '') : ''
            if (!response.ok || type.indexOf('application/json') >= 0) {
              var payload = null
              try { payload = await response.json() } catch { payload = null }
              var message = payload && (payload.error || payload.message)
              showError(typeof message === 'string' && message !== '' ? message : t('error_body'))
              return null
            }
            return response.blob()
          },
        })
      }
      function bytesToBase64(bytes) {
        var binary = ''
        var chunk = 0x8000
        for (var i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
        return btoa(binary)
      }
      function openArchivePicker() {
        if (archiveBusy) return
        var input = archiveInputRef.current
        if (input && typeof input.click === 'function') input.click()
      }
      async function readArchiveFile(event) {
        var input = event && event.target
        var file = input && input.files && input.files[0]
        if (!file) return
        var bytes = null
        try {
          if (typeof file.arrayBuffer === 'function') bytes = new Uint8Array(await file.arrayBuffer())
          else if (typeof file.text === 'function') bytes = new TextEncoder().encode(await file.text())
        } catch { bytes = null } finally { if (input) input.value = '' }
        if (!bytes || bytes.length === 0) { showError(t('mind_archive_invalid')); return }
        var base64 = ''
        try { base64 = bytesToBase64(bytes) } catch { showError(t('mind_archive_invalid')); return }
        setConfirmState({
          title: t('mind_archive_import_title'),
          text: t('mind_archive_import_confirm'),
          label: t('mind_archive_import_btn'),
          danger: true,
          onConfirm: function () { void runImportArchive(base64) },
        })
      }
      async function runImportArchive(base64) {
        setArchiveBusy(true)
        setArchiveNotice(null)
        clearToast()
        try {
          var payload = await post({ op: 'import-archive', archiveBase64: base64 })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          var restored = Number(payload.restoredDocs) || 0
          setArchiveNotice({ restoredDocs: restored, backupDir: typeof payload.backupDir === 'string' ? payload.backupDir : '' })
          bumpDocs()
          bumpRaws()
          if (payload.muse) {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
          }
          await load(true)
          showToast(t('mind_archive_import_done', { 0: restored }))
        } catch (error) { showError(t('action_failed', { 0: String((error && error.message) || error) })) }
        finally { setArchiveBusy(false) }
      }
      function openImportPicker() {
        if (importBusy) return
        var input = importInputRef.current
        if (input && typeof input.click === 'function') input.click()
      }
      async function readImportFile(event) {
        var input = event && event.target
        var file = input && input.files && input.files[0]
        if (!file) return
        var text = ''
        try { text = typeof file.text === 'function' ? await file.text() : String(file) }
        catch { showError(t('mind_import_invalid')); return }
        finally { if (input) input.value = '' }
        var parsed = null
        try { parsed = JSON.parse(text) } catch { parsed = null }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) { showError(t('mind_import_invalid')); return }
        await runImport(parsed)
      }
      async function runImport(parsed) {
        setImportBusy(true); clearToast()
        try {
          var payload = await post({ op: 'import-json', data: parsed })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          var imported = payload.imported || {}
          var count = (imported.identity ? 1 : 0) + (imported.soul ? 1 : 0) + (imported.globalMemory ? 1 : 0) + (Number(imported.workspaces) || 0) + (Number(imported.topics) || 0)
          bumpDocs()
          if (payload.muse) {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
          }
          await load(true)
          if (payload.snapshotId && typeof onUndoImportSnapshot === 'function') {
            showToast(t('mind_import_done', { 0: count }), {
              undo: {
                label: t('mind_import_undo_btn'),
                onClick: function () { return onUndoImportSnapshot(payload.snapshotId) },
              },
            })
          } else {
            showToast(t('mind_import_done', { 0: count }))
          }
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
        finally { setImportBusy(false) }
      }

      function renderPage() {
        var m = (data && data.muse) || {}
        var dataDir = m.dataDir || '~/.dsh/mind'
        var broken = settingsBroken()
        var wsNow = m.workspaceMemory || null
        var currentScopeKey = wsNow && typeof wsNow.scopeKey === 'string' ? wsNow.scopeKey : ''
        var aiDaysValid = /^\d+$/.test(String(aiSlimDraft || '').trim()) && Number(aiSlimDraft) >= 1 && Number(aiSlimDraft) <= 3650

        var health = data && data.health && typeof data.health === 'object' ? data.health : null
        var storage = health && health.storage && typeof health.storage === 'object' ? health.storage : null
        var topicDiagKinds = {
          broken_topic_link: true,
          orphan_topic: true,
          similar_topic: true,
          topic_bloat: true,
        }
        var rawDiagnostics = data && Array.isArray(data.diagnostics) ? data.diagnostics : []
        var topicDiagnostics = rawDiagnostics.filter(function (item) {
          return item && typeof item.kind === 'string' && Object.prototype.hasOwnProperty.call(topicDiagKinds, item.kind)
        })
        var visibleTopicDiagnostics = topicDiagnostics.slice(0, 8)
        var extraTopicDiagnostics = topicDiagnostics.length > 8 ? topicDiagnostics.length - 8 : 0
        var totalBytes = null
        if (storage) {
          if (storage.totalBytes !== undefined && storage.totalBytes !== null && isFinite(Number(storage.totalBytes))) totalBytes = Number(storage.totalBytes)
          else totalBytes = (Number(storage.dbBytes) || 0) + (Number(storage.walBytes) || 0) + (Number(storage.vecBytes) || 0)
        }
        var eng = (data && data.engine) || (health && health.engine) || {}
        var recordsLine = t('mind_set_health_records_val', {
          0: Number(eng.raws || 0),
          1: Number(eng.digests || 0),
          2: Number(eng.activeFacts || 0),
        })
        var vec = data && data.vector && typeof data.vector === 'object' ? data.vector : null
        var vecState = vec && typeof vec.state === 'string' ? vec.state : ''
        var vecLabel = ''
        var vecTone = ''
        if (vec === null || vecState === '') { vecLabel = t('mind_set_health_search_unknown'); vecTone = 'warn' }
        else if (vecState === 'unavailable' || vecState === 'error' || vecState === 'closed' || vecState === 'disabled') { vecLabel = t('mind_set_health_search_off'); vecTone = 'warn' }
        else if (vec && vec.rebuilding === true) { vecLabel = t('mind_set_embed_rebuilding', { 0: Number(vec.doneCount) || 0, 1: Number(vec.totalCount) || 0 }); vecTone = 'warn' }
        else if ((vec && vec.ready === true) || vecState === 'ready' || vecState === 'idle') { vecLabel = t('mind_set_health_search_ready'); vecTone = 'ok' }
        else if (vecState === 'loading' || vecState === 'initializing' || vecState === 'warming') { vecLabel = t('mind_set_health_search_loading'); vecTone = 'warn' }
        else { vecLabel = t('mind_set_health_search_off'); vecTone = 'warn' }
        var lastMaint = health && health.lastMaintenanceAt ? formatFullDate(health.lastMaintenanceAt) : t('mind_set_health_never')
        var consolidation = health && health.consolidation && typeof health.consolidation === 'object' ? health.consolidation : {}
        var lastConsolidation = consolidation.lastAt ? formatFullDate(consolidation.lastAt) : t('mind_set_health_never')
        var conflictCount = Math.max(0, Number(consolidation.conflictCount) || 0)
        var safeChanges = Math.max(0, Number(consolidation.safeChanges) || 0)
        var childDisabled = broken || !enabled
        var disabledSuffix = enabled ? '' : ' ' + t('mind_set_disabled_by_master')
        var frozenSuffix = broken ? ' ' + t('mind_set_config_frozen') : ''
        var recallIndexLabel = vec && vec.rebuilding === true
          ? t('mind_set_embed_rebuilding', { 0: Number(vec.doneCount) || 0, 1: Number(vec.totalCount) || 0 })
          : vecLabel === t('mind_set_health_search_ready')
            ? t('mind_set_recall_index_ready')
            : (vecState === 'loading' || vecState === 'initializing' || vecState === 'warming')
              ? t('mind_set_recall_index_loading')
              : (vec === null || vecState === '')
                ? t('mind_set_recall_index_unknown')
                : t('mind_set_recall_index_off')
        var rerank = vec && vec.rerank && typeof vec.rerank === 'object' ? vec.rerank : null
        var rerankState = rerank && typeof rerank.state === 'string' ? rerank.state : ''
        var rerankDisabled = childDisabled || !proactiveRecall
        var rerankStatusLabel = (!proactiveRerankEnabled || rerankState === 'unavailable')
          ? t('mind_set_rerank_status_off')
          : rerankState === 'ready'
            ? t('mind_set_rerank_status_ready')
            : rerankState === 'loading'
              ? t('mind_set_rerank_status_loading')
              : t('mind_set_rerank_status_idle')
        var sessionIdNow = data && typeof data.sessionId === 'string' ? data.sessionId : ''
        var sessionModeNow = data && typeof data.sessionMode === 'string' ? data.sessionMode : 'normal'
        var sessionModeLabel = sessionModeNow === 'read-only' ? t('mind_session_mode_read_only')
          : sessionModeNow === 'no-recall' ? t('mind_session_mode_no_recall')
            : sessionModeNow === 'paused' ? t('mind_session_mode_paused')
              : t('mind_session_mode_normal')
        var sessionOverridden = sessionIdNow !== '' && sessionModeNow !== 'normal'
        var statusParts = []
        if (!enabled) {
          statusParts.push(t('mind_set_status_paused'))
        } else {
          statusParts.push(t('mind_set_status_running'))
          statusParts.push(autoRecord ? t('mind_set_status_auto_record') : t('mind_set_status_read_only'))
          statusParts.push(wsNow ? t('mind_set_status_project', { 0: wsNow.workspaceName || currentScopeKey }) : t('mind_set_status_global_only'))
        }
        var hasMemoryContent = Number(eng.raws) > 0 || Number(eng.activeFacts) > 0 || Number(data && data.stats && data.stats.total) > 0

        return h('div', { className: 'soul-wb-settings' },
          h('div', { className: 'soul-wb-settings-inner' },
            h('header', { className: 'soul-wb-set-header' },
              h('h1', { className: 'soul-wb-set-heading' }, t('muse_tab_settings')),
              h('p', { className: 'soul-wb-set-sub' }, t('mind_set_page_desc'))),
            broken ? h('div', { className: 'soul-errbox', role: 'alert' }, settingsError && settingsError.message ? settingsError.message : t('settings_broken_hint')) : null,
            h('div', { className: 'soul-set-statusbar' + (enabled ? ' on' : ' paused'), role: 'status' },
              h('span', { className: 'soul-set-status-dot', 'aria-hidden': 'true' }),
              h('span', { className: 'soul-set-status-copy' }, statusParts.join(' · ')),
              sessionOverridden
                ? h('span', { className: 'soul-set-status-session' }, t('mind_set_status_session_override', { 0: sessionModeLabel }))
                : (sessionIdNow !== '' ? h('span', { className: 'soul-set-status-session' }, t('mind_set_status_session_normal')) : null),
              sessionOverridden
                ? h('button', { type: 'button', className: 'soul-set-status-restore', disabled: sessionBusy, onClick: function () { void restoreSessionMode() } }, t('mind_set_status_restore_global'))
                : null),

            // 1) Basic controls
            h('section', { className: 'soul-wb-sec' },
              h('h2', { className: 'soul-wb-sec-title' }, t('mind_set_basic_title')),
              settingRow(t('enable_memory'), t('mind_set_enable_desc') + frozenSuffix, switchBtn(enabled, broken, function () { if (!broken) void toggleEnabled() }, t('enable_memory'))),
              h('div', { className: 'soul-wb-set-subrow' + (childDisabled ? ' disabled' : '') },
                settingRow(t('mind_set_auto_record_label'), t('mind_set_auto_record_desc') + disabledSuffix + frozenSuffix,
                  switchBtn(autoRecord, childDisabled, function () { if (!childDisabled) void toggleAutoRecord() }, t('mind_set_auto_record_label')))),
              h('div', { className: 'soul-set-card' },
                settingRow(t('mind_set_proactive_label'), t('mind_set_proactive_desc') + disabledSuffix + frozenSuffix,
                  switchBtn(proactiveRecall, childDisabled, function () { if (!childDisabled) void toggleProactiveRecall() }, t('mind_set_proactive_label'))),
                h('div', { className: 'soul-set-inline-note' }, recallIndexLabel),
                h('div', { className: 'soul-wb-set-subrow' + (rerankDisabled ? ' disabled' : '') },
                  settingRow(t('mind_set_rerank_label'), t('mind_set_rerank_desc') + disabledSuffix + frozenSuffix,
                    switchBtn(proactiveRerankEnabled, rerankDisabled, function () { if (!rerankDisabled) void toggleProactiveRerank() }, t('mind_set_rerank_label'))),
                  h('div', { className: 'soul-set-inline-note' }, rerankStatusLabel))),
              h('div', { className: 'soul-set-card' },
                settingRow(t('mind_set_auto_consolidate_label'), t('mind_set_auto_consolidate_desc') + disabledSuffix + frozenSuffix,
                  switchBtn(autoConsolidate, childDisabled, function () { if (!childDisabled) void toggleAutoConsolidate() }, t('mind_set_auto_consolidate_label'))),
                h('div', { className: 'soul-set-inline-meta' },
                  h('div', { className: 'soul-set-meta-info' },
                    h('span', null, t('mind_set_consolidation_last', { 0: lastConsolidation })),
                    safeChanges > 0 ? h('span', null, t('mind_set_consolidation_safe_changes', { 0: safeChanges })) : null,
                    conflictCount > 0
                      ? h('button', { type: 'button', className: 'soul-set-chip warn', onClick: function () { void openConsolidateModal(true) } }, t('mind_set_consolidation_conflicts', { 0: conflictCount }))
                      : h('span', { className: 'soul-set-chip ok' }, t('mind_set_consolidation_clean'))),
                  h('div', { className: 'soul-set-meta-acts' },
                    h('button', { type: 'button', className: 'soul-btn small', onClick: function () { void openConsolidateModal(false, currentScopeKey) } }, t('mind_consolidate_btn')),
                    h('button', { type: 'button', className: 'soul-btn small ghost', onClick: function () { void openConsolidateModal(false, currentScopeKey) } }, t('mind_set_snapshots_count', { 0: recentSnapshotCount })))),
                !hasMemoryContent ? h('div', { className: 'soul-set-inline-note' }, t('mind_set_consolidation_empty')) : null)),

            // 2) Full archive backup & restore
            h('section', { className: 'soul-wb-sec' },
              h('h2', { className: 'soul-wb-sec-title' }, t('mind_set_archive_title')),
              settingRow(t('mind_archive_export'), t('mind_archive_export_desc'),
                h('button', { type: 'button', className: 'soul-btn small', disabled: archiveBusy, onClick: function () { void exportArchive() } }, t('mind_archive_export_btn'))),
              settingRow(t('mind_archive_import'), t('mind_archive_import_desc'), [
                h('button', { key: 'archive-btn', type: 'button', className: 'soul-btn small', disabled: archiveBusy, onClick: openArchivePicker }, archiveBusy ? t('mind_archive_busy') : t('mind_archive_import_btn')),
                h('input', { key: 'archive-input', type: 'file', accept: 'application/gzip,.gz,.memora.gz', style: { display: 'none' }, 'aria-hidden': 'true', ref: function (el) { archiveInputRef.current = el }, onChange: function (event) { void readArchiveFile(event) } }),
              ]),
              archiveNotice
                ? h('div', { className: 'soul-set-notice' },
                    h('div', null, t('mind_archive_import_done', { 0: archiveNotice.restoredDocs })),
                    archiveNotice.backupDir ? h('div', null, t('mind_archive_backup_notice', { 0: archiveNotice.backupDir })) : null)
                : null),

            // 4) Advanced & diagnostics (collapsed by default)
            h('button', {
              type: 'button',
              className: 'soul-set-advanced-toggle',
              'aria-expanded': showAdvanced ? 'true' : 'false',
              onClick: function () { setShowAdvanced(function (value) { return !value }) },
            }, h('span', { className: 'soul-wb-sec-title' }, t('mind_set_advanced_title') + (showAdvanced ? ' ▾' : ' ▸'))),
            showAdvanced
              ? h('div', { className: 'soul-set-advanced' }, [
                  h('section', { key: 'adv-recall', className: 'soul-wb-sec' },
                    h('h2', { className: 'soul-wb-sec-title' }, t('mind_set_proactive_label')),
                    settingRow(t('mind_set_recall_preset_label'), t('mind_set_recall_preset_desc'),
                      h(SegmentedControl, {
                        compact: true,
                        ariaLabel: t('mind_set_recall_preset_label'),
                        value: recallPreset,
                        disabled: broken || presetBusy,
                        items: [
                          { value: 'restrained', label: t('mind_set_recall_preset_restrained') },
                          { value: 'balanced', label: t('mind_set_recall_preset_balanced') },
                          { value: 'active', label: t('mind_set_recall_preset_active') },
                        ],
                        onChange: function (value) { void saveRecallPreset(value) },
                      }), true),
                    recallMutedCount > 0
                      ? settingRow(t('mind_set_recall_muted', { 0: recallMutedCount }), '',
                          h('button', { type: 'button', className: 'soul-btn small', disabled: broken, onClick: function () { void clearRecallMutes() } }, t('mind_set_recall_muted_clear')),
                          true)
                      : null),
                  h('section', { key: 'adv-slim', className: 'soul-wb-sec' },
                    h('h2', { className: 'soul-wb-sec-title' }, t('mind_set_slim_title')),
                    settingRow(t('raw_slim_label'), t('raw_slim_desc'), switchBtn(rawSlim, broken, function () { if (!broken) void toggleRawSlim() }, t('raw_slim_label'))),
                    h('div', { className: 'soul-set-policy' }, t('mind_set_ai_slim_policy')),
                    settingRow(t('mind_set_ai_slim_label'), t('mind_set_ai_slim_desc'),
                      h('div', { className: 'soul-wb-set-ctrl' },
                        h('div', { className: 'soul-wb-inline-input' },
                          h('input', { type: 'number', min: 1, max: 3650, className: 'soul-wb-num', value: aiSlimDraft, disabled: broken || aiSlimBusy, 'aria-label': t('mind_set_ai_slim_label'), onChange: function (e) { setAiSlimDraft(e.target.value) } }),
                          h('button', { type: 'button', className: 'soul-btn small', disabled: broken || aiSlimBusy || !aiDaysValid || Number(aiSlimDraft) === aiSlimDays, onClick: function () { void saveAiSlimDays() } }, t('save')))),
                      true),
                    settingRow(t('trash_days_label'), t('trash_days_desc'),
                      h('div', { className: 'soul-wb-set-ctrl' },
                        h('div', { className: 'soul-wb-inline-input' },
                          h('input', { type: 'number', min: 0, max: 3650, className: 'soul-wb-num', value: trashDraft, disabled: broken || trashBusy, 'aria-label': t('trash_days_label'), onChange: function (e) { setTrashDraft(e.target.value) } }),
                          h('button', { type: 'button', className: 'soul-btn small', disabled: broken || trashBusy || !(/^\d+$/.test(String(trashDraft || '').trim()) && Number(trashDraft) >= 0 && Number(trashDraft) <= 3650) || Number(trashDraft) === trashDays, onClick: function () { void saveTrashDays() } }, t('save')))),
                      true),
                    settingRow(t('purge_trash'), t('mind_set_purge_desc'),
                      h('button', {
                        type: 'button', className: 'soul-btn small danger', disabled: trashBusy,
                        onClick: function () { void openTrashModal({ mode: 'purge-all' }) },
                      }, t('purge_trash')),
                      true)),
                  h('section', { key: 'adv-health', className: 'soul-wb-sec' },
                    h('h2', { className: 'soul-wb-sec-title' }, t('mind_set_health_title')),
                    h('div', { className: 'soul-set-health-grid' },
                      h('div', { className: 'soul-set-health-item' },
                        h('span', { className: 'soul-set-health-lbl' }, t('mind_set_health_storage')),
                        h('span', { className: 'soul-set-health-val' }, totalBytes === null ? '—' : formatBytes(totalBytes)),
                        h('span', { className: 'soul-wb-set-desc' }, t('mind_set_health_storage_desc'))),
                      h('div', { className: 'soul-set-health-item' },
                        h('span', { className: 'soul-set-health-lbl' }, t('mind_set_health_records')),
                        h('span', { className: 'soul-set-health-val' }, recordsLine)),
                      h('div', { className: 'soul-set-health-item' },
                        h('span', { className: 'soul-set-health-lbl' }, t('mind_set_health_search')),
                        h('span', { className: 'soul-set-health-val ' + vecTone }, vecLabel),
                        h('span', { className: 'soul-wb-set-desc' }, t('mind_set_health_last_maint', { 0: lastMaint })))),
                    h('div', { className: 'soul-topic-health' },
                      h('div', { className: 'soul-topic-health-title' }, t('mind_set_health_topics')),
                      visibleTopicDiagnostics.length > 0
                        ? h('ul', { className: 'soul-topic-health-list' },
                            visibleTopicDiagnostics.map(function (item, idx) {
                              return h('li', { key: item.id || String(idx) }, topicDiagnosticText(item, t))
                            }))
                        : h('div', { className: 'soul-topic-health-clean' }, t('mind_set_health_topics_clean')),
                      extraTopicDiagnostics > 0
                        ? h('div', { className: 'soul-topic-health-more' }, t('mind_set_health_topics_more', { 0: extraTopicDiagnostics }))
                        : null),
                    settingRow(t('mind_set_dir_title'), t('mind_set_dir_desc'),
                      h('div', { className: 'soul-set-dir-row' },
                        h('code', { className: 'soul-wb-code-val', title: dataDir }, dataDir),
                        h('button', { type: 'button', className: 'soul-btn small', onClick: function () { void openDataDir(dataDir) } }, t('mind_set_dir_open')),
                        h('button', { type: 'button', className: 'soul-btn small', onClick: function () { void copyDataDir(dataDir) } }, t('mind_set_dir_copy'))),
                      true),
                    settingRow(t('mind_set_secret_title'), t('mind_set_secret_desc'),
                      h('span', { className: 'soul-wb-status-ok' }, h('span', { className: 'soul-wb-status-dot', 'aria-hidden': 'true' }), t('mind_set_always_on'))),
                    settingRow(t('mind_set_db_maint_title'), t('mind_set_actions_hint'),
                      h('div', { className: 'soul-set-dir-row' },
                        h('button', { type: 'button', className: 'soul-btn small', disabled: cleanupBusy, onClick: askCleanupLegacy }, cleanupBusy ? t('mind_set_cleanup_running') : t('mind_set_cleanup_legacy_btn')),
                        h('button', { type: 'button', className: 'soul-btn small', disabled: maintBusy, onClick: function () { void runMaintenance() } }, maintBusy ? t('mind_set_maintenance_running') : t('mind_set_maintenance_btn'))),
                      true),
                    cleanupNotice
                      ? h('div', { className: 'soul-set-notice' },
                          h('div', null, t('mind_set_cleanup_legacy_done', { 0: formatBytes(cleanupNotice.reclaimed) })),
                          cleanupNotice.backupPath ? h('div', null, t('mind_set_cleanup_backup_path', { 0: cleanupNotice.backupPath })) : null)
                      : null,
                    h('div', { className: 'soul-wb-set-row wrap' },
                      h('div', { className: 'soul-wb-set-copy' },
                        h('div', { className: 'soul-wb-set-name' }, t('mind_set_tools_label')),
                        h('div', { className: 'soul-wb-set-desc' },
                          (function () {
                            var tools = (data && data.status && data.status.tools) || null
                            if (tools === null) return t('mind_set_tools_unknown')
                            var ok = Number(tools.okCount) || 0
                            var total = Number(tools.total) || 0
                            var line = tools.live === true
                              ? t('mind_set_tools_ok', { 0: ok, 1: total })
                              : t('mind_set_tools_off', { 0: ok, 1: total })
                            var reason = typeof tools.globalError === 'string' ? tools.globalError : ''
                            if (!reason && tools.failures) {
                              var names = Object.keys(tools.failures)
                              if (names.length > 0) reason = names[0] + ': ' + tools.failures[names[0]]
                            }
                            return reason ? line + ' · ' + reason : line
                          })())))),
                  h('section', { key: 'adv-dream', className: 'soul-wb-sec' },
                    h('h2', { className: 'soul-wb-sec-title' }, t('mind_dream_title')),
                    h('div', { className: 'soul-dream-note' }, t('mind_dream_desc')),
                    settingRow(
                      t('mind_dream_model_label'),
                      dreamModelsAvailable ? '' : t('mind_dream_model_unavailable'),
                      h('div', { className: 'soul-dream-model-row' },
                        h('div', { className: 'soul-tl-dd soul-dream-dd soul-dream-model-dd' },
                          h('button', {
                            type: 'button',
                            className: 'soul-tl-dd-trigger soul-dream-model-trigger',
                            'aria-haspopup': 'listbox',
                            'aria-expanded': dreamModelMenuOpen ? 'true' : 'false',
                            'aria-label': t('mind_dream_model_label'),
                            disabled: broken,
                            onClick: function () {
                              var nextOpen = !dreamModelMenuOpen
                              setDreamModelMenuOpen(nextOpen)
                              setDreamEffortMenuOpen(false)
                              if (nextOpen && !dreamModelsBusy) void loadDreamModels(true)
                            },
                          },
                            h('span', { className: 'soul-tl-dd-value' },
                              (function () {
                                if (!dreamModel) return t('mind_dream_model_off')
                                var hit = dreamModels.filter(function (m) { return m.value === dreamModel })[0]
                                return hit ? hit.label : dreamModel
                              })()),
                            h('span', { className: 'soul-tl-dd-arrow' + (dreamModelMenuOpen ? ' open' : '') }, iconChevronDown())),
                          dreamModelMenuOpen
                            ? h('div', { className: 'soul-tl-dd-menu soul-dream-dd-menu', role: 'listbox', 'aria-label': t('mind_dream_model_label') },
                                [
                                  h('button', {
                                    key: 'dream-opt-off',
                                    type: 'button',
                                    role: 'option',
                                    'aria-selected': !dreamModel ? 'true' : 'false',
                                    className: 'soul-tl-dd-item' + (!dreamModel ? ' active' : ''),
                                    onClick: function () {
                                      setDreamModelMenuOpen(false)
                                      setDreamTestResult(null)
                                      void saveDreamSettings({ dreamModel: null, dreamEffort: '', autoDream: false })
                                    },
                                  }, h('span', { className: 'soul-tl-dd-item-label' }, t('mind_dream_model_off'))),
                                ].concat(dreamModels.map(function (m) {
                                  var activeOpt = m.value === dreamModel
                                  return h('button', {
                                    key: 'dream-opt-' + m.value,
                                    type: 'button',
                                    role: 'option',
                                    'aria-selected': activeOpt ? 'true' : 'false',
                                    className: 'soul-tl-dd-item' + (activeOpt ? ' active' : ''),
                                    onClick: function () {
                                      setDreamModelMenuOpen(false)
                                      setDreamTestResult(null)
                                      void saveDreamSettings({ dreamModel: m.value, dreamEffort: '' })
                                    },
                                  }, h('span', { className: 'soul-tl-dd-item-label' }, m.label))
                                })))
                            : null),
                        dreamModel && dreamEfforts && dreamEfforts.supported === true && Array.isArray(dreamEfforts.efforts) && dreamEfforts.efforts.length > 0
                          ? h('div', { className: 'soul-tl-dd soul-dream-dd soul-dream-effort-dd' },
                              h('button', {
                                type: 'button',
                                className: 'soul-tl-dd-trigger soul-dream-effort-trigger',
                                'aria-haspopup': 'listbox',
                                'aria-expanded': dreamEffortMenuOpen ? 'true' : 'false',
                                'aria-label': t('mind_dream_effort_label'),
                                title: t('mind_dream_effort_label'),
                                disabled: broken,
                                onClick: function () { setDreamEffortMenuOpen(function (v) { return !v }); setDreamModelMenuOpen(false) },
                              },
                                h('span', { className: 'soul-tl-dd-value' },
                                  dreamEffort
                                    ? (function () {
                                        var ef = dreamEfforts.efforts.filter(function (x) { return x.id === dreamEffort })[0]
                                        return ef ? (ef.name || ef.id) : dreamEffort
                                      })()
                                    : t('mind_dream_effort_auto')),
                                h('span', { className: 'soul-tl-dd-arrow' + (dreamEffortMenuOpen ? ' open' : '') }, iconChevronDown())),
                              dreamEffortMenuOpen
                                ? h('div', { className: 'soul-tl-dd-menu soul-dream-dd-menu', role: 'listbox', 'aria-label': t('mind_dream_effort_label') },
                                    [
                                      h('button', {
                                        key: 'eff-auto',
                                        type: 'button',
                                        role: 'option',
                                        'aria-selected': !dreamEffort ? 'true' : 'false',
                                        className: 'soul-tl-dd-item' + (!dreamEffort ? ' active' : ''),
                                        onClick: function () { setDreamEffortMenuOpen(false); void saveDreamSettings({ dreamEffort: '' }) },
                                      }, h('span', { className: 'soul-tl-dd-item-label' }, t('mind_dream_effort_auto'))),
                                    ].concat(dreamEfforts.efforts.map(function (ef) {
                                      var activeEf = dreamEffort === ef.id
                                      return h('button', {
                                        key: 'eff-' + ef.id,
                                        type: 'button',
                                        role: 'option',
                                        'aria-selected': activeEf ? 'true' : 'false',
                                        className: 'soul-tl-dd-item' + (activeEf ? ' active' : ''),
                                        onClick: function () { setDreamEffortMenuOpen(false); void saveDreamSettings({ dreamEffort: ef.id }) },
                                      }, h('span', { className: 'soul-tl-dd-item-label' }, ef.name || ef.id))
                                    })))
                                : null)
                          : null),
                      true),
                    settingRow(
                      t('mind_dream_auto_label'),
                      t('mind_dream_auto_desc'),
                      switchBtn(autoDream && !!dreamModel, broken || !dreamModel, function () {
                        if (!broken && dreamModel) void saveDreamSettings({ autoDream: !autoDream })
                      }, t('mind_dream_auto_label'))),
                    h('div', { className: 'soul-dream-actions' },
                      h('button', {
                        type: 'button',
                        className: 'soul-btn small',
                        disabled: broken || !dreamModel || dreamTestBusy,
                        onClick: function () { void runDreamSelftestUi() },
                      }, dreamTestBusy ? t('mind_dream_testing') : t('mind_dream_test_btn')),
                      h('button', {
                        type: 'button',
                        className: 'soul-btn small',
                        disabled: broken || !dreamModel || dreamBusy,
                        onClick: function () { void runDreamNow() },
                      }, dreamBusy ? t('mind_dream_running') : t('mind_dream_run_btn')),
                      dreamTestResult
                        ? h('span', {
                            className: 'soul-dream-badge ' + (dreamTestResult.status || 'fail'),
                            'data-testid': 'dream-selftest-badge',
                          },
                            h('span', { className: 'soul-dream-dot', 'aria-hidden': 'true' }),
                            t(
                              dreamTestResult.status === 'pass'
                                ? 'mind_dream_status_pass'
                                : (dreamTestResult.status === 'warn' ? 'mind_dream_status_warn' : 'mind_dream_status_fail'),
                              { 0: dreamTestResult.passed, 1: dreamTestResult.total },
                            ))
                        : null),
                    dreamRunNotice ? h('div', { className: 'soul-set-notice' }, dreamRunNotice) : null,
                    dreamTestResult && (dreamTestResult.error || Array.isArray(dreamTestResult.results))
                      ? h('details', { className: 'soul-set-details' },
                          h('summary', null, t('mind_dream_detail_toggle')),
                          dreamTestResult.error
                            ? h('div', { className: 'soul-dream-res-fail' }, dreamTestResult.error)
                            : null,
                          !dreamTestResult.error && dreamTestResult.safetyPassed === false
                            ? h('div', { className: 'soul-dream-res-fail' }, t('mind_dream_safety_veto'))
                            : null,
                          Array.isArray(dreamTestResult.results) && dreamTestResult.results.length > 0
                            ? h('ul', { className: 'soul-dream-results' },
                                dreamTestResult.results.map(function (r) {
                                  return h('li', { key: r.id, className: r.passed ? 'soul-dream-res-pass' : 'soul-dream-res-fail' },
                                    (r.passed ? '✓ ' : '✗ ') + r.label + '：' + r.detail)
                                }))
                            : null)
                      : null,
                    (function () {
                      var visibleDreamSnaps = dreamSnapshots.slice(0, 25)
                      return h('details', { className: 'soul-dream-snaps' },
                        h('summary', { className: 'soul-dream-snaps-summary' },
                          h('span', { className: 'soul-dream-snaps-summary-left' },
                            h('span', { className: 'soul-dream-snaps-caret', 'aria-hidden': 'true' }, '▸'),
                            h('span', null, t('mind_dream_snapshots_title'))),
                          h('span', { className: 'soul-dream-snaps-count' }, String(visibleDreamSnaps.length))),
                        h('div', { className: 'soul-dream-snaps-body' },
                          h('div', { className: 'soul-dream-note' }, t('mind_dream_snapshots_hint')),
                          visibleDreamSnaps.length === 0
                            ? h('div', { className: 'soul-dream-note' }, t('mind_dream_snapshots_empty'))
                            : h('div', { className: 'soul-dream-snap-list' },
                                h(SnapshotListWithDiff, {
                                  snapshots: visibleDreamSnaps,
                                  t: t,
                                  post: post,
                                  undoBusyId: dreamUndoBusyId,
                                  undoLabel: t('mind_dream_undo_btn'),
                                  onUndoSnapshot: function (sid) {
                                    if (typeof props.onUndoSnapshot === 'function') {
                                      void props.onUndoSnapshot(sid)
                                    } else {
                                      void undoDreamSnap(sid)
                                    }
                                  },
                                }))))
                    })()),
                  h('section', { key: 'adv-exports', className: 'soul-wb-sec' },
                    h('h2', { className: 'soul-wb-sec-title' }, t('mind_set_export_title')),
                    h('div', { className: 'soul-set-subsec' },
                      h('div', { className: 'soul-set-subsec-title' }, t('mind_set_export_human')),
                      settingRow(t('export_md'), t('mind_export_md_desc'), h('button', { type: 'button', className: 'soul-btn small', onClick: function () { void exportMarkdown() } }, t('mind_export_btn')))),
                    h('div', { className: 'soul-set-subsec' },
                      h('div', { className: 'soul-set-subsec-title' }, t('mind_set_export_docs_sec')),
                      settingRow(t('export_json'), t('mind_export_json_desc'), h('button', { type: 'button', className: 'soul-btn small', onClick: function () { void exportJson() } }, t('mind_export_btn'))),
                      settingRow(t('mind_import_json'), t('mind_import_json_desc') + ' ' + t('mind_set_import_snapshot_hint'), [
                        h('button', { key: 'btn', type: 'button', className: 'soul-btn small', disabled: importBusy, onClick: openImportPicker }, t('mind_import_btn')),
                        h('input', { key: 'inp', type: 'file', accept: 'application/json,.json', style: { display: 'none' }, 'aria-hidden': 'true', ref: function (el) { importInputRef.current = el }, onChange: function (event) { void readImportFile(event) } }),
                      ])),
                    h('div', { className: 'soul-set-subsec' },
                      h('div', { className: 'soul-set-subsec-title' }, t('mind_set_export_db_sec')),
                      settingRow(t('mind_export_backup'), t('mind_export_backup_desc'), h('button', { type: 'button', className: 'soul-btn small', onClick: function () { void exportBackup() } }, t('mind_backup_btn')))))
                ])
              : null
          ))
      }
      return h('div', { style: hidden ? { display: 'none' } : { display: 'contents' } }, renderPage())
    }

    var RetractFactModalView = memo(function RetractFactModalView(p) {
      var st = p.state
      var t = p.t
      if (!st || st.open !== true) return null
      var docs = Array.isArray(st.affectedDocs) ? st.affectedDocs : []
      var labels = docs.map(function (doc) { return String((doc && (doc.label || doc.path)) || '') }).filter(function (label) { return label !== '' }).join('、')
      var busy = st.busy === true
      return h(ModalShell, {
        role: 'alertdialog',
        busy: busy,
        dialogRef: p.dialogRef,
        title: t('mind_tl_retract_confirm_title'),
        sub: t('confirm_please'),
        closeLabel: t('close'),
        onClose: function () { if (!busy) p.onClose() },
        actions: [
          h('button', { key: 'cancel', type: 'button', className: 'soul-btn', disabled: busy, onClick: p.onClose }, t('cancel')),
          h('button', { key: 'confirm', type: 'button', className: 'soul-btn right primary', disabled: busy, onClick: p.onConfirm }, busy ? t('loading') : t('confirm')),
        ],
      },
        h('div', { className: 'soul-confirm-text' }, docs.length > 0
          ? t('mind_tl_retract_confirm_docs', { 0: labels })
          : t('mind_tl_retract_confirm_no_docs')),
        st.error ? h('div', { className: 'soul-errbox', role: 'alert' }, st.error) : null)
    })

    function TimelineView(props) {
      var active = props.active === true
      var hidden = props.hidden === true
      var t = props.t
      var cwd = props.cwd
      var data = props.data
      var post = props.post
      var showToast = props.showToast
      var showError = props.showError
      var clearToast = props.clearToast
      var intent = props.intent
      var onJumpRaw = props.onJumpRaw
      var onIntentConsumed = props.onIntentConsumed
      var timelineEpoch = props.timelineEpoch
      var nowMs = props.nowMs

      var tlSeq = useRef(0)
      var tlDetailSeq = useRef(0)
      var tlDetailCache = useRef({})
      var tlDetailOrder = useRef([])
      var [timeline, setTimeline] = useState({ rows: [], total: 0, counts: { active: 0, superseded: 0, all: 0 }, months: [], hasMore: false, nextCursor: null, revision: '', loading: false, loadingMore: false, error: '' })
      var [tlQuery, setTlQuery] = useState('')
      var [tlStatus, setTlStatus] = useState('active')
      var [tlScope, setTlScope] = useState('all')
      var [tlSelectedId, setTlSelectedId] = useState(null)
      var [tlFocusId, setTlFocusId] = useState(null)
      var [tlDetail, setTlDetail] = useState({ loading: false, history: [], sourceRaws: [] })
      var [tlBusy, setTlBusy] = useState(false)
      var [tlDays, setTlDays] = useState(0)
      var [tlSince, setTlSince] = useState('')
      var [tlUntil, setTlUntil] = useState('')
      var [tlOnlyChanged, setTlOnlyChanged] = useState(false)
      var [retractPreview, setRetractPreview] = useState(null)
      var retractDialogRef = useRef(null)

      useEffect(function () {
        if (!intent) return
        var hasQuery = typeof intent.factQuery === 'string' && intent.factQuery !== ''
        var hasId = typeof intent.factId === 'string' && intent.factId !== ''
        if (!hasQuery && !hasId) return
        if (intent.resetFilters === true || hasId) {
          setTlStatus('active')
          setTlScope('all')
          setTlOnlyChanged(false)
          setTlDays(0)
          setTlSince('')
          setTlUntil('')
        }
        setTlQuery(hasQuery ? intent.factQuery : '')
        setTlSelectedId(hasId ? intent.factId : null)
        setTlFocusId(hasId ? intent.factId : null)
        onIntentConsumed(intent.seq)
      }, [intent && intent.seq])

      useDialogFocus(retractPreview !== null && retractPreview.open === true, retractDialogRef)

      function timelineDetailKey(row) {
        if (!row) return ''
        var scopeKind = row.scopeKind === 'project' || row.scopeKind === 'workspace' ? 'project' : 'person'
        var scopeKey = scopeKind === 'project' ? String(row.scopeKey || '') : ''
        return [scopeKind, scopeKey, String(row.subject || '').toLowerCase(), String(row.predicate || '').toLowerCase()].join('\u0000')
      }

      function cacheTimelineDetail(row, detail) {
        var key = timelineDetailKey(row)
        if (!key || !detail || typeof detail !== 'object') return null
        var normalized = Object.assign({}, detail, { loading: false, key: key, rowId: row.id || detail.rowId || '' })
        var order = tlDetailOrder.current.filter(function (entry) { return entry !== key })
        order.push(key)
        var evicted = []
        while (order.length > 16) evicted.push(order.shift())
        tlDetailOrder.current = order
        tlDetailCache.current[key] = normalized
        evicted.forEach(function (entry) { delete tlDetailCache.current[entry] })
        return normalized
      }

      function clearTimelineDetailCache() {
        tlDetailCache.current = {}
        tlDetailOrder.current = []
      }

      function monthOfTs(ts) {
        if (!ts) return ''
        var d = new Date(ts)
        if (isNaN(d.getTime())) return ''
        return String(d.getFullYear()) + '-' + String(d.getMonth() + 1).padStart(2, '0')
      }

      function legacyMonthsOf(rows) {
        var months = []
        var seen = {}
        ;(Array.isArray(rows) ? rows : []).forEach(function (row) {
          var mk = monthOfTs(row && (row.validFrom || row.eventTs))
          if (mk !== '' && !seen[mk]) { seen[mk] = true; months.push(mk) }
        })
        months.sort(function (a, b) { return a < b ? 1 : a > b ? -1 : 0 })
        return months
      }

      async function loadTimeline(silent, options) {
        var opts = options || {}
        var append = opts.append === true
        var reqId = tlSeq.current + 1
        tlSeq.current = reqId
        if (!append) tlDetailSeq.current += 1
        if (append) setTimeline(function (prev) { return Object.assign({}, prev, { loadingMore: true, error: '' }) })
        else if (!silent) setTimeline(function (prev) { return Object.assign({}, prev, { loading: true, error: '' }) })
        try {
          var params = ['view=timeline', 'status=' + encodeURIComponent(tlStatus), 'limit=' + RAW_PAGE_SIZE]
          if (tlScope === 'global') params.push('scope=global')
          else if (typeof tlScope === 'string' && tlScope.indexOf('ws:') === 0) {
            params.push('scope=workspace')
            params.push('scopeKey=' + encodeURIComponent(tlScope.slice(3)))
          } else {
            params.push('scope=all')
          }
          if (tlQuery.trim() !== '') params.push('q=' + encodeURIComponent(tlQuery.trim()))
          if (tlSince) params.push('since=' + encodeURIComponent(tlSince))
          if (tlUntil) params.push('until=' + encodeURIComponent(tlUntil))
          if (!tlSince && !tlUntil && tlDays > 0) params.push('days=' + encodeURIComponent(String(tlDays)))
          if (tlOnlyChanged) params.push('onlyChanged=1')
          if (append) {
            if (opts.cursor) params.push('cursor=' + encodeURIComponent(opts.cursor))
            if (opts.revision) params.push('revision=' + encodeURIComponent(opts.revision))
          } else {
            params.push('includeDetail=1')
            var detailId = opts.focusId || tlSelectedId
            if (detailId) params.push('detailId=' + encodeURIComponent(detailId))
            var reqFocusId = opts.focusId !== undefined ? opts.focusId : tlFocusId
            if (reqFocusId) params.push('focusId=' + encodeURIComponent(reqFocusId))
          }
          if (cwd) params.push('cwd=' + encodeURIComponent(cwd))
          var res = await fetch(API + '?' + params.join('&'))
          var payload = await res.json()
          if (tlSeq.current !== reqId) return
          if (append && payload && payload.code === 'timeline_stale') {
            setTimeline(function (prev) { return Object.assign({}, prev, { loadingMore: false }) })
            await loadTimeline(true, { focusId: tlSelectedId })
            return
          }
          if (!payload || payload.ok !== true) {
            var message = errorTextOf(payload, t)
            if (append) showError(message)
            setTimeline(function (prev) { return Object.assign({}, prev, { loading: false, loadingMore: false, error: message }) })
            return
          }
          var incoming = Array.isArray(payload.rows) ? payload.rows : []
          var months = Array.isArray(payload.months) ? payload.months : legacyMonthsOf(incoming)
          if (!append && payload.detail) {
            var detailRow = incoming.find(function (row) { return row && row.id === payload.detail.rowId })
            if (detailRow) setTlDetail(cacheTimelineDetail(detailRow, payload.detail) || Object.assign({ loading: false }, payload.detail))
          }
          setTimeline(function (prev) {
            var rows = incoming
            if (append) {
              rows = Array.isArray(prev.rows) ? prev.rows.slice() : []
              var seen = {}
              rows.forEach(function (row) { if (row && row.id) seen[row.id] = true })
              incoming.forEach(function (row) {
                if (!row || !row.id || seen[row.id]) return
                seen[row.id] = true
                rows.push(row)
              })
            }
            var total = Number(payload.total)
            if (!Number.isFinite(total)) total = rows.length
            return Object.assign({}, prev, {
              rows: rows,
              total: total,
              counts: payload.counts || (append ? prev.counts : { active: 0, superseded: 0, all: 0 }),
              months: months,
              hasMore: payload.hasMore === true || Boolean(payload.nextCursor),
              nextCursor: payload.nextCursor || null,
              revision: payload.revision || (append ? prev.revision : ''),
              loading: false,
              loadingMore: false,
              error: '',
            })
          })
        } catch (error) {
          if (tlSeq.current !== reqId) return
          var catchMessage = t('action_failed', { 0: String(error && error.message || error) })
          if (append) showError(catchMessage)
          setTimeline(function (prev) { return Object.assign({}, prev, { loading: false, loadingMore: false, error: catchMessage }) })
        }
      }
      async function loadFactDetail(row) {
        if (!row) {
          setTlDetail({ loading: false, history: [], sourceRaws: [] })
          return
        }
        var reqId = tlDetailSeq.current + 1
        tlDetailSeq.current = reqId
        var key = timelineDetailKey(row)
        var cached = tlDetailCache.current[key]
        if (cached) {
          setTlDetail(cached)
          return
        }
        setTlDetail(function (prev) { return Object.assign({}, prev, { loading: true }) })
        try {
          var params = [
            'view=fact-history',
            'subject=' + encodeURIComponent(row.subject),
            'predicate=' + encodeURIComponent(row.predicate),
            'scopeKind=' + encodeURIComponent(row.scopeKind || ''),
            'scopeKey=' + encodeURIComponent(row.scopeKey || ''),
          ]
          var res = await fetch(API + '?' + params.join('&'))
          var payload = await res.json()
          if (tlDetailSeq.current !== reqId) return
          if (!payload || payload.ok !== true) {
            setTlDetail({ loading: false, history: [row], sourceRaws: [] })
            return
          }
          setTlDetail(cacheTimelineDetail(row, {
            loading: false,
            history: payload.history || [row],
            rawHistory: payload.rawHistory || [],
            rawHistoryCount: payload.rawHistoryCount || 0,
            sourceRaws: payload.sourceRaws || [],
          }) || {
            loading: false,
            history: payload.history || [row],
            rawHistory: payload.rawHistory || [],
            rawHistoryCount: payload.rawHistoryCount || 0,
            sourceRaws: payload.sourceRaws || [],
          })
        } catch {
          if (tlDetailSeq.current !== reqId) return
          setTlDetail({ loading: false, history: [row], sourceRaws: [] })
        }
      }
      var tlEpochSeen = useRef(timelineEpoch)
      useEffect(function () {
        if (!active) return
        if (tlEpochSeen.current !== timelineEpoch) {
          tlEpochSeen.current = timelineEpoch
          clearTimelineDetailCache()
        }
        void loadTimeline(false, { focusId: tlFocusId || tlSelectedId })
      }, [active, tlStatus, tlScope, tlDays, tlSince, tlUntil, tlOnlyChanged, tlFocusId, timelineEpoch])
      useDebouncedSearch(active, tlQuery, function () { void loadTimeline(true, { focusId: tlSelectedId }) })

      var tlVisibleRows = Array.isArray(timeline.rows) ? timeline.rows : []
      var tlMonths = Array.isArray(timeline.months) ? timeline.months : legacyMonthsOf(tlVisibleRows)
      var tlSelectedRow = tlVisibleRows.length === 0 ? null : (tlSelectedId !== null ? tlVisibleRows.find(function (r) { return r && r.id === tlSelectedId }) || tlVisibleRows[0] : tlVisibleRows[0])
      var tlSelectedKey = tlSelectedRow ? (tlSelectedRow.id + ':' + tlSelectedRow.object + ':' + (tlSelectedRow.pinned ? '1' : '0') + ':' + (tlSelectedRow.active ? '1' : '0') + ':' + (tlSelectedRow.validTo || '') + ':' + (tlSelectedRow.versionCount || 1)) : ''
      useEffect(function () {
        if (!active) return
        void loadFactDetail(tlSelectedRow)
      }, [active, tlSelectedKey])

      function reviseFact(row, nextObj) {
        if (!row) return
        return runPostAction({
          busy: tlBusy, setBusy: setTlBusy, post: post, clearToast: clearToast, showError: showError, t: t,
          body: { op: 'fact-upsert', scopeKind: row.scopeKind, scopeKey: row.scopeKey, subject: row.subject, predicate: row.predicate, object: nextObj, pinned: row.pinned === true, origin: 'manual', writeDoc: true },
          onOk: async function (payload) {
            var revisedId = payload.result && payload.result.id ? payload.result.id : ''
            if (revisedId) setTlSelectedId(revisedId)
            showToast(t('mind_tl_updated'))
            clearTimelineDetailCache()
            if (typeof props.bumpDocs === 'function') props.bumpDocs({ timeline: false })
            await loadTimeline(true, { focusId: revisedId })
          },
        })
      }
      function togglePinFact(row) {
        if (!row) return
        return runPostAction({
          busy: tlBusy, setBusy: setTlBusy, post: post, clearToast: clearToast, showError: showError, t: t,
          body: { op: 'fact-pin', id: row.id, pinned: !row.pinned },
          onOk: async function () {
            showToast(t('settings_saved'))
            clearTimelineDetailCache()
            setTlSelectedId(row.id)
            await loadTimeline(true, { focusId: row.id })
          },
        })
      }
      async function askRetractFact(row) {
        if (!row || tlBusy) return
        setTlBusy(true)
        try {
          var payload = await post(opBody('fact-retract', { id: row.id, dryRun: true }))
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          var docs = Array.isArray(payload.affectedDocs) ? payload.affectedDocs : []
          setRetractPreview({ open: true, row: row, affectedDocs: docs, busy: false, error: '' })
        } catch (error) {
          showError(t('action_failed', { 0: String((error && error.message) || error) }))
        } finally { setTlBusy(false) }
      }

      async function confirmRetractFact() {
        var preview = retractPreview
        if (!preview || preview.busy === true) return
        setRetractPreview(function (prev) { return prev ? Object.assign({}, prev, { busy: true, error: '' }) : prev })
        try {
          var payload = await post(opBody('fact-retract', { id: preview.row.id, syncDocs: preview.affectedDocs.length > 0 }))
          if (!payload || payload.ok !== true) {
            var message = errorTextOf(payload, t)
            setRetractPreview(function (prev) { return prev ? Object.assign({}, prev, { busy: false, error: message }) : prev })
            return
          }
          var docSynced = payload.docSynced === true
          var syncedCount = Array.isArray(payload.affectedDocs) && payload.affectedDocs.length > 0
            ? payload.affectedDocs.length
            : (docSynced && preview.affectedDocs.length > 0 ? preview.affectedDocs.length : 0)
          setRetractPreview(null)
          showToast(docSynced
            ? t('mind_tl_retracted_doc_done', { 0: syncedCount })
            : t('mind_tl_retracted_done'))
          clearTimelineDetailCache()
          setTlSelectedId(preview.row.id)
          if (docSynced && typeof props.bumpDocs === 'function') props.bumpDocs({ timeline: false })
          await loadTimeline(true, { focusId: preview.row.id })
        } catch (error) {
          var catchMessage = t('action_failed', { 0: String((error && error.message) || error) })
          setRetractPreview(function (prev) { return prev ? Object.assign({}, prev, { busy: false, error: catchMessage }) : prev })
        }
      }

      function toggleFactRetired(row, restore) {
        if (!row) return
        if (!restore) { void askRetractFact(row); return }
        return runPostAction({
          busy: tlBusy, setBusy: setTlBusy, post: post, clearToast: clearToast, showError: showError, t: t,
          body: opBody('fact-restore', { id: row.id, restoreDocs: true }),
          onOk: async function (payload) {
            var docRestored = payload && payload.docRestored === true
            showToast(docRestored ? t('mind_tl_restored_doc_done') : t('mind_tl_restored_done'))
            clearTimelineDetailCache()
            setTlSelectedId(row.id)
            if (docRestored && typeof props.bumpDocs === 'function') props.bumpDocs({ timeline: false })
            await loadTimeline(true, { focusId: row.id })
          },
        })
      }
      function openSourceDoc(row) {
        if (!row) return
        var docKey = row.scopeKind === 'project' && row.scopeKey ? ('ws:' + row.scopeKey) : 'global-memory'
        openWorkbenchDoc(docKey, 'preview')
      }

      function renderPage() {
        var m = (data && data.muse) || {}
        var workspaces = workspaceEntries(m)
        return h(TimelineWorkspace, {
          t: t,
          nowMs: nowMs,
          timeline: Object.assign({}, timeline, { rows: tlVisibleRows, loadedCount: Array.isArray(timeline.rows) ? timeline.rows.length : 0 }),
          query: tlQuery,
          statusFilter: tlStatus,
          scopeFilter: tlScope,
          workspaces: workspaces,
          daysFilter: tlDays,
          sinceFilter: tlSince,
          untilFilter: tlUntil,
          onlyChanged: tlOnlyChanged,
          hasActiveWorkspace: Boolean(m.workspaceMemory && m.workspaceMemory.scopeKey),
          selectedRow: tlSelectedRow,
          detail: tlDetail,
          busy: tlBusy,
          scopeNameOf: function (row) { return workspaceDisplayName(m, row.scopeKind, row.scopeKey, row, t) },
          onQueryChange: function (v) { setTlQuery(v); setTlSelectedId(null); setTlFocusId(null) },
          onStatusChange: function (v) { setTlStatus(v); setTlSelectedId(null); setTlFocusId(null) },
          onScopeChange: function (v) { setTlScope(v); setTlSelectedId(null); setTlFocusId(null) },
          onDaysChange: function (v) { setTlDays(Number(v) || 0); setTlSince(''); setTlUntil(''); setTlSelectedId(null); setTlFocusId(null) },
          onPickDate: function (iso) {
            if (!tlSince || (tlSince && tlUntil)) {
              setTlSince(iso)
              setTlUntil('')
            } else if (iso < tlSince) {
              setTlUntil(tlSince)
              setTlSince(iso)
            } else {
              setTlUntil(iso)
            }
            setTlDays(0)
            setTlSelectedId(null)
            setTlFocusId(null)
          },
          onClearDates: function () { setTlSince(''); setTlUntil(''); setTlSelectedId(null); setTlFocusId(null) },
          onOnlyChangedChange: function (v) { setTlOnlyChanged(v); setTlSelectedId(null); setTlFocusId(null) },
          onSelect: function (row) { setTlSelectedId(row.id); setTlFocusId(null) },
          onLoadMore: function () {
            if (timeline.loadingMore || !timeline.nextCursor) return
            void loadTimeline(true, {
              append: true,
              cursor: timeline.nextCursor,
              revision: timeline.revision,
            })
          },
          onTogglePin: function (row) { void togglePinFact(row) },
          onRevise: function (row, nextObj) { void reviseFact(row, nextObj) },
          onRetract: function (row) { void toggleFactRetired(row, false) },
          onRestore: function (row) { void toggleFactRetired(row, true) },
          onOpenDoc: function (row) { openSourceDoc(row) },
          onJumpRaw: function (raw) { onJumpRaw(raw) },
        })
      }

      var overlays = []
      if (retractPreview !== null && retractPreview.open === true) {
        overlays.push(h(RetractFactModalView, {
          key: 'retract-fact',
          state: retractPreview,
          dialogRef: retractDialogRef,
          t: t,
          onClose: function () { setRetractPreview(null) },
          onConfirm: function () { void confirmRetractFact() },
        }))
      }
      return h('div', { style: hidden ? { display: 'none' } : { display: 'contents' } }, renderPage(), overlays)
    }

    /** Engineering digests: construction cards, reader, actions, and source turns. */
    function DigestsView(props) {
      var active = props.active === true
      var t = props.t
      var cwd = props.cwd
      var data = props.data
      var setData = props.setData
      var enabled = props.enabled
      var post = props.post
      var showToast = props.showToast
      var showError = props.showError
      var clearToast = props.clearToast
      var setConfirmState = props.setConfirmState
      var nowMs = props.nowMs
      var query = props.query
      var head = props.head
      var rawDays = props.rawDays
      var rawSince = props.rawSince || ''
      var rawUntil = props.rawUntil || ''
      var digestScope = typeof props.digestScope === 'string' && props.digestScope !== '' ? props.digestScope : 'all'
      var digestStatus = props.digestStatus === 'retired' ? 'retired' : 'active'
      var onPickEntity = props.onPickEntity
      var onOpenRaw = props.onOpenRaw
      var onCountsChange = props.onCountsChange
      var focusId = props.focusId || null
      var muse = (data && data.muse) || {}
      var workspaceMemory = muse.workspaceMemory || null
      var currentKey = workspaceMemory && typeof workspaceMemory.scopeKey === 'string' ? workspaceMemory.scopeKey : ''
      var digestsSeq = useRef(0)
      var digestDetailSeq = useRef(0)
      var digestDetailsRef = useRef({})
      var digestDetailOrderRef = useRef([])
      var [digests, setDigests] = useState({ rows: [], total: 0, hasMore: false, nextCursor: null, revision: '', loading: false, loadingMore: false, error: '' })
      var [digestSelectedId, setDigestSelectedId] = useState(null)
      var [digestFocusedRow, setDigestFocusedRow] = useState(null)
      var digestScopeSeen = useRef(digestScope)
      var [digestBusy, setDigestBusy] = useState(false)
      var digestDetailRowsRef = useRef({})
      var [digestDetailRows, setDigestDetailRows] = useState({})
      var [digestDetails, setDigestDetails] = useState({})
      var [digestDetailLoading, setDigestDetailLoading] = useState(false)
      var [digestDetailError, setDigestDetailError] = useState('')
      var [digestMoreOpen, setDigestMoreOpen] = useState(false)
      var digestMoreRef = useRef(null)

      useEffect(function () {
        if (focusId) setDigestSelectedId(focusId)
      }, [focusId])

      useEffect(function () {
        setDigestMoreOpen(false)
      }, [digestSelectedId])

      useEffect(function () {
        if (!digestMoreOpen) return undefined
        function onDocDown(e) {
          var root = digestMoreRef.current
          if (root && e && e.target && typeof root.contains === 'function' && root.contains(e.target)) return
          setDigestMoreOpen(false)
        }
        function onDocKey(e) {
          if (e && e.key === 'Escape') setDigestMoreOpen(false)
        }
        if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
          document.addEventListener('mousedown', onDocDown)
          document.addEventListener('keydown', onDocKey)
          return function () {
            if (typeof document.removeEventListener === 'function') {
              document.removeEventListener('mousedown', onDocDown)
              document.removeEventListener('keydown', onDocKey)
            }
          }
        }
        return undefined
      }, [digestMoreOpen])

      // Changing the project scope (from the shared header dropdown) clears the selection,
      // mirroring what the old in-pane scope switcher did. The first run is skipped so a
      // navigation focusId is never cleared on mount.
      useEffect(function () {
        if (digestScopeSeen.current === digestScope) return
        digestScopeSeen.current = digestScope
        setDigestSelectedId(null)
      }, [digestScope])

      function isProjectRow(row) {
        return Boolean(row && (row.scopeKind === 'project' || row.scopeKind === 'workspace'))
      }

      async function loadDigests(silent) {
        var reqId = digestsSeq.current + 1
        digestsSeq.current = reqId
        digestDetailSeq.current += 1
        if (!silent) setDigests(function (prev) { return Object.assign({}, prev, { loading: true, error: '', rows: [], total: 0, hasMore: false, nextCursor: null, revision: '' }) })
        try {
          var params = ['view=digests', 'paged=1', 'limit=' + RAW_PAGE_SIZE, 'status=' + digestStatus, 'includeDetail=1']
          if (query.trim() !== '') params.push('q=' + encodeURIComponent(query.trim()))
          if (rawSince) params.push('since=' + encodeURIComponent(rawSince))
          if (rawUntil) params.push('until=' + encodeURIComponent(rawUntil))
          if (!rawSince && !rawUntil && rawDays > 0) params.push('days=' + rawDays)
          if (digestScope === 'global') {
            params.push('scope=global')
          } else if (digestScope.indexOf('ws:') === 0 && digestScope.slice(3)) {
            params.push('scope=workspace')
            params.push('scopeKey=' + encodeURIComponent(digestScope.slice(3)))
          } else if (digestScope === 'workspace' && currentKey) {
            params.push('scope=workspace')
            params.push('scopeKey=' + encodeURIComponent(currentKey))
          } else {
            params.push('scope=all')
          }
          if (cwd) params.push('cwd=' + encodeURIComponent(cwd))
          var detailId = focusId || digestSelectedId
          if (detailId) params.push('detailId=' + encodeURIComponent(detailId))
          var res = await fetch(API + '?' + params.join('&'))
          var payload = await res.json()
          if (digestsSeq.current !== reqId) return
          if (!payload || payload.ok !== true) {
            setDigests(function (prev) { return Object.assign({}, prev, { loading: false, error: errorTextOf(payload, t) }) })
            return
          }
          var rows = Array.isArray(payload.rows) ? payload.rows.filter(function (r) { return r && r.status !== 'deleted' }) : []
          var inlineDetail = payload.detail || (payload.rows && payload.rows[0] && Array.isArray(payload.rows[0].turnRaws)
            ? { id: payload.rows[0].id, turnRaws: payload.rows[0].turnRaws }
            : null)
          digestDetailsRef.current = {}
          digestDetailRowsRef.current = {}
          digestDetailOrderRef.current = []
          setDigestDetails({})
          setDigestDetailRows({})
          if (inlineDetail && rows.length > 0) {
            var target = rows.find(function (row) { return row.id === inlineDetail.id }) || rows[0]
            if (target) cacheDigestTurns(target.id, Array.isArray(inlineDetail.turnRaws) ? inlineDetail.turnRaws : [], inlineDetail.row || null)
          }
          if (inlineDetail && inlineDetail.row) {
            setDigestFocusedRow(inlineDetail.row)
          } else {
            setDigestFocusedRow(null)
          }
          setDigestDetailLoading(false)
          setDigestDetailError('')
          if (typeof onCountsChange === 'function' && payload.counts && typeof payload.counts === 'object') {
            onCountsChange(payload.counts)
          }
          var total = Number(payload.total)
          setDigests({
            rows: rows,
            total: Number.isFinite(total) ? total : rows.length,
            hasMore: payload.hasMore === true || Boolean(payload.nextCursor),
            nextCursor: payload.nextCursor || null,
            revision: payload.revision || '',
            loading: false,
            loadingMore: false,
            error: '',
          })
        } catch (error) {
          if (digestsSeq.current !== reqId) return
          setDigests(function (prev) { return Object.assign({}, prev, { loading: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }

      async function loadMoreDigests() {
        if (digests.loadingMore || !digests.nextCursor) return
        var reqId = digestsSeq.current + 1
        digestsSeq.current = reqId
        setDigests(function (prev) { return Object.assign({}, prev, { loadingMore: true, error: '' }) })
        try {
          var params = ['view=digests', 'paged=1', 'limit=' + RAW_PAGE_SIZE, 'status=' + digestStatus]
          if (query.trim() !== '') params.push('q=' + encodeURIComponent(query.trim()))
          if (rawSince) params.push('since=' + encodeURIComponent(rawSince))
          if (rawUntil) params.push('until=' + encodeURIComponent(rawUntil))
          if (!rawSince && !rawUntil && rawDays > 0) params.push('days=' + rawDays)
          if (digestScope === 'global') {
            params.push('scope=global')
          } else if (digestScope.indexOf('ws:') === 0 && digestScope.slice(3)) {
            params.push('scope=workspace')
            params.push('scopeKey=' + encodeURIComponent(digestScope.slice(3)))
          } else if (digestScope === 'workspace' && currentKey) {
            params.push('scope=workspace')
            params.push('scopeKey=' + encodeURIComponent(currentKey))
          } else {
            params.push('scope=all')
          }
          params.push('cursor=' + encodeURIComponent(digests.nextCursor))
          params.push('revision=' + encodeURIComponent(digests.revision))
          if (cwd) params.push('cwd=' + encodeURIComponent(cwd))
          var res = await fetch(API + '?' + params.join('&'))
          var payload = await res.json()
          if (digestsSeq.current !== reqId) return
          if (payload && payload.code === 'digest_stale') {
            setDigests(function (prev) { return Object.assign({}, prev, { loadingMore: false }) })
            await loadDigests(true)
            return
          }
          if (!payload || payload.ok !== true) {
            showError(errorTextOf(payload, t))
            setDigests(function (prev) { return Object.assign({}, prev, { loadingMore: false }) })
            return
          }
          var incoming = Array.isArray(payload.rows) ? payload.rows.filter(function (r) { return r && r.status !== 'deleted' }) : []
          setDigests(function (prev) {
            var rows = Array.isArray(prev.rows) ? prev.rows.slice() : []
            var seen = {}
            rows.forEach(function (row) { if (row && row.id) seen[row.id] = true })
            incoming.forEach(function (row) {
              if (!row || !row.id || seen[row.id]) return
              seen[row.id] = true
              rows.push(row)
            })
            var total = Number(payload.total)
            return Object.assign({}, prev, {
              rows: rows,
              total: Number.isFinite(total) ? total : prev.total,
              hasMore: payload.hasMore === true || Boolean(payload.nextCursor),
              nextCursor: payload.nextCursor || null,
              revision: payload.revision || prev.revision,
              loadingMore: false,
            })
          })
        } catch (error) {
          if (digestsSeq.current !== reqId) return
          showError(t('action_failed', { 0: String(error && error.message || error) }))
          setDigests(function (prev) { return Object.assign({}, prev, { loadingMore: false }) })
        }
      }

      function cacheDigestTurns(id, turns, detailRow) {
        if (!id || !Array.isArray(turns)) return
        var order = digestDetailOrderRef.current.filter(function (entry) { return entry !== id })
        order.push(id)
        var evicted = []
        while (order.length > 12) evicted.push(order.shift())
        digestDetailOrderRef.current = order
        digestDetailsRef.current[id] = turns
        if (detailRow && typeof detailRow === 'object') digestDetailRowsRef.current[id] = detailRow
        evicted.forEach(function (entry) {
          delete digestDetailsRef.current[entry]
          delete digestDetailRowsRef.current[entry]
        })
        setDigestDetails(function (prev) {
          var next = Object.assign({}, prev, { [id]: turns })
          evicted.forEach(function (entry) { delete next[entry] })
          return next
        })
        if (detailRow && typeof detailRow === 'object') {
          setDigestDetailRows(function (prev) {
            var next = Object.assign({}, prev, { [id]: detailRow })
            evicted.forEach(function (entry) { delete next[entry] })
            return next
          })
        }
      }

      var digestRows = Array.isArray(digests.rows) ? digests.rows : []
      var selectedDigestBase = digestSelectedId !== null
        ? digestRows.find(function (row) { return row && row.id === digestSelectedId }) ||
          (digestFocusedRow && digestFocusedRow.id === digestSelectedId ? digestFocusedRow : null)
        : digestRows[0] || null
      var cachedDetailRow = selectedDigestBase && digestDetailRows[selectedDigestBase.id] ? digestDetailRows[selectedDigestBase.id] : null
      var selectedDigest = selectedDigestBase && cachedDetailRow
        ? Object.assign({}, selectedDigestBase, cachedDetailRow)
        : (selectedDigestBase && digestFocusedRow && digestFocusedRow.id === selectedDigestBase.id
            ? Object.assign({}, selectedDigestBase, digestFocusedRow)
            : selectedDigestBase)
      var selectedDigestDetailId = selectedDigest
        ? selectedDigest.id
        : (digestSelectedId !== null ? digestSelectedId : '')
      var selectedDigestDetail = selectedDigest || (
        selectedDigestDetailId !== ''
          ? (digestDetailsRef.current[selectedDigestDetailId] ? { id: selectedDigestDetailId } : { id: selectedDigestDetailId })
          : null
      )
      useEffect(function () {
        if (!active || !selectedDigestDetail) {
          setDigestDetailLoading(false)
          setDigestDetailError('')
          return
        }
        if (selectedDigest && Array.isArray(selectedDigest.turnRaws)) {
          cacheDigestTurns(selectedDigest.id, selectedDigest.turnRaws)
          setDigestDetailLoading(false)
          setDigestDetailError('')
          return
        }
        if (Object.prototype.hasOwnProperty.call(digestDetailsRef.current, selectedDigestDetailId)) {
          setDigestDetailLoading(false)
          setDigestDetailError('')
          return
        }
        var seqId = digestDetailSeq.current + 1
        digestDetailSeq.current = seqId
        setDigestDetailLoading(true)
        setDigestDetailError('')
        fetch(API + '?view=digest-detail&id=' + encodeURIComponent(selectedDigestDetailId))
          .then(function (response) { return response.json() })
          .then(function (payload) {
            if (digestDetailSeq.current !== seqId) return
            if (!payload || payload.ok !== true) {
              setDigestDetailLoading(false)
              setDigestDetailError(errorTextOf(payload, t))
              return
            }
            cacheDigestTurns(selectedDigestDetailId, Array.isArray(payload.turnRaws) ? payload.turnRaws : [], payload.row || null)
            if (payload.row) setDigestFocusedRow(payload.row)
            setDigestDetailLoading(false)
          })
          .catch(function () {
            if (digestDetailSeq.current !== seqId) return
            setDigestDetailLoading(false)
            setDigestDetailError(t('error_body'))
          })
      }, [active, digestSelectedId, digests.rows])

      useEffect(function () {
        if (!active) return
        void loadDigests(false)
      }, [active, rawDays, rawSince, rawUntil, digestScope, digestStatus, currentKey])
      useDebouncedSearch(active, query, function () { void loadDigests(true) })

      function updateMuseFrom(payload) {
        if (!payload || !payload.muse) return
        if (typeof setData === 'function') {
          setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
        }
        notifyMindSync({ muse: payload.muse, enabled: enabled })
      }

      async function saveDigestToMemory(row) {
        if (!row || digestBusy) return
        var isProject = isProjectRow(row)
        var target = isProject ? 'workspace' : 'global'
        var rowScopeKey = row && typeof row.scopeKey === 'string' ? row.scopeKey.trim() : ''
        if (isProject && rowScopeKey === '') { showError(t('mind_digest_save_memory_other')); return }
        var summary = String(row.summary || row.taskHint || '').trim()
        if (summary === '') { showError(t('no_match')); return }
        setDigestBusy(true); clearToast()
        try {
          var noteBody = { target: target, text: '- [工程摘要] ' + summary }
          if (isProject) noteBody.scopeKey = rowScopeKey
          var payload = await post(opBody('quick-note', noteBody))
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          updateMuseFrom(payload)
          showToast(t('mind_digest_save_memory_done'))
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
        finally { setDigestBusy(false) }
      }

      function toggleDigestRetired(row) {
        if (!row) return
        return runPostAction({
          busy: digestBusy, setBusy: setDigestBusy, post: post, clearToast: clearToast, showError: showError, t: t,
          body: opBody(digestIsRetired(row) ? 'digest-unretire' : 'digest-retire', { id: row.id }),
          onOk: async function (payload) {
            showToast(digestIsRetired(row) ? t('mind_digest_unretired_done') : t('mind_digest_retired_done'))
            var updated = payload && payload.row ? payload.row : null
            if (!updated) {
              await loadDigests(true)
              return
            }
            var retiredNow = !digestIsRetired(row)
            if (typeof onCountsChange === 'function') {
              onCountsChange(function (prevCounts) {
                var c = Object.assign({}, prevCounts || {})
                if (retiredNow) {
                  if (typeof c.digests === 'number') c.digests = Math.max(0, c.digests - 1)
                  if (typeof c.digestsRetired === 'number') c.digestsRetired = c.digestsRetired + 1
                } else {
                  if (typeof c.digestsRetired === 'number') c.digestsRetired = Math.max(0, c.digestsRetired - 1)
                  if (typeof c.digests === 'number') c.digests = c.digests + 1
                }
                return c
              })
            }
            var leavesCurrentFilter = (digestStatus === 'active' && retiredNow) || (digestStatus === 'retired' && !retiredNow)
            setDigests(function (prev) {
              var rows = Array.isArray(prev.rows) ? prev.rows.slice() : []
              var index = rows.findIndex(function (entry) { return entry && entry.id === row.id })
              if (index < 0) return prev
              if (leavesCurrentFilter) {
                rows.splice(index, 1)
                return Object.assign({}, prev, {
                  rows: rows,
                  total: Math.max(0, Number(prev.total) - 1),
                  revision: payload.revision || prev.revision,
                })
              }
              var nextRow = Object.assign({}, rows[index], updated, {
                retiredAt: retiredNow ? (updated.retiredAt || Date.now()) : null,
                status: retiredNow ? 'retired' : (updated.status === 'retired' ? null : updated.status),
              })
              rows[index] = nextRow
              return Object.assign({}, prev, {
                rows: rows,
                revision: payload.revision || prev.revision,
              })
            })
            if (leavesCurrentFilter) setDigestSelectedId(null)
          },
        })
      }

      function deleteDigest(row) {
        if (!row) return
        return runPostAction({
          busy: digestBusy, setBusy: setDigestBusy, post: post, clearToast: clearToast, showError: showError, t: t,
          body: opBody('digest-delete', { id: row.id }),
          onOk: async function () {
            showToast(t('mind_digest_deleted_done'))
            setDigestSelectedId(null)
            setDigests(function (prev) {
              var rows = (Array.isArray(prev.rows) ? prev.rows : []).filter(function (entry) { return entry && entry.id !== row.id })
              return Object.assign({}, prev, { rows: rows, total: Math.max(0, Number(prev.total) - 1) })
            })
            var wasRetired = digestIsRetired(row)
            if (typeof onCountsChange === 'function') {
              onCountsChange(function (prevCounts) {
                var c = Object.assign({}, prevCounts || {})
                if (wasRetired && typeof c.digestsRetired === 'number') c.digestsRetired = Math.max(0, c.digestsRetired - 1)
                else if (!wasRetired && typeof c.digests === 'number') c.digests = Math.max(0, c.digests - 1)
                return c
              })
            }
            delete digestDetailsRef.current[row.id]
            setDigestDetails(function (prev) {
              var next = Object.assign({}, prev)
              delete next[row.id]
              return next
            })
          },
        })
      }

      function askDeleteDigest(row) {
        if (!row || typeof setConfirmState !== 'function') return
        clearToast()
        setConfirmState({
          title: t('mind_digest_delete_title'),
          text: t('mind_digest_delete_confirm'),
          label: t('raw_delete'),
          danger: true,
          onConfirm: function () { void deleteDigest(row) },
        })
      }

      function renderPage() {
        var rows = Array.isArray(digests.rows) ? digests.rows : []
        var total = digests.total || 0
        var isLoading = digests.loading
        var canLoadMore = digests.hasMore === true || rows.length < total
        var moreLabel = t('raw_load_more', { 0: Math.max(0, total - rows.length) })
        var sel = selectedDigest || selectedDigestDetail

        function onQuotesKeyDown(e) { handleListArrows(e, rows, sel, function (row) { setDigestSelectedId(row.id) }) }

        var leftPane = h('aside', { className: 'soul-raws-pane', 'aria-label': t('muse_tab_raws') },
          head,
          h(VirtualList, {
            items: rows,
            rowHeight: 128,
            className: 'soul-raws-scroll',
            loading: isLoading,
            loadingLabel: t('loading'),
            onKeyDown: onQuotesKeyDown,
            empty: h('div', { className: 'soul-raws-empty' }, query ? t('no_match') : t('mind_digest_empty')),
            renderItem: function (r) {
              var activeItem = sel !== null && sel.id === r.id
              var meta = r.meta && typeof r.meta === 'object' ? r.meta : {}
              var badges = digestBadgesOf(r, meta, t)
              var fileCount = digestFileCount(meta)
              var proj = workspaceDisplayName(muse, isProjectRow(r) ? 'project' : 'person', r.scopeKey, r, t)
              return h('button', { key: r.id, type: 'button', className: 'soul-raws-item soul-digest-item' + (activeItem ? ' active' : ''), 'aria-current': activeItem ? 'true' : undefined, onClick: function () { setDigestSelectedId(r.id) } },
                h('div', { className: 'soul-digest-card' + (activeItem ? ' active' : '') },
                  h('div', { className: 'soul-raws-item-top' },
                    h('span', { className: 'soul-digest-proj', title: proj }, proj),
                    h('span', { className: 'soul-raws-time' }, formatRelative(r.ts, nowMs(), t))),
                  formatDigestCardTitle(r) ? h('div', { className: 'soul-digest-task' }, highlightText(formatDigestCardTitle(r), query)) : null,
                  h('div', { className: 'soul-digest-snippet' }, highlightText(r.summaryDisplay || r.summary || '', query)),
                  (badges.length > 0 || fileCount !== null)
                    ? h('div', { className: 'soul-digest-badges' },
                        badges.map(function (b) { return h('span', { key: b.key, className: 'soul-digest-badge ' + b.tone }, b.label) }),
                        fileCount !== null ? h('span', { className: 'soul-digest-badge' }, t('mind_digest_files_count', { 0: fileCount })) : null)
                    : null))
            },
            footer: canLoadMore
              ? h('button', { type: 'button', className: 'soul-raws-more', disabled: digests.loadingMore === true, onClick: function () { void loadMoreDigests() } }, digests.loadingMore === true ? t('loading') : moreLabel)
              : null,
          }))

        var readerHeader = null
        var readerContent = null
        if (sel !== null) {
          var meta = sel.meta && typeof sel.meta === 'object' ? sel.meta : {}
          var ents = Array.isArray(sel.entities) ? sel.entities : []
          var files = digestFilesOf(meta)
          var fileCount = digestFileCount(meta)
          var badges = digestBadgesOf(sel, meta, t)
          var projLabel = workspaceDisplayName(muse, isProjectRow(sel) ? 'project' : 'person', sel.scopeKey, sel, t)
          var isProjectSel = isProjectRow(sel)
          var canSaveMemory = !isProjectSel || (typeof sel.scopeKey === 'string' && sel.scopeKey.trim() !== '')
          var saveMemoryLabel = isProjectSel ? t('mind_digest_save_memory') : t('mind_digest_save_memory_global')
          var retiredSel = digestIsRetired(sel)
          var actions = [
            h('button', {
              key: 'delete',
              type: 'button',
              className: 'soul-raws-del-btn',
              disabled: digestBusy,
              onClick: function () { setDigestMoreOpen(false); askDeleteDigest(sel) },
            }, iconTrash(), t('raw_delete')),
            h('div', { key: 'more', className: 'soul-tl-dd', ref: digestMoreRef },
              h('button', {
                type: 'button',
                className: 'soul-btn small ghost soul-tl-more-btn soul-digest-more-btn',
                disabled: digestBusy,
                title: t('mind_tl_more_actions'),
                'aria-label': t('mind_tl_more_actions'),
                'aria-haspopup': 'menu',
                'aria-expanded': digestMoreOpen ? 'true' : 'false',
                onClick: function () { setDigestMoreOpen(function (prev) { return !prev }) },
              }, '⋯'),
              digestMoreOpen
                ? h('div', { className: 'soul-tl-dd-menu align-right', role: 'menu', 'aria-label': t('mind_tl_more_actions') },
                    h('button', {
                      key: 'save-mem',
                      type: 'button',
                      role: 'menuitem',
                      className: 'soul-tl-dd-item',
                      disabled: digestBusy || !canSaveMemory,
                      title: canSaveMemory ? saveMemoryLabel : t('mind_digest_save_memory_other'),
                      onClick: function () { setDigestMoreOpen(false); void saveDigestToMemory(sel) },
                    }, h('span', { className: 'soul-tl-dd-item-label' }, saveMemoryLabel)),
                    h('button', {
                      key: 'retire',
                      type: 'button',
                      role: 'menuitem',
                      className: 'soul-tl-dd-item',
                      disabled: digestBusy,
                      onClick: function () { setDigestMoreOpen(false); void toggleDigestRetired(sel) },
                    }, h('span', { className: 'soul-tl-dd-item-label' }, retiredSel ? t('mind_digest_unretire_btn') : t('mind_digest_retire_btn'))))
                : null),
          ]
          readerHeader = h('div', { className: 'soul-raws-reader-head' },
            h('div', { className: 'soul-raws-reader-meta' },
              h('span', { className: 'soul-digest-proj', title: projLabel }, projLabel),
              h('span', { className: 'soul-raws-meta-sep', 'aria-hidden': 'true' }, '·'),
              h('span', { className: 'soul-raws-speaker user' }, t('mind_raw_filter_digests')),
              h('span', { className: 'soul-raws-meta-sep', 'aria-hidden': 'true' }, '·'),
              h('span', { className: 'soul-raws-reader-date' }, formatFullDate(sel.ts)),
              h('span', { className: 'soul-raws-reader-rel' }, formatRelative(sel.ts, nowMs(), t))),
            h('div', { className: 'soul-raws-reader-acts' }, actions))

          var commands = digestCommandsOf(meta)
          var errors = digestErrorsOf(meta)
          var fixPairs = digestFixPairsOf(meta)
          var driftBasenames = Array.isArray(sel.changedFiles)
            ? sel.changedFiles.filter(function (f) { return typeof f === 'string' && f !== '' }).slice(0, 3).map(digestFileBasename)
            : []
          var driftTitle = sel.codeDrifted === true && driftBasenames.length > 0
            ? t('mind_digest_code_drifted_title', { 0: driftBasenames.join(', ') })
            : undefined
          var deliverables = digestDeliverablesOf(meta)
          var selectedTurns = Array.isArray(digestDetails[sel.id])
            ? digestDetails[sel.id]
            : (Array.isArray(sel.turnRaws) ? sel.turnRaws : [])
          var turns = selectedTurns.filter(function (x) { return x && typeof x === 'object' })
          var entityTags = []
          var seenEntityTags = {}
          function addEntityTag(rawName) {
            var name = typeof rawName === 'string' ? rawName.trim() : ''
            if (name === '' || seenEntityTags[name]) return
            seenEntityTags[name] = true
            entityTags.push(name)
          }
          files.forEach(function (file) { addEntityTag(file) })
          ents.forEach(function (ent) {
            addEntityTag(typeof ent === 'string' ? ent : String((ent && (ent.name || ent.normName)) || ''))
          })

          readerContent = h('div', { className: 'soul-raws-reader-body' },
            h('article', { className: 'soul-raws-article' },
              formatDigestCardTitle(sel) ? h('h2', { className: 'soul-digest-task' }, highlightText(formatDigestCardTitle(sel), query)) : null,
              h('div', { className: 'soul-raws-fulltext' }, highlightText(sel.summaryDisplay || sel.summary || '', query)),
              badges.length > 0 || fileCount !== null || sel.codeDrifted === true
                ? h('div', { className: 'soul-digest-badges' },
                    badges.map(function (b) { return h('span', { key: b.key, className: 'soul-digest-badge ' + b.tone }, b.label) }),
                    fileCount !== null ? h('span', { className: 'soul-digest-badge' }, t('mind_digest_files_count', { 0: fileCount })) : null,
                    sel.codeDrifted === true ? h('span', { className: 'soul-digest-badge warn', title: driftTitle }, t('mind_digest_badge_code_drifted')) : null)
                : null,
              commands.length > 0
                ? h('section', { className: 'soul-digest-section' },
                    h('h3', { className: 'soul-digest-section-title' }, t('mind_digest_commands_title')),
                    commands.map(function (c, ci) {
                      var ok = c.ok === true || (c.ok === undefined && c.exitCode === 0)
                      var fail = c.ok === false || (typeof c.exitCode === 'number' && c.exitCode !== 0)
                      var rawCmd = String(c.cmd || c.command || c.name || '')
                      var shownCmd = String(c.displayCmd || rawCmd)
                      var desc = typeof c.description === 'string' ? c.description.trim() : ''
                      var cmdLabel = desc !== '' && shownCmd !== '' && desc !== shownCmd
                        ? (desc + ' · ' + shownCmd)
                        : (desc || shownCmd)
                      return h('div', { key: 'cmd-' + ci, className: 'soul-digest-cmd-row' },
                        h('span', { className: ok ? 'soul-digest-cmd-ok' : (fail ? 'soul-digest-cmd-fail' : 'soul-digest-cmd-ok') }, ok ? '✓' : (fail ? '✗' : '·')),
                        h('span', { title: rawCmd && rawCmd !== cmdLabel ? rawCmd : undefined }, cmdLabel))
                    }))
                : null,
              fixPairs.length > 0
                ? h('section', { className: 'soul-digest-section' },
                    h('h3', { className: 'soul-digest-section-title' }, t('mind_digest_fix_pairs_title')),
                    fixPairs.slice(0, 3).map(function (fp, fi) {
                      var errShort = digestClipChars(fp.error, 40)
                      var cmdShort = digestClipChars(fp.fixCmd, 60)
                      var filesShort = fp.files.map(digestFileBasename).slice(0, 2).join('、')
                      var label = cmdShort !== ''
                        ? errShort + ' → ' + cmdShort + (filesShort !== '' ? ' (' + filesShort + ')' : '')
                        : errShort + ' → ' + t('mind_digest_fix_pair_files', { 0: filesShort })
                      var fullTip = [fp.error]
                      if (fp.fixCmd !== '') fullTip.push(fp.fixCmd)
                      if (fp.files.length > 0) fullTip.push(fp.files.join(', '))
                      return h('div', { key: 'fix-' + fi, className: 'soul-digest-cmd-row' },
                        h('span', { className: 'soul-digest-cmd-ok' }, '✓'),
                        h('span', { title: fullTip.join('\n') }, label))
                    }))
                : null,
              errors.length > 0 && !(sel.status === 'fixed' && fixPairs.length > 0)
                ? h('section', { className: 'soul-digest-section' },
                    h('h3', { className: 'soul-digest-section-title' }, t('mind_digest_errors_title')),
                    errors.slice(0, 6).map(function (e, ei) { return h('div', { key: 'err-' + ei, className: 'soul-digest-err-box' }, e) }))
                : null,
              deliverables.length > 0
                ? h('section', { className: 'soul-digest-section' },
                    h('h3', { className: 'soul-digest-section-title' }, t('mind_digest_deliverables_title')),
                    h('div', { className: 'soul-digest-ents' },
                      deliverables.map(function (d, di) { return h('span', { key: 'dl-' + di, className: 'soul-digest-badge' }, d) })))
                : null,
              entityTags.length > 0
                ? h('section', { className: 'soul-tl-sec' },
                    h('h3', { className: 'soul-tl-sec-title' }, t('mind_digest_entities')),
                    h('div', { className: 'soul-digest-ents' },
                      entityTags.map(function (name, idx) {
                        return h('button', { key: 'entity-' + idx, type: 'button', className: 'soul-ent-btn', title: t('mind_digest_search_entity'), onClick: function () { onPickEntity(name) } }, name)
                      })))
                : null,
              digestDetailLoading
                ? h('div', { className: 'soul-form-note' }, t('loading'))
                : null,
              digestDetailError
                ? h('div', { className: 'soul-form-update-note' }, digestDetailError)
                : null,
              turns.length > 0
                ? h('section', { className: 'soul-digest-section soul-digest-turns-sec' },
                    h('div', { className: 'soul-tl-sec' },
                      h('h3', { className: 'soul-tl-sec-title' }, t('mind_digest_turns_title')),
                      h('div', { className: 'soul-form-note' }, t('mind_digest_turns_hint'))),
                    h('div', { className: 'soul-digest-turns' },
                      turns.slice(0, 6).map(function (turn, ti) {
                        var full = String(turn.text || '')
                        var preview = full.length > 420 ? full.slice(0, 420) + '…' : full
                        return h(QuotePreviewCard, {
                          key: 'turn-' + (turn.id || ti),
                          role: turn.role,
                          text: full,
                          previewText: preview,
                          expandable: false,
                          onOpen: function () { if (typeof onOpenRaw === 'function') onOpenRaw(turn) },
                          t: t,
                          keyPrefix: 'digest-turn-' + (turn.id || ti),
                        })
                      })))
                : null))
        } else {
          readerContent = h('div', { className: 'soul-raws-empty-reader' }, t('mind_digest_empty_pick'))
        }

        return h('div', { className: 'soul-raws-split' },
          leftPane,
          h('section', { className: 'soul-raws-reader', 'aria-label': t('raw_detail_title') }, readerHeader, null, readerContent))
      }
      return h('div', { style: { display: 'contents' } }, renderPage())
    }

    function RawsView(props) {
      var active = props.active === true
      var hidden = props.hidden === true
      var t = props.t
      var cwd = props.cwd
      var data = props.data
      var setData = props.setData
      var enabled = props.enabled
      var post = props.post
      var showToast = props.showToast
      var showError = props.showError
      var clearToast = props.clearToast
      var setConfirmState = props.setConfirmState
      var bumpDocs = props.bumpDocs
      var intent = props.intent
      var onIntentConsumed = props.onIntentConsumed
      var rawsEpoch = props.rawsEpoch
      var onJumpRaw = props.onJumpRaw
      var navigate = props.navigate
      var trashBusy = props.trashBusy
      var openTrashModal = props.openTrashModal
      var trashActionEpoch = props.trashActionEpoch
      var nowMs = props.nowMs
      var settingsBroken = props.settingsBroken
      var [trashSelectMode, setTrashSelectMode] = useState(false)
      var [trashSelectedIds, setTrashSelectedIds] = useState([])
      // Navigation intents from other views (workbench target, timeline jump).
      useEffect(function () {
        if (!intent) return
        if (intent.rawRole === 'digests' || intent.digestId) {
          setRawRole('digests')
          setRawStatus('active')
          setDigestFocusId(intent.digestId || null)
          if (typeof intent.digestQuery === 'string') setQuery(intent.digestQuery)
          else if (intent.clearQuery) setQuery('')
          setRawSearchMode('exact')
          onIntentConsumed(intent.seq)
          return
        }
        if (intent.rawCleanup === true) {
          setRawRole('all')
          setRawStatus('active')
          setQuery('')
          setRawSearchMode('exact')
          setRawSelectedId(null)
          setRawDetail(null)
          onIntentConsumed(intent.seq)
          void askCleanup()
          return
        }
        if (intent.rawRole === 'retired' || intent.rawRole === 'deleted') {
          setRawRole('all')
          setRawStatus(intent.rawRole)
          setShowStatusTabs(false)
          setQuery('')
          setRawSearchMode('exact')
          setRawSelectedId(null)
          setRawDetail(null)
          onIntentConsumed(intent.seq)
          return
        }
        if (!intent.rawId) return
        setRawRole('all')
        setRawStatus('active')
        if (intent.clearQuery) setQuery('')
        setRawSearchMode('exact')
        setRawSelectedId(intent.rawId)
        setRawFocusId(intent.rawId)
        setDigestFocusId(null)
        onIntentConsumed(intent.seq)
      }, [intent && intent.seq])
      var [query, setQuery] = useState('')
      var rawsSeq = useRef(0)
      var rawDetailSeq = useRef(0)
      var rawDetailCache = useRef({})
      var prevRawsEpochRef = useRef(rawsEpoch)
      var rawDetailOrder = useRef([])
      var [raws, setRaws] = useState({ rows: [], total: 0, hasMore: false, nextCursor: null, nextOffset: null, revision: '', approximateTotal: false, paginationMode: 'cursor', counts: { user: 0, all: 0, retired: 0, deleted: 0 }, loading: false, loadingMore: false, error: '' })
      var [rawRole, setRawRoleState] = useState(function () { return readPref('dsh_memora_raw_role', 'all') === 'user' ? 'user' : 'all' })
      var [rawStatus, setRawStatus] = useState('active')
      var [rawDays, setRawDays] = useState(0)
      var [rawSince, setRawSince] = useState('')
      var [rawUntil, setRawUntil] = useState('')
      var [calView, setCalView] = useState(function () {
        var d = new Date(nowMs())
        return { year: d.getFullYear(), month: d.getMonth() }
      })
      var [rawContextState, setRawContextState] = useState(null)
      var [expandedCtxIds, setExpandedCtxIds] = useState({})
      var [digestScope, setDigestScope] = useState('all')
      var [openRawMenu, setOpenRawMenu] = useState(null)
      var [showStatusTabs, setShowStatusTabs] = useState(false)
      var rawMuseNow = (data && data.muse) || {}
      var rawWsNow = rawMuseNow.workspaceMemory || null
      var rawCurrentKey = rawWsNow && typeof rawWsNow.scopeKey === 'string' ? rawWsNow.scopeKey : ''
      var rawFilterRowRef = useRef(null)
      var rawDetailMoreRef = useRef(null)

      // Close the header filter / status / detail overflow dropdown on outside mousedown / Escape, like the timeline's.
      useEffect(function () {
        if (openRawMenu === null && !showStatusTabs) return undefined
        function onDocDown(e) {
          var root = rawFilterRowRef.current
          if (root && e && e.target && typeof root.contains === 'function' && root.contains(e.target)) return
          var moreRoot = rawDetailMoreRef.current
          if (moreRoot && e && e.target && typeof moreRoot.contains === 'function' && moreRoot.contains(e.target)) return
          setOpenRawMenu(null)
          setShowStatusTabs(false)
        }
        function onDocKey(e) {
          if (e && e.key === 'Escape') {
            setOpenRawMenu(null)
            setShowStatusTabs(false)
          }
        }
        if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
          document.addEventListener('mousedown', onDocDown)
          document.addEventListener('keydown', onDocKey)
          return function () {
            if (typeof document.removeEventListener === 'function') {
              document.removeEventListener('mousedown', onDocDown)
              document.removeEventListener('keydown', onDocKey)
            }
          }
        }
        return undefined
      }, [openRawMenu, showStatusTabs])
      var [rawSearchMode, setRawSearchMode] = useState('exact')
      var [rawPage, setRawPage] = useState(RAW_PAGE_SIZE)
      var [rawConfirm, setRawConfirm] = useState(null)
      var [rawCleanupState, setRawCleanupState] = useState(null)
      var rawCleanupSeq = useRef(0)
      var rawCleanupDialogRef = useRef(null)
      useDialogFocus(Boolean(rawCleanupState && rawCleanupState.loading !== true && rawCleanupState.preview && (Number(rawCleanupState.preview.total) || 0) > 0), rawCleanupDialogRef)
      var [rawBusy, setRawBusy] = useState(false)
      var [rawSelectedId, setRawSelectedId] = useState(null)
      var [expandedRawId, setExpandedRawId] = useState(null)
      var [rawDetail, setRawDetail] = useState(null)
      var [rawFocusId, setRawFocusId] = useState(null)
      var [digestFocusId, setDigestFocusId] = useState(null)
      var [promoteState, setPromoteState] = useState(null)
      var promoteDialogRef = useRef(null)

      function setRawRole(value) {
        setRawRoleState(value)
        if (value === 'all' || value === 'user') writePref('dsh_memora_raw_role', value)
      }

      function cacheRawDetail(row, detail) {
        if (!row || !row.id || !detail || typeof detail !== 'object') return null
        var normalized = Object.assign({}, detail, { id: row.id, loading: false })
        var order = rawDetailOrder.current.filter(function (entry) { return entry !== row.id })
        order.push(row.id)
        var evicted = []
        while (order.length > 16) evicted.push(order.shift())
        rawDetailOrder.current = order
        rawDetailCache.current[row.id] = normalized
        evicted.forEach(function (entry) { delete rawDetailCache.current[entry] })
        return normalized
      }

      async function loadRawDetail(row, force) {
        if (!row || !row.id) {
          setRawDetail(null)
          return
        }
        var seqId = rawDetailSeq.current + 1
        rawDetailSeq.current = seqId
        var cached = force === true ? null : rawDetailCache.current[row.id]
        if (cached) {
          setRawDetail(cached)
          return
        }
        if (typeof row.text === 'string') {
          var inlineDetail = cacheRawDetail(row, row)
          setRawDetail(inlineDetail)
          return
        }
        setRawDetail({ id: row.id, loading: true })
        try {
          var params = ['view=raw-detail', 'id=' + encodeURIComponent(row.id)]
          if (query.trim() !== '') params.push('q=' + encodeURIComponent(query.trim()))
          var response = await fetch(API + '?' + params.join('&'))
          var payload = await response.json()
          if (rawDetailSeq.current !== seqId) return
          if (!payload || payload.ok !== true || !payload.row) {
            setRawDetail({ id: row.id, loading: false, error: errorTextOf(payload, t) })
            return
          }
          setRawDetail(cacheRawDetail(row, payload.row))
        } catch (error) {
          if (rawDetailSeq.current !== seqId) return
          setRawDetail({ id: row.id, loading: false, error: t('action_failed', { 0: String(error && error.message || error) }) })
        }
      }

      async function toggleRawContext(rawId) {
        if (!rawId) return
        if (rawContextState && rawContextState.id === rawId && rawContextState.open === true) {
          setRawContextState(function (prev) { return prev ? Object.assign({}, prev, { open: false }) : null })
          return
        }
        if (rawContextState && rawContextState.id === rawId && !rawContextState.loading && !rawContextState.error) {
          setRawContextState(function (prev) { return prev ? Object.assign({}, prev, { open: true }) : null })
          return
        }
        setRawContextState({ id: rawId, open: true, loading: true, before: [], after: [], error: '' })
        try {
          var response = await fetch(API + '?view=raw-context&id=' + encodeURIComponent(rawId) + '&depth=2')
          var payload = await response.json()
          if (!payload || payload.ok !== true) {
            setRawContextState({ id: rawId, open: true, loading: false, before: [], after: [], error: errorTextOf(payload, t) })
            return
          }
          setRawContextState({
            id: rawId,
            open: true,
            loading: false,
            before: Array.isArray(payload.before) ? payload.before : [],
            after: Array.isArray(payload.after) ? payload.after : [],
            error: '',
          })
        } catch (error) {
          setRawContextState({ id: rawId, open: true, loading: false, before: [], after: [], error: t('action_failed', { 0: String((error && error.message) || error) }) })
        }
      }
      async function loadRaws(silent, options) {
        var opts = options || {}
        var append = opts.append === true
        var request = rawsSeq.current + 1
        rawsSeq.current = request
        if (append) setRaws(function (prev) { return Object.assign({}, prev, { loadingMore: true, error: '' }) })
        else {
          rawDetailSeq.current += 1
          setRaws(function (prev) {
            return Object.assign({}, prev, {
              loading: !silent ? true : prev.loading,
              nextCursor: null,
              nextOffset: null,
              revision: '',
              error: '',
            })
          })
        }
        try {
          var queryText = query.trim()
          var limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 200) : RAW_PAGE_SIZE
          var params = ['raws=1', 'paged=1', 'compact=1', 'limit=' + limit, 'role=' + encodeURIComponent(rawRole)]
          if (rawStatus === 'retired') params.push('status=retired')
          else if (rawStatus === 'deleted') params.push('status=deleted')
          if (queryText !== '') {
            params.push('q=' + encodeURIComponent(queryText))
            params.push('mode=' + encodeURIComponent(rawSearchMode))
          }
          if (rawSince || rawUntil) {
            if (rawSince) params.push('since=' + encodeURIComponent(rawSince))
            if (rawUntil) params.push('until=' + encodeURIComponent(rawUntil))
          } else if (rawDays > 0) {
            params.push('days=' + rawDays)
          }
          if (digestScope === 'global') {
            params.push('scope=global')
          } else if (digestScope.indexOf('ws:') === 0 && digestScope.slice(3)) {
            params.push('scope=workspace')
            params.push('scopeKey=' + encodeURIComponent(digestScope.slice(3)))
          }
          if (rawFocusId) params.push('id=' + encodeURIComponent(rawFocusId))
          if (append) {
            if (opts.cursor) {
              params.push('cursor=' + encodeURIComponent(opts.cursor))
              if (opts.revision) params.push('revision=' + encodeURIComponent(opts.revision))
            } else if (Number.isInteger(opts.offset) && opts.offset > 0) {
              params.push('offset=' + opts.offset)
            }
          } else {
            params.push('includeDetail=1')
            var detailId = opts.focusId || rawSelectedId
            if (detailId) params.push('detailId=' + encodeURIComponent(detailId))
          }
          var response = await fetch(API + '?' + params.join('&'))
          var payload = await response.json()
          if (rawsSeq.current !== request) return
          if (append && payload && payload.code === 'raw_stale') {
            setRaws(function (prev) { return Object.assign({}, prev, { loadingMore: false }) })
            await loadRaws(true, { focusId: rawSelectedId })
            return
          }
          if (!payload || payload.ok !== true) {
            var message = errorTextOf(payload, t)
            if (append) showError(message)
            setRaws(function (prev) {
              if (append) return Object.assign({}, prev, { loading: false, loadingMore: false, error: message })
              return Object.assign({}, prev, { rows: [], total: 0, hasMore: false, nextCursor: null, nextOffset: null, loading: false, loadingMore: false, error: message })
            })
            return
          }
          var incoming = Array.isArray(payload.raws) ? payload.raws : []
          if (!append && payload.detail) {
            var detailRow = incoming.find(function (row) { return row && row.id === payload.detail.id })
            if (detailRow) setRawDetail(cacheRawDetail(detailRow, payload.detail))
          } else if (!append && (incoming.length === 0 || (rawStatus === 'deleted' && rawDetail && !incoming.find(function (row) { return row && row.id === rawDetail.id })))) {
            setRawDetail(null)
          }
          setRaws(function (prev) {
            var rows = incoming.slice()
            if (append) {
              rows = Array.isArray(prev.rows) ? prev.rows.slice() : []
              var priorSeen = {}
              rows.forEach(function (row) { if (row && row.id) priorSeen[row.id] = true })
              incoming.forEach(function (row) {
                if (!row || !row.id || priorSeen[row.id]) return
                priorSeen[row.id] = true
                rows.push(row)
              })
            }
            var total = Number(payload.total)
            if (!Number.isFinite(total)) total = append ? Number(prev.total) || 0 : rows.length
            var hasMore = payload.hasMore === true || Boolean(payload.nextCursor)
            var nextOffset = Number.isInteger(payload.nextOffset) ? payload.nextOffset : (hasMore ? rows.length : null)
            return {
              rows: rows,
              total: total,
              hasMore: hasMore,
              nextCursor: payload.nextCursor || null,
              nextOffset: nextOffset,
              revision: payload.revision || (append ? prev.revision : ''),
              approximateTotal: payload.approximateTotal === true,
              paginationMode: payload.paginationMode || (payload.approximateTotal === true ? 'pool' : 'cursor'),
              counts: payload.counts || { user: 0, all: 0, retired: 0, deleted: 0 },
              loading: false,
              loadingMore: false,
              error: '',
            }
          })
        } catch (error) {
          if (rawsSeq.current !== request) return
          var catchMessage = t('action_failed', { 0: String(error && error.message || error) })
          if (append) showError(catchMessage)
          setRaws(function (prev) {
            if (append) return Object.assign({}, prev, { loading: false, loadingMore: false, error: catchMessage })
            return Object.assign({}, prev, { rows: [], total: 0, hasMore: false, nextCursor: null, nextOffset: null, loading: false, loadingMore: false, error: catchMessage })
          })
        }
      }
      useEffect(function () {
        if (!active || rawRole === 'digests') return
        void loadRaws(false, { focusId: rawSelectedId })
      }, [active, rawRole, rawStatus, rawDays, digestScope, rawSearchMode, rawSince, rawUntil, rawsEpoch, rawFocusId])

      useDebouncedSearch(active && rawRole !== 'digests', query, function () { void loadRaws(true, {}) })
      useEffect(function () {
        setTrashSelectMode(false)
        setTrashSelectedIds([])
      }, [active, rawStatus, rawRole, query, rawDays, digestScope, rawSince, rawUntil, rawsEpoch, trashActionEpoch])
      useEffect(function () {
        if (trashActionEpoch > 0) setRawDetail(null)
      }, [trashActionEpoch])
      function toggleTrashSelected(id) {
        if (!id) return
        setTrashSelectedIds(function (prev) {
          if (prev.indexOf(id) >= 0) return prev.filter(function (x) { return x !== id })
          return prev.concat([id])
        })
      }
      function restoreTrashBatch(ids) {
        if (!ids || ids.length === 0 || trashBusy || rawBusy) return
        return runPostAction({
          busy: rawBusy, setBusy: setRawBusy, post: post, body: { op: 'restore-raw', ids: ids.slice() }, clearToast: clearToast, showError: showError, t: t,
          onOk: async function (payload) {
            var restored = Number(payload && payload.restored !== undefined ? payload.restored : ids.length)
            showToast(t('trash_restored_batch', { 0: restored }))
            setTrashSelectMode(false)
            setTrashSelectedIds([])
            rawDetailCache.current = {}
            rawDetailOrder.current = []
            setRawDetail(null)
            setRawFocusId(null)
            await loadRaws(true)
            if (typeof props.load === 'function') void props.load(true)
          },
        })
      }
      var rawRows = Array.isArray(raws.rows) ? raws.rows : []
      var rawVisibleRows = rawRows
      var selectedRaw = rawSelectedId !== null
        ? rawVisibleRows.find(function (row) { return row && row.id === rawSelectedId }) || rawVisibleRows[0] || null
        : rawVisibleRows[0] || null
      var selectedRawKey = selectedRaw ? selectedRaw.id : ''
      useEffect(function () {
        var epochChanged = prevRawsEpochRef.current !== rawsEpoch
        if (epochChanged) {
          prevRawsEpochRef.current = rawsEpoch
          rawDetailCache.current = {}
          rawDetailOrder.current = []
          rawDetailSeq.current += 1
        }
        if (!active || !selectedRaw) return
        void loadRawDetail(selectedRaw, epochChanged)
      }, [active, selectedRawKey, rawsEpoch])
      function askDeleteRaw(entry) { clearToast(); void deleteRawNow(entry) }
      async function deleteRawNow(entry) {
        if (!entry || rawBusy) return
        setRawBusy(true)
        try {
          var payload = await post({ op: 'forget-raw', id: entry.id })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          var handle = payload.undo && typeof payload.undo.handle === 'string' ? payload.undo.handle : ''
          if (handle === '') showToast(t('raw_delete_plain'))
          else showToast(t('raw_delete_ok'), { undo: { handle: handle } })
          setRawFocusId(null)
          await loadRaws(true)
        } catch (error) {
          showError(t('action_failed', { 0: String(error && error.message || error) }))
        } finally {
          setRawBusy(false)
        }
      }
      function restoreRaw(id) {
        return runPostAction({
          post: post, body: { op: 'restore-raw', id: id }, clearToast: clearToast, showError: showError, t: t,
          onOk: async function () { showToast(t('raw_restored')); setRawFocusId(null); await loadRaws(true) },
        })
      }
      function runCleanup() {
        return runPostAction({
          busy: rawBusy, setBusy: setRawBusy, post: post, body: { op: 'cleanup-raws' }, clearToast: clearToast, showError: showError, t: t,
          onOk: async function (payload) {
            var cleanedTotal = Number(payload.removed !== undefined ? payload.removed : (payload.cleaned || 0))
            var hasBreakdown = payload.noiseRemoved !== undefined || payload.expiredRemoved !== undefined || payload.rawsCleaned !== undefined || payload.digestsCleaned !== undefined
            if (hasBreakdown) {
              var noiseCount = Number(payload.noiseRemoved !== undefined ? payload.noiseRemoved : (payload.rawsCleaned || 0)) + Number(payload.digestsCleaned || 0)
              var expiredCount = Number(payload.expiredRemoved || 0)
              showToast(t('raw_cleanup_done_detail', { 0: cleanedTotal, 1: noiseCount, 2: expiredCount }))
            } else {
              showToast(t('raw_cleanup_done', { 0: cleanedTotal }))
            }
            setRawFocusId(null)
            await loadRaws(true)
          },
        })
      }
      async function askCleanup() {
        clearToast()
        var seq = rawCleanupSeq.current + 1
        rawCleanupSeq.current = seq
        setRawCleanupState({ loading: true })
        try {
          var payload = await post(opBody('cleanup-raws', { dryRun: true }))
          if (rawCleanupSeq.current !== seq) return
          if (!payload || payload.ok !== true) {
            setRawCleanupState(null)
            showError(errorTextOf(payload, t))
            return
          }
          if ((Number(payload.total) || 0) <= 0) {
            setRawCleanupState(null)
            showToast(t('raw_cleanup_preview_empty'))
            return
          }
          setRawCleanupState({ loading: false, preview: payload, error: '' })
        } catch (error) {
          if (rawCleanupSeq.current !== seq) return
          setRawCleanupState(null)
          showError(t('action_failed', { 0: String((error && error.message) || error) }))
        }
      }
      function cancelCleanup() {
        rawCleanupSeq.current += 1
        setRawCleanupState(null)
      }
      function confirmCleanup() {
        var st = rawCleanupState
        if (!st || st.loading === true || !st.preview || Number(st.preview.total) <= 0) return
        rawCleanupSeq.current += 1
        setRawCleanupState(null)
        return runCleanup()
      }
      function setRawRetired(id, retire) {
        if (!id) return
        return runPostAction({
          busy: rawBusy, setBusy: setRawBusy, post: post, clearToast: clearToast, showError: showError, t: t,
          body: opBody(retire ? 'retire-raw' : 'unretire-raw', { id: id }),
          onOk: async function () { showToast(t(retire ? 'raw_retire_done' : 'raw_unretire_done')); setRawFocusId(null); await loadRaws(true) },
        })
      }
      function retireRaw(id) { return setRawRetired(id, true) }
      function unretireRaw(id) { return setRawRetired(id, false) }
      function openPromoteModal(raw) {
        if (!raw) return
        clearToast()
        setPromoteState({
          open: true,
          raw: raw,
          target: 'global',
          topic: '',
          topicScope: 'global',
          subject: todayStamp(),
          predicate: '长期结论',
          busy: false,
          error: '',
        })
      }
      function closePromoteModal() {
        setPromoteState(function (prev) { return prev === null ? null : Object.assign({}, prev, { open: false }) })
      }
      function updatePromote(patch) {
        setPromoteState(function (prev) { return prev === null ? null : Object.assign({}, prev, patch) })
      }
      async function submitPromote() {
        if (!promoteState || promoteState.busy) return
        var st = promoteState
        var raw = st.raw || {}
        var muse = (data && data.muse) || {}
        var ws = muse.workspaceMemory || null
        var currentKey = ws && typeof ws.scopeKey === 'string' ? ws.scopeKey : ''
        var target = st.target || 'global'
        var body = { rawId: raw.id, target: target }
        if (target === 'topic') {
          var topicName = String(st.topic || '').trim()
          if (topicName === '') { updatePromote({ error: t('raw_promote_need_topic') }); return }
          body.topic = topicName
          body.scope = st.topicScope === 'workspace' && currentKey ? 'workspace' : 'global'
          if (body.scope === 'workspace') body.scopeKey = currentKey
          if (body.scope === 'workspace') {
            // The backend treats target=workspace + topic as a project topic shard.
            body.target = 'workspace'
          }
        } else if (target === 'workspace') {
          if (!currentKey) { updatePromote({ error: t('raw_promote_need_workspace') }); return }
          body.scope = 'workspace'
          body.scopeKey = currentKey
        } else if (target === 'timeline') {
          body.subject = String(st.subject || '').trim() || todayStamp()
          body.predicate = String(st.predicate || '').trim() || '长期结论'
          if (raw.scopeKind === 'project') {
            body.scopeKind = 'project'
            body.scopeKey = raw.scopeKey || currentKey || ''
          } else {
            body.scopeKind = 'person'
          }
        }
        updatePromote({ busy: true, error: '' })
        clearToast()
        try {
          var payload = await post(opBody('promote-raw', body))
          if (!payload || payload.ok !== true) { updatePromote({ busy: false, error: errorTextOf(payload, t) }); return }
          setPromoteState(null)
          showToast(target === 'timeline' ? t('raw_promote_done_timeline') : t('raw_promote_done'))
          if (payload.muse && typeof setData === 'function') {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
          }
          if (typeof bumpDocs === 'function') bumpDocs()
          setRawFocusId(null)
          await loadRaws(true)
        } catch (error) {
          updatePromote({ busy: false, error: t('action_failed', { 0: String(error && error.message || error) }) })
        }
      }
      function matchKindLabel(kind) {
        if (kind === 'hybrid') return t('mind_raw_match_hybrid')
        if (kind === 'semantic') return t('mind_raw_match_semantic')
        if (kind === 'keyword') return t('mind_raw_match_keyword')
        return ''
      }
      function renderPage() {
        var counts = raws.counts || { user: 0, all: 0, retired: 0, deleted: 0 }
        var role = rawRole
        var isDigests = role === 'digests'
        var isTrash = !isDigests && rawStatus === 'deleted'
        var isRetired = rawStatus === 'retired'
        var primaryRoleTabs = [
          { value: 'all', label: t('mind_raw_filter_all'), count: counts.all || 0 },
          { value: 'user', label: t('mind_raw_filter_user'), count: counts.user || 0 },
          { value: 'digests', label: t('mind_raw_filter_digests'), count: typeof counts.digests === 'number' ? counts.digests : undefined },
        ]
        var statusRoleTabs = isDigests
          ? [
              { value: 'active', label: t('mind_raw_filter_active') },
              { value: 'retired', label: t('mind_raw_filter_retired'), count: typeof counts.digestsRetired === 'number' ? counts.digestsRetired : undefined },
            ]
          : [
              { value: 'active', label: t('mind_raw_filter_active') },
              { value: 'retired', label: t('mind_raw_filter_retired'), count: counts.retired || 0 },
              { value: 'deleted', label: t('mind_raw_filter_trash'), count: counts.deleted || 0 },
            ]
        var roleLabels = {
          all: t('mind_raw_filter_all'),
          user: t('mind_raw_filter_user'),
          digests: t('mind_raw_filter_digests'),
        }
        var searchPlaceholder = isDigests
          ? t('mind_raw_search_placeholder_digest')
          : isTrash
            ? t('raw_search_placeholder_trash')
            : isRetired
              ? t('raw_search_placeholder_retired')
              : t('raw_search_placeholder_scope', { 0: roleLabels[role] || t('mind_raw_filter_all') })
        var statusFilterLabel = isTrash
          ? t('mind_raw_filter_trash')
          : isRetired
            ? t('mind_raw_filter_retired')
            : t('mind_raw_status_filter')
        function switchRawRole(value) {
          setRawConfirm(null)
          setOpenRawMenu(null)
          setRawSelectedId(null)
          setRawDetail(null)
          setRawFocusId(null)
          setDigestFocusId(null)
          if ((value === 'digests') !== (rawRole === 'digests')) setRawStatus('active')
          setRawRole(value)
          setShowStatusTabs(false)
        }
        function switchRawStatus(value) {
          setRawConfirm(null)
          setOpenRawMenu(null)
          setRawSelectedId(null)
          setRawDetail(null)
          setRawFocusId(null)
          setDigestFocusId(null)
          var nextStatus = value === 'retired' || (value === 'deleted' && !isDigests) ? value : 'active'
          setRawStatus(nextStatus)
          setShowStatusTabs(false)
        }
        function renderRoleTab(it, secondary) {
          var active = secondary ? rawStatus === it.value : role === it.value
          var cls = secondary
            ? 'soul-raws-status-tab' + (active ? ' active' : '')
            : 'soul-raws-tab' + (active ? ' active' : '')
          return h('button', {
            key: (secondary ? 'raw-status-' : 'raw-tab-') + it.value,
            type: 'button',
            role: secondary ? 'option' : 'tab',
            'aria-selected': active ? 'true' : 'false',
            className: cls,
            onClick: function () { if (secondary) switchRawStatus(it.value); else switchRawRole(it.value) },
          },
            h('span', null, it.label),
            it.count !== undefined && it.count !== null ? h('span', { className: 'soul-seg-count' }, String(it.count)) : null)
        }
        var searchActive = query.trim() !== ''
        var searchModeItems = [
          { value: 'exact', label: t('mind_raw_mode_exact') },
          { value: 'hybrid', label: t('mind_raw_mode_hybrid') },
        ]
        // Compact dropdown shared by the time window, the digest project scope, and the status list.
        function renderRawDropdown(key, ariaLabel, title, options, onPick, extra) {
          var opts = extra || {}
          var open = openRawMenu === key
          var selected = options.filter(function (op) { return op.selected })[0] || options[0]
          var triggerLabel = opts.labelOverride || (selected ? selected.label : '')
          var triggerTitle = opts.titleOverride || title
          var triggerCls = 'soul-tl-dd-trigger soul-raws-dd-trigger ' + key + '-trigger' + (opts.active ? ' active' : '')
          var menuCls = 'soul-tl-dd-menu soul-raws-dd-menu' + (opts.menuClass ? ' ' + opts.menuClass : '')
          return h('div', { className: 'soul-tl-dd soul-raws-dd', key: 'dd-' + key },
            h('button', {
              type: 'button',
              className: triggerCls,
              'aria-haspopup': 'listbox',
              'aria-expanded': open ? 'true' : 'false',
              'aria-label': ariaLabel,
              title: triggerTitle,
              onClick: function () { setOpenRawMenu(function (prev) { return prev === key ? null : key }) },
            },
              h('span', { className: 'soul-tl-dd-value' }, triggerLabel),
              h('span', { className: 'soul-tl-dd-arrow' + (open ? ' open' : '') }, iconChevronDown())),
            open
              ? h('div', { className: menuCls, role: 'listbox', 'aria-label': ariaLabel },
                  (function () {
                    var nodes = []
                    options.forEach(function (op) {
                      if (op.sepBefore) nodes.push(h('div', { key: key + '-sep-' + op.value, className: 'soul-tl-dd-sep', 'aria-hidden': 'true' }))
                      nodes.push(h('button', {
                        key: key + '-' + op.value,
                        type: 'button',
                        role: 'option',
                        'aria-selected': op.selected ? 'true' : 'false',
                        disabled: op.disabled === true,
                        title: op.label,
                        className: 'soul-tl-dd-item soul-raws-dd-item ' + key + '-option' + (op.selected ? ' active' : ''),
                        onClick: function () {
                          if (op.disabled === true) return
                          onPick(op.value)
                          setOpenRawMenu(null)
                        },
                      },
                        op.selected ? h('span', { className: 'soul-tl-dd-check' }, iconCheck()) : h('span', { className: 'soul-tl-dd-check', 'aria-hidden': 'true' }),
                        h('span', { className: 'soul-tl-dd-item-label' }, op.label)))
                    })
                    return nodes
                  })(),
                  opts.footer || null)
              : null)
        }
        var hasCustomDates = Boolean(rawSince || rawUntil)
        var customRangeLabel = hasCustomDates ? formatShortDateRange(rawSince, rawUntil, nowMs) : ''
        var customRangeTitle = hasCustomDates ? ((rawSince || '…') + ' ~ ' + (rawUntil || '…')) : t('mind_raw_meta_time')
        var dayOptions = [
          { value: 0, label: t('mind_raw_days_all') },
          { value: 7, label: t('mind_raw_days_7') },
          { value: 30, label: t('mind_raw_days_30') },
        ].map(function (dw) { return { value: dw.value, label: dw.label, selected: !hasCustomDates && rawDays === dw.value } })
        var customDateFooter = renderInlineCalendar({
          t: t,
          nowMs: nowMs,
          calView: calView,
          setCalView: setCalView,
          since: rawSince,
          until: rawUntil,
          onPickDate: function (iso) {
            if (!rawSince || (rawSince && rawUntil)) {
              setRawSince(iso)
              setRawUntil('')
            } else if (iso < rawSince) {
              setRawUntil(rawSince)
              setRawSince(iso)
            } else {
              setRawUntil(iso)
            }
            setRawDays(0)
            setRawSelectedId(null)
            setRawDetail(null)
            setRawFocusId(null)
          },
          onClear: function () {
            setRawSince('')
            setRawUntil('')
            setRawSelectedId(null)
            setRawDetail(null)
          },
        })
        var rawWorkspaces = data && data.muse && Array.isArray(data.muse.workspaces) ? data.muse.workspaces : []
        var seenWsKeys = {}
        var wsScopeItems = []
        rawWorkspaces.forEach(function (w) {
          if (!w || !w.scopeKey || seenWsKeys[w.scopeKey]) return
          seenWsKeys[w.scopeKey] = true
          wsScopeItems.push({ value: 'ws:' + w.scopeKey, label: w.workspaceName || w.scopeKey })
        })
        if (rawCurrentKey && !seenWsKeys[rawCurrentKey]) {
          wsScopeItems.unshift({ value: 'ws:' + rawCurrentKey, label: (data && data.muse && data.muse.workspaceMemory && data.muse.workspaceMemory.workspaceName) || rawCurrentKey })
        }
        var rawScopeOptions = [
          { value: 'all', label: t('mind_digest_scope_all') },
          { value: 'global', label: t('mind_tl_scope_global') },
        ].concat(wsScopeItems.map(function (w, idx) {
          return { value: w.value, label: w.label, sepBefore: idx === 0 }
        })).map(function (op) {
          return { value: op.value, label: op.label, sepBefore: op.sepBefore === true, selected: digestScope === op.value }
        })
        var filterRow = h('div', { className: 'soul-raws-subbar', ref: rawFilterRowRef },
          h('div', { className: 'soul-raws-filter-left' },
            renderRawDropdown('raw-days', t('mind_raw_meta_time'), t('mind_raw_meta_time'), dayOptions, function (value) {
              setRawDays(Number(value))
              setRawSince('')
              setRawUntil('')
              setRawSelectedId(null)
              setRawDetail(null)
              setRawPage(RAW_PAGE_SIZE)
              setRawFocusId(null)
            }, {
              labelOverride: customRangeLabel,
              titleOverride: customRangeTitle,
              active: hasCustomDates || rawDays > 0,
              footer: customDateFooter,
              menuClass: 'has-dates',
            }),
            renderRawDropdown('digest-scope', t('mind_tl_scope_label'), t('mind_tl_scope_label'), rawScopeOptions, function (value) {
              setDigestScope(value)
              setRawSelectedId(null)
              setRawDetail(null)
              setRawFocusId(null)
            }, {
              active: digestScope !== 'all',
            }),
            h('div', { className: 'soul-tl-dd soul-raws-status-dd' },
              h('button', {
                type: 'button',
                className: 'soul-raws-status-toggle' + (isTrash || isRetired ? ' active' : ''),
                'aria-haspopup': 'listbox',
                'aria-expanded': showStatusTabs ? 'true' : 'false',
                onClick: function () { setShowStatusTabs(function (value) { return !value }); setOpenRawMenu(null) },
              },
                h('span', { className: 'soul-tl-dd-value' }, statusFilterLabel),
                h('span', { className: 'soul-tl-dd-arrow' + (showStatusTabs ? ' open' : '') }, iconChevronDown())),
              showStatusTabs
                ? h('div', { id: 'soul-raws-status-tabs', className: 'soul-raws-status-tabs', role: 'listbox', 'aria-label': t('mind_raw_status_filter') },
                    statusRoleTabs.map(function (it) { return renderRoleTab(it, true) }))
                : null)))
        var topAction = isTrash
          ? h('button', {
              type: 'button',
              className: 'soul-btn small danger soul-raws-top-action',
              disabled: trashBusy || counts.deleted === 0,
              title: counts.deleted > 0 ? t('purge_trash_all_count', { 0: counts.deleted }) : t('purge_trash'),
              'aria-label': counts.deleted > 0 ? t('purge_trash_all_count', { 0: counts.deleted }) : t('purge_trash'),
              onClick: function () { void openTrashModal({ mode: 'purge-all' }) },
            }, counts.deleted > 0 ? t('purge_trash_all_count', { 0: counts.deleted }) : t('purge_trash'))
          : (isDigests || isRetired)
            ? null
            : h('button', { type: 'button', className: 'soul-btn small soul-raws-top-action', title: t('raw_cleanup_action'), 'aria-label': t('raw_cleanup_action'), onClick: askCleanup }, t('raw_cleanup'))
        var loadedTrashIds = rawVisibleRows.map(function (r) { return r && r.id }).filter(Boolean)
        var allLoadedSelected = loadedTrashIds.length > 0 && loadedTrashIds.every(function (id) { return trashSelectedIds.indexOf(id) >= 0 })
        var trashBar = isTrash && counts.deleted > 0
          ? (trashSelectMode
              ? h('div', { className: 'soul-raws-trash-bar' },
                  h('div', { className: 'soul-raws-trash-bar-group' },
                    h('button', {
                      type: 'button',
                      className: 'soul-btn small ghost',
                      disabled: loadedTrashIds.length === 0 || trashBusy,
                      onClick: function () { setTrashSelectedIds(allLoadedSelected ? [] : loadedTrashIds.slice()) },
                    }, allLoadedSelected ? t('trash_unselect_all') : t('trash_select_all')),
                    h('span', {
                      className: 'soul-raws-trash-sel-count',
                      title: t('trash_select_count_title', { 0: trashSelectedIds.length, 1: loadedTrashIds.length }),
                    }, trashSelectedIds.length + '/' + loadedTrashIds.length)),
                  h('div', { className: 'soul-raws-trash-bar-group' },
                    h('button', {
                      type: 'button',
                      className: 'soul-btn small ghost',
                      disabled: trashSelectedIds.length === 0 || trashBusy || rawBusy,
                      onClick: function () { void restoreTrashBatch(trashSelectedIds) },
                    }, t('raw_restore')),
                    h('button', {
                      type: 'button',
                      className: 'soul-btn small danger-quiet',
                      disabled: trashSelectedIds.length === 0 || trashBusy || rawBusy,
                      onClick: function () { void openTrashModal({ mode: 'purge-batch', ids: trashSelectedIds.slice() }) },
                    }, t('trash_purge_selected_btn')),
                    h('button', {
                      type: 'button',
                      className: 'soul-btn small ghost',
                      onClick: function () { setTrashSelectMode(false); setTrashSelectedIds([]) },
                    }, t('trash_select_done'))))
              : h('div', { className: 'soul-raws-trash-bar' },
                  h('button', {
                    type: 'button',
                    className: 'soul-btn small ghost',
                    disabled: trashBusy,
                    onClick: function () { setTrashSelectMode(true); setTrashSelectedIds([]) },
                  }, t('trash_select_btn')),
                  h('button', {
                    type: 'button',
                    className: 'soul-btn small ghost',
                    disabled: trashBusy,
                    onClick: function () { void openTrashModal({ mode: 'restore-all', count: counts.deleted }) },
                  }, t('trash_restore_all_btn'))))
          : null
        var head = h('div', { className: 'soul-raws-head' },
            h('div', { className: 'soul-raws-top-row' },
              h('label', { className: 'soul-raws-search' },
                iconSearch(),
                h('input', {
                  type: 'text',
                  id: 'soul-raw-search',
                  value: query,
                  placeholder: searchPlaceholder,
                  'aria-label': searchPlaceholder,
                  onChange: function (e) { setQuery(e.target.value); setRawSelectedId(null); setRawDetail(null); setRawPage(RAW_PAGE_SIZE); setRawFocusId(null) },
                }),
                query ? h('button', {
                  type: 'button',
                  className: 'soul-raws-clear',
                  title: t('mind_raw_search_clear'),
                  'aria-label': t('mind_raw_search_clear'),
                  onClick: function () { setQuery(''); setRawSelectedId(null); setRawDetail(null); setRawPage(RAW_PAGE_SIZE); setRawFocusId(null) },
                }, '×') : null),
              topAction),
            h('div', { className: 'soul-raws-tabs', role: 'tablist', 'aria-label': t('muse_tab_raws') },
              primaryRoleTabs.map(function (it) { return renderRoleTab(it, false) })),
            filterRow,
            trashBar,
            searchActive && !isDigests && !isTrash && !isRetired
              ? h('div', { className: 'soul-raws-matchbar' },
                  h(SegmentedControl, {
                    compact: true,
                    value: rawSearchMode,
                    items: searchModeItems,
                    ariaLabel: t('mind_raw_scope_label'),
                    onChange: function (value) {
                      setRawSearchMode(value === 'hybrid' ? 'hybrid' : 'exact')
                      setRawSelectedId(null)
                      setRawDetail(null)
                    },
                  }),
                  rawSearchMode === 'hybrid' && raws.approximateTotal === true
                    ? h('span', { className: 'soul-raws-pool-hint' }, t('mind_raw_hybrid_pool_hint'))
                    : null)
              : null)
        if (role === 'digests') {
          return h(DigestsView, {
            t: t,
            cwd: cwd,
            data: data,
            setData: setData,
            enabled: enabled,
            post: post,
            showToast: showToast,
            showError: showError,
            clearToast: clearToast,
            setConfirmState: setConfirmState,
            nowMs: nowMs,
            head: head,
            query: query,
            active: active,
            rawPage: rawPage,
            rawDays: rawDays,
            rawSince: rawSince,
            rawUntil: rawUntil,
            digestScope: digestScope,
            digestStatus: rawStatus,
            onLoadMore: function () { setRawPage(rawPage + RAW_PAGE_SIZE) },
            onPickEntity: function (ent) { setRawRole('all'); setQuery(ent); setRawSearchMode('exact'); setRawPage(RAW_PAGE_SIZE); setRawFocusId(null); setDigestFocusId(null) },
            onOpenRaw: onJumpRaw,
            onCountsChange: function (updater) {
              setRaws(function (prev) {
                var nextCounts = typeof updater === 'function' ? updater(prev.counts || {}) : Object.assign({}, prev.counts || {}, updater)
                return Object.assign({}, prev, { counts: nextCounts })
              })
            },
            focusId: digestFocusId,
          })
        }
        var rows = rawVisibleRows
        var total = raws.total || 0
        var isLoading = raws.loading
        var searchMode = searchActive && !isTrash && !isRetired
        var moreLabel = raws.approximateTotal
          ? t('raw_load_more_approx')
          : t('raw_load_more', { 0: Math.max(0, total - rows.length) })
        var listItems = rows
        var navigationRows = listItems
        var emptyNode = null
        var alsoSearchAssistant = searchActive && role === 'user'
          ? h('button', {
              type: 'button',
              className: 'soul-raws-empty-action soul-raws-empty-action-assistant',
              onClick: function () { setRawRole('all') },
            }, t('mind_raw_also_search_assistant'))
          : null
        if (searchActive) {
          emptyNode = h('div', { className: 'soul-raws-empty' },
            t('no_match'),
            searchMode && rawSearchMode === 'exact'
              ? h('button', {
                  type: 'button',
                  className: 'soul-raws-empty-action',
                  onClick: function () { setRawSearchMode('hybrid') },
                }, t('mind_raw_try_hybrid'))
              : null,
            alsoSearchAssistant)
        } else {
          emptyNode = h('div', { className: 'soul-raws-empty' },
            isTrash ? t('raw_deleted_empty') : (isRetired ? t('raw_retired_empty') : t('mind_raw_empty')))
        }
        var moreButtons = []
        if (raws.hasMore === true) {
          moreButtons.push(h('button', {
            key: 'raw-more',
            type: 'button',
            className: 'soul-raws-more',
            disabled: raws.loadingMore === true,
            onClick: function () {
              if (raws.loadingMore) return
              if (raws.nextCursor) {
                void loadRaws(true, { append: true, cursor: raws.nextCursor, revision: raws.revision })
              } else {
                var nextOffset = Number.isInteger(raws.nextOffset) ? raws.nextOffset : rows.length
                void loadRaws(true, { append: true, offset: nextOffset })
              }
            },
          }, raws.loadingMore === true ? t('loading') : moreLabel))
        }
        var sel = selectedRaw
        var fullRaw = sel && rawDetail && rawDetail.id === sel.id
          ? rawDetail
          : (sel && typeof sel.text === 'string' ? sel : null)

        function onQuotesKeyDown(e) {
          if (isTrash && trashSelectMode && e && e.key === ' ' && e.target === e.currentTarget && sel && sel.id) {
            e.preventDefault()
            toggleTrashSelected(sel.id)
            return
          }
          handleListArrows(e, navigationRows, sel, function (row) { setRawConfirm(null); setRawSelectedId(row.id) })
        }

        var leftPane = h('aside', { className: 'soul-raws-pane', 'aria-label': t('muse_tab_raws') },
          head,
          raws.error ? h('div', { className: 'soul-errbox', role: 'alert', style: { margin: '8px 12px 0' } }, raws.error) : null,
          h(VirtualList, {
            items: listItems,
            rowHeight: 78,
            className: 'soul-raws-scroll',
            loading: isLoading,
            loadingLabel: t('loading'),
            onKeyDown: onQuotesKeyDown,
            empty: raws.error ? null : emptyNode,
            renderItem: function (r) {
              var active = sel !== null && sel.id === r.id
              var rowRetired = Boolean(r.retiredAt) || isRetired
              var inTrashSelect = isTrash && trashSelectMode
              var isChecked = inTrashSelect && trashSelectedIds.indexOf(r.id) >= 0
              var rowCitedCount = Number(r.factRefCount) || 0
              return h('button', {
                key: r.id,
                type: 'button',
                role: inTrashSelect ? 'checkbox' : undefined,
                'aria-checked': inTrashSelect ? (isChecked ? 'true' : 'false') : undefined,
                className: 'soul-raws-item' + (active ? ' active' : '') + (rowRetired && !isTrash ? ' retired' : ''),
                'aria-current': active ? 'true' : undefined,
                onClick: function () {
                  setRawConfirm(null)
                  if (inTrashSelect) toggleTrashSelected(r.id)
                  setRawSelectedId(r.id)
                },
              },
                h('div', { className: 'soul-raws-item-top' },
                  h('span', { className: 'soul-raws-item-top' },
                    inTrashSelect ? h('span', { className: 'soul-raws-check' + (isChecked ? ' checked' : ''), 'aria-hidden': 'true' }, isChecked ? iconCheck() : null) : null,
                    h('span', { className: 'soul-raws-role' + (r.role === 'user' ? ' user' : '') }, r.role === 'user' ? t('mind_role_user') : t('mind_role_assistant')),
                    isTrash && rowCitedCount > 0 ? h('span', { className: 'soul-raws-cited-tag', title: t('trash_cited_row_title', { 0: rowCitedCount }) }, t('trash_cited_tag')) : null,
                    r.scopeKind === 'project' ? h('span', { className: 'soul-raws-project-tag' }, workspaceDisplayName(data && data.muse, r.scopeKind, r.scopeKey, r, t)) : null,
                    r.related === true && r.matchKind ? h('span', { className: 'soul-raws-match-tag' }, matchKindLabel(r.matchKind)) : null,
                    rowRetired && !isTrash ? h('span', { className: 'soul-raws-retired-tag' }, t('mind_raw_filter_retired')) : null),
                  h('span', { className: 'soul-raws-time' }, formatRelative(r.ts, nowMs(), t))),
                h('div', { className: 'soul-raws-snippet' }, highlightText(plainSnippetText(r.snippet || r.text), query)))
            },
            footer: moreButtons.length > 0 ? h('div', { className: 'soul-raws-more-stack' }, moreButtons) : null,
          }))

        var readerHeader = null
        var readerBanner = null
        var readerContent = null

        if (sel !== null) {
          var isDeletedRow = Boolean(sel.deletedAt || isTrash)
          var isRetiredRow = Boolean(sel.retiredAt) || isRetired
          var matchLbl = matchKindLabel(sel.matchKind)
          var headerActs = []
          if (isDeletedRow) {
            headerActs.push(h('button', { key: 'restore-deleted', type: 'button', className: 'soul-btn small primary', onClick: function () { void restoreRaw(sel.id) } }, t('raw_restore')))
            headerActs.push(h('button', { key: 'purge-single', type: 'button', className: 'soul-btn small danger-quiet', disabled: trashBusy, onClick: function () { void openTrashModal({ mode: 'purge-single', row: Object.assign({}, sel, fullRaw || {}) }) } }, t('trash_purge_selected_btn')))
          } else if (isRetiredRow) {
            headerActs.push(h('button', { key: 'unretire', type: 'button', className: 'soul-btn small primary', disabled: rawBusy, onClick: function () { void unretireRaw(sel.id) } }, t('raw_unretire_btn')))
            headerActs.push(h('button', { key: 'delete-retired', type: 'button', className: 'soul-raws-del-btn', onClick: function () { askDeleteRaw(sel) } }, iconTrash(), t('raw_delete')))
          } else {
            headerActs.push(h('button', { key: 'delete', type: 'button', className: 'soul-raws-del-btn', onClick: function () { setOpenRawMenu(null); askDeleteRaw(sel) } }, iconTrash(), t('raw_delete')))
            headerActs.push(h('div', { key: 'more', className: 'soul-tl-dd', ref: rawDetailMoreRef },
              h('button', {
                type: 'button',
                className: 'soul-btn small ghost soul-tl-more-btn soul-raw-more-btn',
                disabled: rawBusy,
                title: t('mind_tl_more_actions'),
                'aria-label': t('mind_tl_more_actions'),
                'aria-haspopup': 'menu',
                'aria-expanded': openRawMenu === 'raw-more' ? 'true' : 'false',
                onClick: function () { setOpenRawMenu(function (prev) { return prev === 'raw-more' ? null : 'raw-more' }) },
              }, '⋯'),
              openRawMenu === 'raw-more'
                ? h('div', { className: 'soul-tl-dd-menu align-right', role: 'menu', 'aria-label': t('mind_tl_more_actions') },
                    h('button', {
                      key: 'copy',
                      type: 'button',
                      role: 'menuitem',
                      className: 'soul-tl-dd-item',
                      disabled: !fullRaw || typeof fullRaw.text !== 'string' || fullRaw.loading === true,
                      onClick: function () {
                        setOpenRawMenu(null)
                        var copyText = fullRaw && typeof fullRaw.text === 'string' ? fullRaw.text : ''
                        if (!copyText) return
                        var clip = typeof navigator !== 'undefined' && navigator && navigator.clipboard
                        if (clip && typeof clip.writeText === 'function') {
                          Promise.resolve(clip.writeText(copyText)).then(
                            function () { showToast(t('raw_copied')) },
                            function (err) { showError(t('action_failed', { 0: String((err && err.message) || err) })) }
                          )
                        } else {
                          showError(t('action_failed', { 0: 'clipboard unavailable' }))
                        }
                      },
                    }, h('span', { className: 'soul-tl-dd-item-label' }, t('raw_copy_full'))),
                    h('button', {
                      key: 'promote',
                      type: 'button',
                      role: 'menuitem',
                      className: 'soul-tl-dd-item',
                      disabled: !fullRaw || fullRaw.loading === true,
                      onClick: function () { setOpenRawMenu(null); openPromoteModal(Object.assign({}, sel, fullRaw || {})) },
                    }, h('span', { className: 'soul-tl-dd-item-label' }, t('raw_promote_btn'))),
                    h('button', {
                      key: 'retire',
                      type: 'button',
                      role: 'menuitem',
                      className: 'soul-tl-dd-item',
                      disabled: rawBusy,
                      onClick: function () { setOpenRawMenu(null); void retireRaw(sel.id) },
                    }, h('span', { className: 'soul-tl-dd-item-label' }, t('raw_retire_btn'))))
                : null))
          }
          readerHeader = h('div', { className: 'soul-raws-reader-head' },
            h('div', { className: 'soul-raws-reader-meta' },
              h('span', { className: 'soul-raws-speaker' + (sel.role === 'user' ? ' user' : '') }, sel.role === 'user' ? t('mind_role_user') : t('mind_role_assistant')),
              h('span', { className: 'soul-raws-meta-sep', 'aria-hidden': 'true' }, '·'),
              h('span', { className: 'soul-raws-reader-date' }, formatFullDate(sel.ts)),
              h('span', { className: 'soul-raws-reader-rel' }, formatRelative(sel.ts, nowMs(), t))),
            h('div', { className: 'soul-raws-reader-acts' }, headerActs))

          var hasFullText = Boolean(fullRaw && typeof fullRaw.text === 'string')
          var isLongRaw = hasFullText && (fullRaw.text.length > 400 || fullRaw.text.split(/\r?\n/).length > 10)
          var hasSearchQuery = String(query || '').trim() !== ''
          var isRawExpanded = !isLongRaw || hasSearchQuery || expandedRawId === sel.id
          readerContent = h('div', { className: 'soul-raws-reader-body' },
            h('article', { className: 'soul-raws-article' },
              hasFullText
                ? h('div', { className: 'soul-raws-fulltext-wrap' },
                    h('div', { className: 'soul-raws-fulltext' + (isRawExpanded ? '' : ' clamped') },
                      hasSearchQuery ? highlightText(fullRaw.text, query) : renderQuoteParagraphs(fullRaw.text, 'raw-' + sel.id)),
                    isRawExpanded ? null : h('div', { className: 'soul-raws-fulltext-fade', 'aria-hidden': 'true' }),
                    isLongRaw && !hasSearchQuery
                      ? h('button', {
                          type: 'button',
                          className: 'soul-quote-toggle soul-raws-fulltext-toggle',
                          'aria-expanded': isRawExpanded ? 'true' : 'false',
                          onClick: function () { setExpandedRawId(isRawExpanded ? null : sel.id) },
                        }, t(isRawExpanded ? 'mind_tl_src_collapse' : 'mind_tl_src_expand'))
                      : null)
                : (rawDetail && rawDetail.loading === true
                    ? h('div', { className: 'soul-form-note' }, t('loading'))
                    : h('div', { className: 'soul-form-update-note' }, (rawDetail && rawDetail.id === sel.id && rawDetail.error) || t('loading'))),
              !isDeletedRow && !isRetiredRow
                ? h('div', { className: 'soul-raws-context-wrap' },
                    h('button', {
                      type: 'button',
                      className: 'soul-btn small ghost soul-raws-context-toggle',
                      'aria-expanded': Boolean(rawContextState && rawContextState.id === sel.id && rawContextState.open) ? 'true' : 'false',
                      onClick: function () { void toggleRawContext(sel.id) },
                    }, (rawContextState && rawContextState.id === sel.id && rawContextState.open) ? t('mind_raw_context_collapse') : t('mind_raw_context_expand')),
                    rawContextState && rawContextState.id === sel.id && rawContextState.open
                      ? h('div', { className: 'soul-raws-context-panel' },
                          rawContextState.loading
                            ? h('div', { className: 'soul-form-note' }, t('loading'))
                            : (rawContextState.error
                                ? h('div', { className: 'soul-form-update-note' }, rawContextState.error)
                                : (function () {
                                    var beforeList = Array.isArray(rawContextState.before) ? rawContextState.before : []
                                    var afterList = Array.isArray(rawContextState.after) ? rawContextState.after : []
                                    if (beforeList.length === 0 && afterList.length === 0) {
                                      return h('div', { className: 'soul-form-note' }, t('mind_raw_context_empty'))
                                    }
                                    function renderContextItem(ctxRow, posClass, noSep) {
                                      var ctxText = String(ctxRow && ctxRow.text || '')
                                      var isLongCtx = ctxText.length > 260 || ctxText.split(/\r?\n/).length > 6
                                      var isCtxExpanded = !isLongCtx || Boolean(expandedCtxIds[ctxRow.id])
                                      var isUserCtx = ctxRow.role === 'user'
                                      return h('div', { key: 'ctx-' + posClass + '-' + ctxRow.id, className: 'soul-raws-context-item ' + posClass + (noSep ? ' no-sep' : '') },
                                        h('div', { className: 'soul-raws-context-head' },
                                          h('span', { className: 'soul-raws-context-role' + (isUserCtx ? ' user' : '') }, isUserCtx ? t('mind_role_user') : t('mind_role_assistant')),
                                          ctxRow.ts ? h('span', { className: 'soul-raws-context-time', title: formatFullDate(ctxRow.ts) }, formatRelative(ctxRow.ts, nowMs(), t)) : null),
                                        h('div', { className: 'soul-raws-context-body-wrap' },
                                          h('div', { className: 'soul-raws-context-text' + (isCtxExpanded ? '' : ' clamped') },
                                            renderQuoteParagraphs(ctxText, 'ctx-' + ctxRow.id)),
                                          isCtxExpanded ? null : h('div', { className: 'soul-raws-context-fade', 'aria-hidden': 'true' })),
                                        isLongCtx
                                          ? h('button', {
                                              type: 'button',
                                              className: 'soul-quote-toggle soul-raws-context-more',
                                              'aria-expanded': isCtxExpanded ? 'true' : 'false',
                                              onClick: function () {
                                                setExpandedCtxIds(function (prev) {
                                                  var next = Object.assign({}, prev)
                                                  if (next[ctxRow.id]) delete next[ctxRow.id]
                                                  else next[ctxRow.id] = true
                                                  return next
                                                })
                                              },
                                            }, t(isCtxExpanded ? 'mind_tl_src_collapse' : 'mind_tl_src_expand'))
                                          : null)
                                    }
                                    return h('div', { className: 'soul-raws-context-list' },
                                      beforeList.map(function (ctxRow, idx) {
                                        return renderContextItem(ctxRow, 'before', idx === beforeList.length - 1)
                                      }),
                                      h('div', { key: 'ctx-anchor', className: 'soul-raws-context-anchor', 'aria-hidden': 'true' },
                                        h('span', { className: 'soul-raws-context-anchor-line' }),
                                        h('span', { className: 'soul-raws-context-anchor-label' }, t('mind_raw_context_current')),
                                        h('span', { className: 'soul-raws-context-anchor-line' })),
                                      afterList.map(function (ctxRow) {
                                        return renderContextItem(ctxRow, 'after', false)
                                      }))
                                  })()))
                      : null)
                : null,
              h('dl', { className: 'soul-raws-dl' },
                h('div', { className: 'soul-raws-dl-row' }, h('dt', null, t('mind_raw_meta_time')), h('dd', null, formatFullDate(sel.ts))),
                h('div', { className: 'soul-raws-dl-row' }, h('dt', null, t('mind_raw_meta_project')), h('dd', null, (sel.scopeKind === 'project' ? workspaceDisplayName(data && data.muse, sel.scopeKind, sel.scopeKey, sel, t) : t('muse_card_global')))),
                sel.sessionId ? h('div', { className: 'soul-raws-dl-row' }, h('dt', null, t('mind_raw_meta_session')), h('dd', { className: 'soul-raws-session' }, sel.sessionId)) : null,
                h('div', { className: 'soul-raws-dl-row' }, h('dt', null, t('mind_raw_meta_status')), h('dd', null, isDeletedRow ? t('mind_raw_status_deleted') : (isRetiredRow ? t('mind_raw_status_retired') : t('mind_raw_status_archived')))),
                matchLbl ? h('div', { className: 'soul-raws-dl-row' }, h('dt', null, t('mind_raw_meta_match')), h('dd', null, matchLbl)) : null,
                isDeletedRow && fullRaw && Array.isArray(fullRaw.citedFacts) && fullRaw.citedFacts.length > 0
                  ? h('div', { className: 'soul-raws-dl-row' },
                      h('dt', null, t('trash_cited_meta_label')),
                      h('dd', null, h('div', { className: 'soul-raws-cited-list' },
                        fullRaw.citedFacts.slice(0, 3).map(function (fact) {
                          return h('button', {
                            key: fact.id,
                            type: 'button',
                            className: 'soul-raws-cited-link',
                            title: fact.summary || t('trash_cited_jump_title'),
                            onClick: function () {
                              if (typeof navigate === 'function') {
                                navigate({
                                  route: 'timeline',
                                  factQuery: fact.subject || fact.summary || '',
                                  factId: fact.id,
                                  resetFilters: true,
                                })
                              }
                            },
                          }, fact.summary || fact.subject || fact.id)
                        }))))
                  : null)))
        } else {
          readerContent = isTrash || isRetired
            ? null
            : h('div', { className: 'soul-raws-empty-reader' }, t('mind_raw_empty_pick'))
        }

        return h('div', { className: 'soul-raws-split' },
          leftPane,
          h('section', { className: 'soul-raws-reader', 'aria-label': t('raw_detail_title') }, readerHeader, readerBanner, readerContent))
      }
      var overlays = []
      if (promoteState && promoteState.open) {
        var promoteMuse = (data && data.muse) || {}
        var promoteWs = promoteMuse.workspaceMemory || null
        overlays.push(h(PromoteRawModalView, {
          key: 'promote-raw',
          state: promoteState,
          dialogRef: promoteDialogRef,
          hasWorkspace: Boolean(promoteWs && promoteWs.scopeKey),
          workspaceName: promoteWs && promoteWs.workspaceName ? promoteWs.workspaceName : (promoteWs && promoteWs.scopeKey ? promoteWs.scopeKey : ''),
          t: t,
          onClose: closePromoteModal,
          onChange: updatePromote,
          onSubmit: function () { void submitPromote() },
        }))
      }
      if (rawCleanupState && rawCleanupState.loading !== true && rawCleanupState.preview && (Number(rawCleanupState.preview.total) || 0) > 0) {
        var cPrev = rawCleanupState.preview
        var cSamples = Array.isArray(cPrev.samples) ? cPrev.samples.slice(0, 5) : []
        overlays.push(h(ModalShell, {
          key: 'raw-cleanup',
          busy: rawBusy,
          dialogRef: rawCleanupDialogRef,
          title: t('raw_cleanup_action'),
          closeLabel: t('close'),
          onClose: cancelCleanup,
          actions: [
            h('button', { key: 'cancel', type: 'button', className: 'soul-btn', disabled: rawBusy, onClick: cancelCleanup }, t('cancel')),
            h('button', { key: 'confirm', type: 'button', className: 'soul-btn danger', disabled: rawBusy, onClick: function () { void confirmCleanup() } }, rawBusy ? t('loading') : t('raw_cleanup_confirm_action')),
          ],
        },
          h('p', { className: 'soul-modal-text' }, t('raw_cleanup_preview_text', {
            0: Number(cPrev.rawsCleaned) || 0,
            1: Number(cPrev.digestsCleaned) || 0,
            2: Number(cPrev.days) || 30,
            3: Number(cPrev.expiredRemoved) || 0,
          })),
          cSamples.length > 0
            ? h('div', { className: 'soul-raws-cleanup-samples' },
                h('div', { className: 'soul-raws-cleanup-samples-title' }, t('raw_cleanup_samples_title')),
                cSamples.map(function (sample, idx) {
                  var tagKey = sample && sample.kind === 'expired'
                    ? 'raw_cleanup_sample_expired'
                    : (sample && sample.kind === 'digest' ? 'raw_cleanup_sample_digest' : 'raw_cleanup_sample_noise')
                  return h('div', { key: idx, className: 'soul-raws-cleanup-sample' },
                    h('span', { className: 'soul-raws-cleanup-sample-tag' }, t(tagKey)),
                    h('span', { className: 'soul-raws-cleanup-sample-text', title: String((sample && sample.text) || '') }, String((sample && sample.text) || '')))
                }))
            : null))
      }
      return h('div', { style: hidden ? { display: 'none' } : { display: 'contents' } }, renderPage(), overlays)
    }

    function DocsView(props) {
      var active = props.active === true
      var hidden = props.hidden === true
      var t = props.t
      var cwd = props.cwd
      var data = props.data
      var setData = props.setData
      var enabled = props.enabled
      var phase = props.phase
      var errorText = props.errorText
      var post = props.post
      var showToast = props.showToast
      var showError = props.showError
      var clearToast = props.clearToast
      var setConfirmState = props.setConfirmState
      var openConsolidateModal = props.openConsolidateModal
      var docEpoch = props.docEpoch
      var intent = props.intent
      var onIntentConsumed = props.onIntentConsumed
      // A document mutation elsewhere (import, consolidation) invalidates loaded shards.
      useEffect(function () {
        loadedTopicKeys.current = Object.create(null)
      }, [docEpoch])
      // Navigation intents from other views (workbench target, command palette).
      useEffect(function () {
        if (!intent) return
        var mine = Boolean(intent.docKey) || typeof intent.mode === 'string' || Boolean(intent.newTopic)
        if (!mine) return
        if (intent.docKey) setMuseFile(intent.docKey)
        if (intent.mode) setMuseMode(intent.mode)
        if (intent.newTopic) openNewTopicModal(intent.newTopic.scope, intent.newTopic.scopeKey, intent.newTopic.workspaceName)
        onIntentConsumed(intent.seq)
      }, [intent && intent.seq])

      var [museFile, setMuseFile] = useState(function () {
        if (pendingWorkbenchTarget && pendingWorkbenchTarget.docKey) return pendingWorkbenchTarget.docKey
        return 'identity'
      })
      var [museMode, setMuseMode] = useState(function () {
        if (pendingWorkbenchTarget && pendingWorkbenchTarget.mode) return pendingWorkbenchTarget.mode
        return 'preview'
      })
      var [museDrafts, setMuseDrafts] = useState({})
      var [welcomeDismissed, setWelcomeDismissed] = useState(function () { return readPref('dsh_memora_welcome_dismissed', '') === '1' })
      var museBases = useRef({})
      var museDraftsRef = useRef({})
      var [museSaving, setMuseSaving] = useState(false)
      var [museError, setMuseError] = useState('')
      var [topicLoadingKey, setTopicLoadingKey] = useState('')
      var loadedTopicKeys = useRef({})
      var [newTopicState, setNewTopicState] = useState({ open: false, scope: 'global', scopeKey: '', workspaceName: '', name: '', content: '', busy: false, error: '' })
      var topicDialogRef = useRef(null)
      var topicOpener = useRef(null)
      var topicWasOpen = useRef(false)
      var topicSeq = useRef(0)
      function dismissWelcome() {
        setWelcomeDismissed(true)
        writePref('dsh_memora_welcome_dismissed', '1')
      }
      // Sync core document bases whenever server muse payload refreshes
      useEffect(function () {
        var m = data && data.muse
        if (!m) return
        var incoming = {
          soul: m.soul && typeof m.soul.content === 'string' ? m.soul.content : '',
          identity: m.identity && typeof m.identity.content === 'string' ? m.identity.content : '',
          'global-memory': m.globalMemory && typeof m.globalMemory.content === 'string' ? m.globalMemory.content : '',
        }
        var wsList = Array.isArray(m.workspaces) ? m.workspaces : []
        for (var wi = 0; wi < wsList.length; wi += 1) {
          var w = wsList[wi]
          if (!w || typeof w.scopeKey !== 'string' || w.scopeKey === '') continue
          incoming['ws:' + w.scopeKey] = w.exists && typeof w.content === 'string' ? w.content : (w.template || '')
        }
        if (m.workspaceMemory && typeof m.workspaceMemory.scopeKey === 'string' && m.workspaceMemory.scopeKey !== '') {
          var wmKey = 'ws:' + m.workspaceMemory.scopeKey
          if (!(wmKey in incoming)) {
            incoming[wmKey] = m.workspaceMemory.exists && typeof m.workspaceMemory.content === 'string'
              ? m.workspaceMemory.content
              : (m.workspaceMemory.template || '')
          }
        }
        var next = Object.assign({}, museDraftsRef.current)
        var changed = false
        for (var k in incoming) {
          var prevBase = museBases.current[k]
          var prevDraft = museDraftsRef.current[k]
          if (prevDraft === undefined || prevDraft === prevBase) {
            if (next[k] !== incoming[k]) changed = true
            next[k] = incoming[k]
          }
          museBases.current[k] = incoming[k]
        }
        if (changed) {
          museDraftsRef.current = next
          setMuseDrafts(next)
        }
      }, [data && data.muse])
      // On-demand fetch for selected L1 topic shard
      useEffect(function () {
        var info = parseTopicKey(museFile)
        if (!info) return
        if (loadedTopicKeys.current[museFile]) return
        var reqId = topicSeq.current + 1
        topicSeq.current = reqId
        setTopicLoadingKey(museFile)
        var params = ['view=topic', 'scope=' + encodeURIComponent(info.scope), 'topic=' + encodeURIComponent(info.topic)]
        if (info.scope === 'workspace' && info.scopeKey) params.push('scopeKey=' + encodeURIComponent(info.scopeKey))
        if (cwd) params.push('cwd=' + encodeURIComponent(cwd))
        fetch(API + '?' + params.join('&'))
          .then(function (r) { return r.json() })
          .then(function (payload) {
            if (topicSeq.current !== reqId) return
            setTopicLoadingKey('')
            if (!payload || payload.ok !== true) {
              setMuseError(errorTextOf(payload, t))
              return
            }
            var content = typeof payload.content === 'string' ? payload.content : ''
            var prevBase = museBases.current[museFile]
            var prevDraft = museDraftsRef.current[museFile]
            loadedTopicKeys.current[museFile] = true
            museBases.current[museFile] = content
            if (prevDraft === undefined || prevDraft === prevBase) {
              var next = Object.assign({}, museDraftsRef.current)
              next[museFile] = content
              museDraftsRef.current = next
              setMuseDrafts(next)
            }
          })
          .catch(function (err) {
            if (topicSeq.current !== reqId) return
            setTopicLoadingKey('')
            setMuseError(t('action_failed', { 0: String(err && err.message || err) }))
          })
      }, [museFile, cwd, docEpoch])
      function openNewTopicModal(scope, scopeKey, workspaceName) {
        setNewTopicState({ open: true, scope: scope, scopeKey: scopeKey || '', workspaceName: workspaceName || '', name: '', content: '', busy: false, error: '' })
      }
      async function submitNewTopic() {
        var slug = slugifyTopic(newTopicState.name)
        if (!slug || newTopicState.busy) return
        setNewTopicState(function (prev) { return Object.assign({}, prev, { busy: true, error: '' }) })
        clearToast()
        var bodyContent = newTopicState.content.trim() !== '' ? newTopicState.content : ('# ' + newTopicState.name.trim() + '\n\n- \n')
        try {
          var payload = await post({
            op: 'topic-save',
            scope: newTopicState.scope,
            scopeKey: newTopicState.scopeKey,
            topic: slug,
            content: bodyContent,
          })
          if (!payload || payload.ok !== true) {
            setNewTopicState(function (prev) { return Object.assign({}, prev, { busy: false, error: errorTextOf(payload, t) }) })
            return
          }
          var savedSlug = (payload.topic && payload.topic.topic) || slug
          var key = newTopicState.scope === 'workspace' ? ('topic:ws:' + newTopicState.scopeKey + ':' + savedSlug) : ('topic:global:' + savedSlug)
          var savedContent = (payload.topic && typeof payload.topic.content === 'string') ? payload.topic.content : bodyContent
          loadedTopicKeys.current[key] = true
          museBases.current[key] = savedContent
          var nextDrafts = Object.assign({}, museDraftsRef.current)
          nextDrafts[key] = savedContent
          museDraftsRef.current = nextDrafts
          setMuseDrafts(nextDrafts)
          applyMusePayload(payload)
          setNewTopicState({ open: false, scope: 'global', scopeKey: '', workspaceName: '', name: '', content: '', busy: false, error: '' })
          setMuseFile(key)
          setMuseMode('edit')
          showToast(t('mind_topic_created', { 0: savedSlug }))
        } catch (error) {
          setNewTopicState(function (prev) { return Object.assign({}, prev, { busy: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }
      function refreshHealth() {
        if (typeof fetch !== 'function') return Promise.resolve()
        return fetch(API + '?view=health')
          .then(function (response) { return response.json() })
          .then(function (payload) {
            if (!payload || payload.ok !== true) return
            setData(function (prev) {
              if (!prev) return prev
              var next = Object.assign({}, prev)
              if (payload.diagnostics !== undefined) next.diagnostics = payload.diagnostics
              if (payload.reminders !== undefined) next.reminders = payload.reminders
              if (payload.health !== undefined) next.health = payload.health
              return next
            })
          })
          .catch(function () {})
      }
      function applyMusePayload(payload) {
        if (!payload || !payload.muse) return
        setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
        notifyMindSync({ muse: payload.muse, enabled: enabled })
        void refreshHealth()
      }
      function runMuseAction(body, onOk) {
        setMuseError('')
        return runPostAction({
          busy: museSaving, setBusy: setMuseSaving, post: post, body: body, clearToast: clearToast, t: t,
          onFail: function (payload) { var msg = errorTextOf(payload, t); setMuseError(msg); showError(msg) },
          onCatch: function (msg) { setMuseError(msg); showError(msg) },
          onOk: onOk,
        })
      }
      function dropDraftKey(key) {
        var nextDrafts = Object.assign({}, museDraftsRef.current)
        delete nextDrafts[key]
        museDraftsRef.current = nextDrafts
        setMuseDrafts(nextDrafts)
        delete museBases.current[key]
      }
      function saveMuseDoc(fileKey) {
        if (museSaving) return
        var key = fileKey || museFile
        var content = typeof museDraftsRef.current[key] === 'string' ? museDraftsRef.current[key] : ''
        var topicInfo = parseTopicKey(key)
        var body
        if (topicInfo) {
          body = { op: 'topic-save', scope: topicInfo.scope, scopeKey: topicInfo.scopeKey, topic: topicInfo.topic, content: content }
        } else if (key.indexOf('ws:') === 0) {
          var scopeKey = key.slice(3)
          var wsList = data && data.muse && Array.isArray(data.muse.workspaces) ? data.muse.workspaces : []
          var wsItem = wsList.find(function (w) { return w && w.scopeKey === scopeKey })
          body = { op: 'muse-save', file: 'workspace', scopeKey: scopeKey, content: content }
          if (wsItem && wsItem.workspaceName) body.workspaceName = wsItem.workspaceName
        } else {
          body = { op: 'muse-save', file: key, content: content }
        }
        return runMuseAction(body, function (payload) {
          museBases.current[key] = content
          if (topicInfo) loadedTopicKeys.current[key] = true
          applyMusePayload(payload)
          showToast(t('muse_saved'))
        })
      }
      function deleteMuseWorkspace(ws) {
        if (!ws || !ws.scopeKey) return
        var key = 'ws:' + ws.scopeKey
        return runMuseAction({ op: 'muse-delete', scopeKey: ws.scopeKey }, function (payload) {
          dropDraftKey(key)
          applyMusePayload(payload)
          var stillThere = payload.muse && Array.isArray(payload.muse.workspaces) && payload.muse.workspaces.some(function (w) { return w && w.scopeKey === ws.scopeKey })
          if (!stillThere && museFile === key) setMuseFile('identity')
          showToast(t('mind_ws_deleted'))
        })
      }
      function deleteTopicShard(topicInfo) {
        if (!topicInfo) return
        var key = topicInfo.scope === 'workspace' ? ('topic:ws:' + topicInfo.scopeKey + ':' + topicInfo.topic) : ('topic:global:' + topicInfo.topic)
        var fallbackKey = topicInfo.scope === 'workspace' ? ('ws:' + topicInfo.scopeKey) : 'global-memory'
        return runMuseAction({ op: 'topic-delete', scope: topicInfo.scope, scopeKey: topicInfo.scopeKey, topic: topicInfo.topic }, function (payload) {
          dropDraftKey(key)
          delete loadedTopicKeys.current[key]
          applyMusePayload(payload)
          if (museFile === key) setMuseFile(fallbackKey)
          showToast(t('mind_topic_deleted'))
        })
      }
      function renderPage() {
        var m = data && data.muse
        if (!m) {
          return phase === 'error'
            ? h('div', { className: 'soul-raws-empty-reader', role: 'alert' }, errorText || t('error_body'))
            : h('div', { className: 'soul-muse-canvas' },
                h('div', { className: 'soul-muse-sheet' },
                  h(SkeletonLines, { widths: ['36%', '94%', '88%', '76%', '62%'], label: t('loading') })))
        }
        var card = (m.identity && m.identity.card) || {}
        var displayName = card.name || t('muse_default_name')
        var budgets = m.budgets || { globalMemory: 3000, workspaceMemory: 2000 }
        var wsList = Array.isArray(m.workspaces) ? m.workspaces : []
        var globalTopics = Array.isArray(m.globalTopics) ? m.globalTopics : []

        var aboutLead = t('mind_about_lead')
        var aboutClean = function (k) { return t(k).replace(/^关于此文件：|^About this file:\s*/, '') }
        var makeMeta = function (fields) { return Object.assign({ aboutLead: aboutLead, budget: null, readonly: false, updatedAt: null }, fields) }
        var metaByFile = {
          identity: makeMeta({ title: 'IDENTITY.md', sub: displayName, path: (m.identity && m.identity.path) || '~/.dsh/mind/IDENTITY.md', aboutBody: aboutClean('muse_about_identity'), updatedAt: m.identity ? m.identity.updatedAt : null }),
          soul: makeMeta({ title: 'SOUL.md', sub: t('muse_card_soul'), path: (m.soul && m.soul.path) || '~/.dsh/mind/SOUL.md', aboutBody: aboutClean('muse_about_soul'), updatedAt: m.soul ? m.soul.updatedAt : null }),
          'global-memory': makeMeta({ title: 'MEMORY.md', sub: t('muse_card_global'), path: (m.globalMemory && m.globalMemory.path) || '~/.dsh/mind/MEMORY.md', aboutBody: aboutClean('muse_about_global_memory'), updatedAt: m.globalMemory ? m.globalMemory.updatedAt : null, budget: budgets.globalMemory || 3000, topicScope: 'global' }),
        }
        globalTopics.forEach(function (tp) {
          if (!tp || !tp.topic) return
          metaByFile['topic:global:' + tp.topic] = makeMeta({ title: tp.topic + '.md', sub: t('mind_topics_label'), path: tp.path || ('~/.dsh/mind/topics/' + tp.topic + '.md'), aboutBody: aboutClean('mind_about_topic'), updatedAt: tp.updatedAt || null, parentKey: 'global-memory', topicInfo: { scope: 'global', scopeKey: '', topic: tp.topic }, topicScope: 'global' })
        })
        wsList.forEach(function (w) {
          if (!w || !w.scopeKey) return
          metaByFile['ws:' + w.scopeKey] = makeMeta({ title: (w.workspaceName || w.scopeKey) + ' / MEMORY.md', sub: w.exists ? '' : t('mind_ws_uncreated'), path: w.path || ('~/.dsh/mind/workspaces/' + w.scopeKey + '/MEMORY.md'), aboutBody: aboutClean('muse_about_ws_memory'), updatedAt: w.updatedAt || null, budget: budgets.workspaceMemory || 2000, ws: w, topicScope: 'workspace', topicScopeKey: w.scopeKey })
          ;(Array.isArray(w.topics) ? w.topics : []).forEach(function (tp) {
            if (!tp || !tp.topic) return
            metaByFile['topic:ws:' + w.scopeKey + ':' + tp.topic] = makeMeta({ title: (w.workspaceName || w.scopeKey) + ' / ' + tp.topic + '.md', sub: t('mind_topics_label'), path: tp.path || ('~/.dsh/mind/workspaces/' + w.scopeKey + '/topics/' + tp.topic + '.md'), aboutBody: aboutClean('mind_about_topic'), updatedAt: tp.updatedAt || null, parentKey: 'ws:' + w.scopeKey, topicInfo: { scope: 'workspace', scopeKey: w.scopeKey, topic: tp.topic }, topicScope: 'workspace', topicScopeKey: w.scopeKey })
          })
        })

        var activeKey = museFile
        if (activeKey === 'workspace-memory') {
          var activeWs = wsList.find(function (w) { return w && w.active }) || wsList[0]
          activeKey = activeWs ? 'ws:' + activeWs.scopeKey : 'identity'
        }
        // Allow clicking a topic link whose shard was just navigated to even before metadata refresh
        if (!(activeKey in metaByFile)) {
          var parsedT = parseTopicKey(activeKey)
          if (parsedT) {
            metaByFile[activeKey] = makeMeta({
              title: parsedT.topic + '.md', sub: t('mind_topics_label'), aboutBody: aboutClean('mind_about_topic'),
              path: parsedT.scope === 'workspace' ? ('~/.dsh/mind/workspaces/' + parsedT.scopeKey + '/topics/' + parsedT.topic + '.md') : ('~/.dsh/mind/topics/' + parsedT.topic + '.md'),
              parentKey: parsedT.scope === 'workspace' ? ('ws:' + parsedT.scopeKey) : 'global-memory',
              topicInfo: parsedT, topicScope: parsedT.scope, topicScopeKey: parsedT.scopeKey,
            })
          } else {
            activeKey = 'identity'
          }
        }

        var meta = metaByFile[activeKey]
        var draft = typeof museDrafts[activeKey] === 'string' ? museDrafts[activeKey] : ''
        var base = typeof museBases.current[activeKey] === 'string' ? museBases.current[activeKey] : ''
        var isDirty = draft !== base

        var dirtyKeys = {}
        for (var dk in museDrafts) {
          if (typeof museDrafts[dk] === 'string' && museDrafts[dk] !== (museBases.current[dk] || '')) dirtyKeys[dk] = true
        }

        var globalDocs = [
          { key: 'identity', name: 'IDENTITY.md', sub: displayName, updatedAt: m.identity ? m.identity.updatedAt : null, budget: null, chars: 0 },
          { key: 'soul', name: 'SOUL.md', sub: t('muse_card_soul'), updatedAt: m.soul ? m.soul.updatedAt : null, budget: null, chars: 0 },
          { key: 'global-memory', name: 'MEMORY.md', sub: t('muse_card_global'), updatedAt: m.globalMemory ? m.globalMemory.updatedAt : null, budget: budgets.globalMemory || 3000, chars: m.globalMemory && typeof m.globalMemory.content === 'string' ? Array.from(m.globalMemory.content.trim()).length : 0 },
        ]

        function handleOpenTopicLink(slug) {
          var clean = slugifyTopic(slug)
          if (!clean) return
          if (meta.topicScope === 'workspace' && meta.topicScopeKey) {
            setMuseFile('topic:ws:' + meta.topicScopeKey + ':' + clean)
          } else {
            setMuseFile('topic:global:' + clean)
          }
          setMuseMode('preview')
        }

        return h('div', { className: 'soul-wb-split' },
          h(DocTreeNav, {
            t: t,
            globalDocs: globalDocs,
            globalTopics: globalTopics,
            wsList: wsList,
            wsBudget: budgets.workspaceMemory || 2000,
            activeKey: activeKey,
            dirtyKeys: dirtyKeys,
            onSelect: function (k) { setMuseError(''); setMuseFile(k) },
            onNewTopic: openNewTopicModal,
          }),
          h(DocEditorPane, {
            t: t,
            meta: meta,
            welcomeBanner: !welcomeDismissed
              ? h('div', { className: 'soul-welcome-banner' + (museMode === 'split' ? ' split-wide' : ''), role: 'region', 'aria-label': t('mind_welcome_title') },
                  h('div', { className: 'soul-welcome-copy' },
                    h('div', { className: 'soul-welcome-title' }, t('mind_welcome_title')),
                    h('div', { className: 'soul-welcome-body' }, t('mind_welcome_body'))),
                  h('button', { type: 'button', className: 'soul-btn small', onClick: dismissWelcome }, t('mind_welcome_dismiss')))
              : null,
            draft: draft,
            isDirty: isDirty,
            mode: museMode,
            saving: museSaving,
            error: museError,
            topicLoading: topicLoadingKey === activeKey,
            onModeChange: setMuseMode,
            onSelectKey: function (k) { setMuseError(''); setMuseFile(k) },
            onOpenTopicLink: handleOpenTopicLink,
            onOpenConsolidate: function () {
              var sk = (meta && meta.topicScope === 'workspace' && meta.topicScopeKey) || (meta && meta.ws && meta.ws.scopeKey) || ''
              void openConsolidateModal(false, sk)
            },
            onChangeDraft: function (val) {
              var next = Object.assign({}, museDraftsRef.current)
              next[activeKey] = val
              museDraftsRef.current = next
              setMuseDrafts(next)
              if (museError) setMuseError('')
            },
            onDiscard: function () {
              var next = Object.assign({}, museDraftsRef.current)
              next[activeKey] = base
              museDraftsRef.current = next
              setMuseDrafts(next)
              setMuseError('')
            },
            onSave: function () { void saveMuseDoc(activeKey) },
            onDeleteWorkspace: function () {
              if (!meta.ws) return
              setConfirmState({
                title: t('mind_ws_delete_title'),
                text: t('mind_ws_delete_confirm', { 0: meta.ws.workspaceName || meta.ws.scopeKey }),
                label: t('mind_ws_delete'),
                danger: true,
                onConfirm: function () { void deleteMuseWorkspace(meta.ws) },
              })
            },
            onDeleteTopic: function () {
              if (!meta.topicInfo) return
              setConfirmState({
                title: t('mind_topic_delete_title'),
                text: t('mind_topic_delete_confirm', { 0: meta.topicInfo.topic }),
                label: t('mind_topic_delete'),
                danger: true,
                onConfirm: function () { void deleteTopicShard(meta.topicInfo) },
              })
            },
          }))
      }
      useDialogFocus(newTopicState.open, topicDialogRef, '#soul-new-topic-name')
      var overlays = []
      if (newTopicState.open) {
        overlays.push(h(NewTopicModalView, {
          key: 'new-topic',
          state: newTopicState,
          dialogRef: topicDialogRef,
          t: t,
          onClose: function () { setNewTopicState(function (prev) { return Object.assign({}, prev, { open: false }) }) },
          onChange: function (patch) { setNewTopicState(function (prev) { return Object.assign({}, prev, patch) }) },
          onSubmit: function () { void submitNewTopic() },
        }))
      }
      return h('div', { style: hidden ? { display: 'none' } : { display: 'contents' } }, renderPage(), overlays)
    }

    function Panel(props) {
      var t = typeof props.t === 'function' ? props.t : localT
      var cwd = workspaceOf(props)
      var activeSessionId = sessionIdOf(props)
      if (typeof cwd === 'string' && cwd !== '') sharedMindCwd = cwd

      var [phase, setPhase] = useState('loading')
      var [errorText, setErrorText] = useState('')
      var [data, setData] = useState(null)
      var [enabled, setEnabled] = useState(true)
      var [settingsError, setSettingsError] = useState(null)
      var [status, setStatus] = useState(null)
      var [route, setRoute] = useState('memory')

      useEffect(function () {
        var listener = function (nextMuse, nextEnabled, patch) {
          if (nextMuse) setData(function (prev) { return prev ? Object.assign({}, prev, { muse: nextMuse }) : prev })
          if (typeof nextEnabled === 'boolean') setEnabled(nextEnabled)
          if (patch && patch.engine) setData(function (prev) { return prev ? Object.assign({}, prev, { engine: patch.engine }) : prev })
        }
        sharedMindListeners.push(listener)
        return function () {
          var idx = sharedMindListeners.indexOf(listener)
          if (idx >= 0) sharedMindListeners.splice(idx, 1)
        }
      }, [])

      // Toast lifecycle (Spec 5.8 dynamic hold)
      var [toast, setToast] = useState(null)
      var toastSeq = useRef(0)
      var toastTimer = useRef(null)
      var toastDeadline = useRef(0)
      var toastLeft = useRef(0)
      var toastMounted = useRef(true)
      var toastUndoBusy = useRef(false)
      var toastHover = useRef(false)
      var toastFocus = useRef(false)
      useEffect(function () {
        toastMounted.current = true
        return function () { toastMounted.current = false; clearToastTimer() }
      }, [])



      // Ctrl+K Command Palette state
      var [cmdkOpen, setCmdkOpen] = useState(false)
      var [topicContents, setTopicContents] = useState({})
      var topicContentCache = useRef({})
      var cmdkDialogRef = useRef(null)
      var cmdkOpener = useRef(null)
      var cmdkWasOpen = useRef(false)

      // Settings state
      var settingsTruth = useRef({ enabled: true, autoRecord: true, proactiveRecall: true, proactiveRerankEnabled: true, autoConsolidate: true, rawSlim: true })
      var [trashDays, setTrashDays] = useState(30)
      var [trashDraft, setTrashDraft] = useState('30')
      var [trashBusy, setTrashBusy] = useState(false)
      var [trashActionEpoch, setTrashActionEpoch] = useState(0)
      var [trashModal, setTrashModal] = useState(null)
      var trashModalSeq = useRef(0)
      var trashDialogRef = useRef(null)
      useDialogFocus(Boolean(trashModal && trashModal.open), trashDialogRef)


      // Consolidate modal state
      var [consState, setConsState] = useState({ open: false, allWorkspaces: false, scopeKey: '', loading: false, applying: false, report: null, error: '', snapshots: [], appliedReport: null, appliedSnapshotId: null, undoing: false })
      var consModalSeq = useRef(0)
      var [dreamSnapshotEpoch, setDreamSnapshotEpoch] = useState(0)
      var consDialogRef = useRef(null)
      var consOpener = useRef(null)
      var consWasOpen = useRef(false)
      function bumpDreamSnapshots() { setDreamSnapshotEpoch(function (n) { return n + 1 }) }


      // Confirm modal state
      var [confirmState, setConfirmState] = useState(null)
      var confirmDialogRef = useRef(null)
      var confirmOpener = useRef(null)
      var confirmWasOpen = useRef(false)

      var loadSeq = useRef(0)

      function applyWorkbenchTarget(req) {
        if (!req) return
        if (req.docKey || req.mode) navigate({ docKey: req.docKey, mode: req.mode })
        if (req.rawId) navigate({ rawId: req.rawId })
        if (typeof req.factQuery === 'string' && req.factQuery !== '') navigate({ factQuery: req.factQuery })
        if (req.route) setRoute(req.route)
        if (req.openConsolidate) void openConsolidateModal(false, typeof req.scopeKey === 'string' ? req.scopeKey : '')
      }

      useEffect(function () {
        if (pendingWorkbenchTarget) {
          applyWorkbenchTarget(pendingWorkbenchTarget)
          pendingWorkbenchTarget = null
        }
        var onTarget = function (req) {
          applyWorkbenchTarget(req)
          pendingWorkbenchTarget = null
        }
        workbenchTargetListeners.push(onTarget)
        return function () {
          var idx = workbenchTargetListeners.indexOf(onTarget)
          if (idx >= 0) workbenchTargetListeners.splice(idx, 1)
        }
      }, [])



      // Focus management for confirm, consolidate, and new-topic modals
      useEffect(function () {
        if (confirmState !== null) {
          if (!confirmWasOpen.current) {
            confirmWasOpen.current = true
            confirmOpener.current = typeof document !== 'undefined' ? document.activeElement : null
          }
          focusFirstIn(confirmDialogRef.current)
        } else if (confirmWasOpen.current) {
          confirmWasOpen.current = false
          var opener = confirmOpener.current
          confirmOpener.current = null
          restoreFocusTo(opener)
        }
      }, [confirmState])

      useDialogFocus(consState.open, consDialogRef)
      useDialogFocus(cmdkOpen, cmdkDialogRef, '#soul-cmdk-input')

      // Global Ctrl+K / Cmd+K shortcut for Command Palette
      useEffect(function () {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        var onKey = function (e) {
          if (!e) return
          if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'k') {
            e.preventDefault()
            setCmdkOpen(function (prev) { return !prev })
          }
        }
        window.addEventListener('keydown', onKey)
        return function () { window.removeEventListener('keydown', onKey) }
      }, [])

      useEffect(function () {
        if (!cmdkOpen) return undefined
        var m = data && data.muse
        if (!m) return undefined
        var lookups = []
        ;(Array.isArray(m.globalTopics) ? m.globalTopics : []).forEach(function (tp) {
          if (tp && tp.topic) lookups.push({ key: 'topic:global:' + tp.topic, scope: 'global', scopeKey: '', topic: tp.topic })
        })
        ;(Array.isArray(m.workspaces) ? m.workspaces : []).forEach(function (w) {
          if (!w || !w.scopeKey) return
          ;(Array.isArray(w.topics) ? w.topics : []).forEach(function (tp) {
            if (tp && tp.topic) lookups.push({ key: 'topic:ws:' + w.scopeKey + ':' + tp.topic, scope: 'workspace', scopeKey: w.scopeKey, topic: tp.topic })
          })
        })
        var pending = lookups.filter(function (l) { return topicContentCache.current[l.key] === undefined })
        if (pending.length === 0) return undefined
        pending.forEach(function (l) { topicContentCache.current[l.key] = null })
        var cancelled = false
        Promise.all(pending.map(function (l) {
          var params = ['view=topic', 'scope=' + l.scope, 'topic=' + encodeURIComponent(l.topic)]
          if (l.scope === 'workspace') params.push('scopeKey=' + encodeURIComponent(l.scopeKey))
          if (cwd) params.push('cwd=' + encodeURIComponent(cwd))
          return fetch(API + '?' + params.join('&'))
            .then(function (r) { return r.json() })
            .then(function (payload) { return { key: l.key, content: payload && payload.ok !== false && typeof payload.content === 'string' ? payload.content : '' } })
            .catch(function () { return { key: l.key, content: '' } })
        })).then(function (results) {
          if (cancelled) return
          var patch = {}
          results.forEach(function (res) { patch[res.key] = res.content; topicContentCache.current[res.key] = res.content })
          setTopicContents(function (prev) { return Object.assign({}, prev, patch) })
        })
        return function () { cancelled = true }
      }, [cmdkOpen, data && data.muse, cwd])

      function settingsBroken() { return settingsError !== null && settingsError !== undefined }
      function nowMs() { return Date.now() }

      async function load(silent) {
        var request = loadSeq.current + 1
        loadSeq.current = request
        if (!silent) setPhase('loading')
        try {
          var qs = []
          if (typeof cwd === 'string' && cwd !== '') qs.push('cwd=' + encodeURIComponent(cwd))
          if (activeSessionId) qs.push('sessionId=' + encodeURIComponent(activeSessionId))
          var response = await fetch(API + (qs.length ? '?' + qs.join('&') : ''))
          var payload = await response.json()
          if (loadSeq.current !== request) return
          if (!payload || payload.ok !== true) {
            var broken = Boolean(payload && payload.code === 'settings_corrupt')
            if (payload && payload.status) setStatus(payload.status)
            setSettingsError(broken ? { message: errorTextOf(payload, t) } : null)
            if (payload && typeof payload.enabled === 'boolean') setEnabled(payload.enabled)
            else if (broken) setEnabled(false)
            setErrorText(errorTextOf(payload, t))
            setPhase('error')
            return
          }
          var settings = payload.settings || {}
          setData(payload)
          setSettingsError(null)
          setEnabled(payload.enabled !== false)
          settingsTruth.current.enabled = payload.enabled !== false
          settingsTruth.current.autoRecord = settings.autoRecord !== false
          settingsTruth.current.proactiveRecall = settings.proactiveRecall !== false
          settingsTruth.current.proactiveRerankEnabled = settings.proactiveRerankEnabled !== false
          settingsTruth.current.autoConsolidate = settings.autoConsolidate !== false
          settingsTruth.current.rawSlim = settings.rawSlim !== false
          var days = Number.isInteger(settings.trashDays) && settings.trashDays >= 0 ? settings.trashDays : 30
          setTrashDays(days)
          setTrashDraft(String(days))
          setStatus(payload.status || null)
          setPhase('ready')
          syncedDocEpoch.current = docEpoch
        } catch (error) {
          if (loadSeq.current !== request) return
          setErrorText(t('error_body'))
          setPhase('error')
        }
      }

      useEffect(function () {
        if (route === 'memory' && docEpoch !== syncedDocEpoch.current) {
          void load(true)
        }
      }, [route, docEpoch])

      useEffect(function () { void load(false) }, [cwd, activeSessionId])

      async function post(body) {
        var requestBody = Object.assign({}, body)
        if (typeof cwd === 'string' && cwd !== '') requestBody.cwd = cwd
        var response = await fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(requestBody) })
        return response.json()
      }



      // ---- Timeline fetching & mutations ----









      // ---- Toast (Spec 5.8 dynamic hold) ----
      var TOAST_UNDO_MS = 8000

      function clearToastTimer() {
        if (toastTimer.current !== null) { clearTimeout(toastTimer.current); toastTimer.current = null }
      }
      function dismissToastId(id) {
        setToast(function (prev) { return prev !== null && prev.id === id ? null : prev })
      }
      function armToastTimer(id, ms) {
        toastLeft.current = ms
        toastDeadline.current = Date.now() + ms
        toastTimer.current = setTimeout(function () {
          toastTimer.current = null
          if (!toastMounted.current) return
          dismissToastId(id)
        }, ms)
      }
      function showToast(text, options) {
        if (!toastMounted.current) return
        var opts = options || {}
        var undo = opts.undo || null
        var kind = opts.kind === 'error' ? 'error' : 'success'
        clearToastTimer()
        var id = toastSeq.current + 1
        toastSeq.current = id
        setToast({ id: id, kind: kind, text: text, undo: undo })
        if (kind === 'error') return
        var dynamicMs = Math.min(8000, Math.max(3000, String(text || '').length * 80))
        var ms = undo === null ? dynamicMs : TOAST_UNDO_MS
        if (toastHover.current || toastFocus.current) { toastLeft.current = ms; toastDeadline.current = 0; return }
        armToastTimer(id, ms)
      }
      function showError(text) { if (!text) return; showToast(text, { kind: 'error' }) }
      function clearToast() { clearToastTimer(); if (toastMounted.current) setToast(null) }
      function toastPausable() { return toast !== null && toast.kind !== 'error' }
      function holdToastTimer() {
        if (toastTimer.current === null) return
        var left = toastDeadline.current - Date.now()
        clearToastTimer()
        toastLeft.current = left > 0 ? left : 0
      }
      function enterToast() { toastHover.current = true; holdToastTimer() }
      function leaveToast() { toastHover.current = false; releaseToastHold() }
      function focusStaysInToast(event) {
        var next = event && event.relatedTarget
        if (!next || typeof next.closest !== 'function') return false
        return next.closest('.soul-toast') !== null
      }
      function focusToast() { toastFocus.current = true; holdToastTimer() }
      function blurToast(event) { if (focusStaysInToast(event)) return; toastFocus.current = false; releaseToastHold() }
      function releaseToastHold() {
        if (toastHover.current || toastFocus.current) return
        if (!toastPausable() || toastTimer.current !== null) return
        var id = toast.id
        if (toastLeft.current <= 0) { dismissToastId(id); return }
        armToastTimer(id, toastLeft.current)
      }
      function undoCountsOf(undo) {
        var restored = (undo && undo.restored) || {}
        var already = (undo && undo.already) || {}
        var failed = undo && Array.isArray(undo.failed) ? undo.failed : []
        var counts = {
          restored: (restored.memory ? 1 : 0) + ((restored.raws || []).length),
          already: (already.memory ? 1 : 0) + ((already.raws || []).length),
          missing: 0, other: 0, rest: 0,
        }
        for (var i = 0; i < failed.length; i += 1) {
          var reason = failed[i] ? failed[i].reason : null
          if (reason === 'missing') counts.missing += 1
          else if (reason === 'other_deletion') counts.other += 1
          else counts.rest += 1
        }
        return counts
      }
      function reportUndo(payload) {
        if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
        var undo = payload.undo || {}
        var counts = undoCountsOf(undo)
        var failedTotal = counts.missing + counts.other + counts.rest
        if (failedTotal > 0) {
          showError(t('forget_undo_partial', { 0: counts.restored, 1: counts.other, 2: counts.missing, 3: counts.rest }))
          return
        }
        if (counts.restored > 0 && counts.already > 0) showToast(t('forget_undo_done_mixed', { 0: counts.restored, 1: counts.already }))
        else if (counts.restored > 0) showToast(t('forget_undo_done'))
        else if (counts.already > 0) showToast(t('forget_undo_already'))
        else showError(t('forget_undo_expired'))
      }
      async function undoForgetHandle(undo) {
        if (undo === null || undo === undefined || toastUndoBusy.current) return
        toastUndoBusy.current = true
        toastFocus.current = false
        clearToast()
        try {
          var payload = await post({ op: 'undo-forget', handle: undo.handle })
          reportUndo(payload)
          await load(true); bumpRaws()
        } catch (error) {
          showError(t('action_failed', { 0: String(error && error.message || error) }))
        } finally { toastUndoBusy.current = false }
      }
      function renderToast() {
        var node = toast
        var undo = node.undo || null
        return h('div', {
          className: 'soul-toast',
          key: 'toast',
          role: 'alert',
          onMouseEnter: enterToast,
          onMouseLeave: leaveToast,
          onFocus: focusToast,
          onBlur: blurToast,
        },
          h('span', null, node.text),
          undo !== null ? h('button', { type: 'button', onClick: function () {
            if (typeof undo.onClick === 'function') { void undo.onClick(); return }
            void undoForgetHandle(undo)
          } }, (undo && typeof undo.label === 'string' && undo.label !== '') ? undo.label : t('undo')) : null,
          h('button', { className: 'soul-toast-close', type: 'button', title: t('toast_close'), 'aria-label': t('toast_close'), onClick: function () { toastHover.current = false; toastFocus.current = false; clearToast() } }, iconClose()))
      }

      // ---- Consolidation (Dry-Run -> Apply) ----
      async function openConsolidateModal(allWorkspaces, scopeKey) {
        var reqSeq = consModalSeq.current + 1
        consModalSeq.current = reqSeq
        var all = allWorkspaces === true
        var sk = typeof scopeKey === 'string' ? scopeKey.trim() : ''
        setConsState({ open: true, allWorkspaces: all, scopeKey: sk, loading: true, applying: false, report: null, error: '', snapshots: [], appliedReport: null, appliedSnapshotId: null, undoing: false })
        try {
          var req = { op: 'consolidate', dryRun: true, allWorkspaces: all }
          if (!all && sk) req.scopeKey = sk
          var payload = await post(req)
          if (consModalSeq.current !== reqSeq) return
          if (!payload || payload.ok !== true) {
            setConsState(function (prev) { return Object.assign({}, prev, { loading: false, error: errorTextOf(payload, t) }) })
            return
          }
          var snapshots = Array.isArray(payload.snapshots) ? payload.snapshots : []
          try {
            var snapPayload = await post(opBody('consolidate-snapshots', {}))
            if (consModalSeq.current !== reqSeq) return
            if (snapPayload && snapPayload.ok === true && Array.isArray(snapPayload.snapshots)) snapshots = snapPayload.snapshots
          } catch {}
          if (consModalSeq.current !== reqSeq) return
          setConsState(function (prev) { return Object.assign({}, prev, { loading: false, report: payload.report || null, error: '', snapshots: snapshots, appliedReport: null, appliedSnapshotId: null }) })
        } catch (error) {
          if (consModalSeq.current !== reqSeq) return
          setConsState(function (prev) { return Object.assign({}, prev, { loading: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }

      async function confirmConsolidate(selectedIds, options) {
        setConsState(function (prev) { return Object.assign({}, prev, { applying: true, error: '' }) })
        clearToast()
        try {
          var req = { op: 'consolidate', dryRun: false, allWorkspaces: consState.allWorkspaces }
          if (!consState.allWorkspaces && consState.scopeKey) req.scopeKey = consState.scopeKey
          if (Array.isArray(selectedIds)) req.selectedIds = selectedIds
          req.trashRetiredRaws = Boolean(options && options.trashRetiredRaws === true)
          var payload = await post(req)
          if (!payload || payload.ok !== true) {
            setConsState(function (prev) { return Object.assign({}, prev, { applying: false, error: errorTextOf(payload, t) }) })
            return
          }
          bumpDocs()
          if (payload.muse) {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
          }
          void load(true)
          var rep = payload.report || {}
          var d = Number(rep.deduplicated) || 0
          var s = Array.isArray(rep.shardedTopics) ? rep.shardedTopics.length : 0
          var f = Number(rep.factsSynced) || 0
          var tr = Number(rep.trashedRetiredRaws) || 0
          if (tr > 0) bumpRaws()
          showToast(d > 0 || s > 0 || f > 0 ? t('mind_consolidate_done', { 0: d, 1: s, 2: f }) : (tr > 0 ? t('mind_consolidate_trash_done', { 0: tr }) : t('mind_consolidate_noop')))
          setConsState(function (prev) {
            return Object.assign({}, prev, {
              applying: false,
              report: prev.report,
              snapshots: Array.isArray(payload.snapshots) ? payload.snapshots : prev.snapshots,
              appliedReport: rep,
              appliedSnapshotId: rep.snapshotId || payload.snapshotId || null,
              error: '',
            })
          })
        } catch (error) {
          setConsState(function (prev) { return Object.assign({}, prev, { applying: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }

      async function undoConsolidateSnapshot(snapshotId, kind) {
        if (!snapshotId) return
        setConsState(function (prev) { return Object.assign({}, prev, { undoing: true, error: '' }) })
        clearToast()
        try {
          var undoOp = kind === 'dream' ? 'dream-undo' : 'consolidate-undo'
          var payload = await post(opBody(undoOp, { snapshotId: snapshotId }))
          if (!payload || payload.ok !== true) {
            var undoError = errorTextOf(payload, t)
            setConsState(function (prev) { return Object.assign({}, prev, { undoing: false, error: undoError }) })
            showError(undoError)
            return
          }
          bumpDocs()
          bumpRaws()
          bumpDreamSnapshots()
          if (payload.muse) {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
          }
          showToast(t(kind === 'dream' ? 'mind_dream_undo_done' : 'mind_consolidate_undo_done'))
          setConsState(function (prev) {
            return prev.open
              ? Object.assign({}, prev, {
                  undoing: false,
                  snapshots: Array.isArray(payload.snapshots) ? payload.snapshots : prev.snapshots,
                  appliedReport: null,
                  appliedSnapshotId: null,
                  error: '',
                })
              : Object.assign({}, prev, {
                  undoing: false,
                  snapshots: Array.isArray(payload.snapshots) ? payload.snapshots : prev.snapshots,
                })
          })
          void load(true)
        } catch (error) {
          var catchMessage = t('action_failed', { 0: String(error && error.message || error) })
          setConsState(function (prev) { return Object.assign({}, prev, { undoing: false, error: catchMessage }) })
          showError(catchMessage)
        }
      }

      async function askUndoSnapshot(snapshotId) {
        if (!snapshotId) return
        try {
          var payload = await post(opBody('consolidate-snapshot-inspect', { snapshotId: snapshotId }))
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          var kind = payload.kind || 'consolidate'
          var files = Array.isArray(payload.files) ? payload.files : []
          var list = files.map(function (file) {
            var stLabel = snapshotFileStatusLabel(file, t)
            var rel = String((file && (file.relPath || file.path)) || '')
            var stats = file && file.stats ? file.stats : null
            var suffix = (file && file.unchanged === true) ? ''
              : (stats ? '（+' + (Number(stats.added) || 0) + ' -' + (Number(stats.removed) || 0) + '）' : '')
            return stLabel + ' · ' + rel + suffix
          })
          var note = kind === 'dream' ? t('mind_snapshot_undo_confirm_note_dream') : t('mind_snapshot_undo_confirm_note')
          var risk = payload.risk && typeof payload.risk === 'object' ? payload.risk : {}
          if (risk.hasNewerSnapshots || (Number(risk.postHashMismatchCount) || 0) > 0) {
            note = note + '\n' + t('mind_snapshot_diff_risk_warn')
          }
          setConfirmState({
            title: t('mind_snapshot_undo_confirm_title'),
            text: note,
            list: list,
            label: t('mind_snapshot_undo_confirm_btn'),
            danger: true,
            onConfirm: function () { return undoConsolidateSnapshot(snapshotId, kind) },
          })
        } catch (error) {
          showError(t('action_failed', { 0: String((error && error.message) || error) }))
        }
      }

      function setGlobalEnabled(next) {
        setEnabled(next)
        var rollback = function () { setEnabled(settingsTruth.current.enabled) }
        return runPostAction({
          post: post, body: { op: 'set-enabled', enabled: next }, t: t,
          onFail: function (payload) { rollback(); showError(errorTextOf(payload, t)) },
          onCatch: function (msg) { rollback(); showError(msg) },
          onOk: function () {
            settingsTruth.current.enabled = next
            notifyMindSync({ enabled: next })
            showToast(t(next ? 'mind_global_enabled_toast' : 'mind_global_paused_toast'))
          },
        })
      }

      function toggleEnabled() {
        if (settingsBroken()) return Promise.resolve()
        return setGlobalEnabled(!enabled)
      }

      function saveTrashDays() {
        var n = parseInt(trashDraft, 10)
        if (!isFinite(n) || n < 0) n = 0
        return runPostAction({
          setBusy: setTrashBusy, post: post, body: { op: 'set-trash-days', trashDays: n }, showError: showError, t: t,
          onOk: function (payload) {
            var saved = payload.settings && Number.isInteger(payload.settings.trashDays) ? payload.settings.trashDays : n
            setTrashDays(saved); setTrashDraft(String(saved))
            showToast(t('trash_days_saved', { 0: saved }))
            bumpRaws()
            void load(true)
          },
        })
      }

      function closeTrashModal() {
        trashModalSeq.current += 1
        setTrashModal(null)
      }

      async function openTrashModal(opts) {
        var req = opts || {}
        var mode = req.mode || 'purge-all'
        if (trashBusy) return
        var seq = trashModalSeq.current + 1
        trashModalSeq.current = seq
        if (mode === 'restore-all') {
          var restoreCount = Number(req.count) || 0
          if (restoreCount === 0) {
            showToast(t('raw_deleted_empty'))
            return
          }
          setTrashModal({
            open: true,
            mode: 'restore-all',
            total: restoreCount,
            purgeable: 0,
            citedCount: 0,
            forceCited: false,
            error: '',
          })
          return
        }
        var body = { op: 'purge-trash', dryRun: true }
        if (mode === 'purge-batch' && Array.isArray(req.ids) && req.ids.length > 0) {
          body.ids = req.ids.slice()
        } else if (mode === 'purge-single' && req.row && req.row.id) {
          body.ids = [req.row.id]
        }
        try {
          var payload = await post(body)
          if (trashModalSeq.current !== seq) return
          if (!payload || payload.ok !== true) {
            showError(errorTextOf(payload, t))
            return
          }
          var total = Number(payload.total) || 0
          if (total === 0) {
            showToast(t('raw_deleted_empty'))
            return
          }
          setTrashModal({
            open: true,
            mode: mode,
            ids: Array.isArray(body.ids) ? body.ids.slice() : null,
            total: total,
            purgeable: Number(payload.purgeable) || 0,
            citedCount: Number(payload.citedCount) || 0,
            citingFactCount: Number(payload.citingFactCount) || (req.row && Array.isArray(req.row.citedFacts) && req.row.citedFacts.length > 0 ? req.row.citedFacts.length : (Number(req.row && req.row.factRefCount) || Number(payload.citedCount) || 0)),
            trashDays: payload.trashDays,
            settingsBroken: payload.settingsBroken === true,
            forceCited: false,
            error: '',
          })
        } catch (error) {
          if (trashModalSeq.current !== seq) return
          showError(t('action_failed', { 0: String((error && error.message) || error) }))
        }
      }

      async function confirmTrashModal() {
        var m = trashModal
        if (!m || !m.open || trashBusy) return
        setTrashBusy(true)
        setTrashModal(function (prev) { return prev ? Object.assign({}, prev, { error: '' }) : prev })
        try {
          var body
          if (m.mode === 'restore-all') {
            body = { op: 'restore-raw', all: true }
          } else {
            var includeCited = m.mode === 'purge-single' ? true : m.forceCited === true
            body = { op: 'purge-trash', includeCited: includeCited }
            if (Array.isArray(m.ids) && m.ids.length > 0) body.ids = m.ids.slice()
          }
          var payload = await post(body)
          if (!payload || payload.ok !== true) {
            var msg = errorTextOf(payload, t)
            setTrashModal(function (prev) { return prev ? Object.assign({}, prev, { error: msg }) : prev })
            return
          }
          trashModalSeq.current += 1
          setTrashModal(null)
          if (m.mode === 'restore-all') {
            showToast(t('trash_restored_all', { 0: Number(payload.restored) || 0 }))
          } else {
            var purged = Number(payload.purged) || 0
            var skippedCited = Number(payload.skippedCited) || 0
            showToast(skippedCited > 0 ? t('trash_cleared_skipped', { 0: purged, 1: skippedCited }) : t('trash_cleared', { 0: purged }))
            if (body.includeCited === true && purged > 0 && Number(m.citedCount) > 0) bumpDocs()
          }
          setTrashActionEpoch(function (n) { return n + 1 })
          bumpRaws()
          void load(true)
        } catch (error) {
          var catchMsg = t('action_failed', { 0: String((error && error.message) || error) })
          setTrashModal(function (prev) { return prev ? Object.assign({}, prev, { error: catchMsg }) : prev })
        } finally {
          setTrashBusy(false)
        }
      }



      function closeConfirm(restoreFocus) {
        var opener = confirmOpener.current
        confirmOpener.current = null
        confirmWasOpen.current = false
        confirmDialogRef.current = null
        setConfirmState(null)
        if (restoreFocus !== false) restoreFocusTo(opener)
      }

      // ---- Documents Page ----

      // ---- Settings Page (Spec 4.2 PreferenceRow) ----

      // ---- Quotes & Engineering Digests Page ----


      // ---- Command Palette items ----
      var cmdkItems = useMemo(function () {
        var list = []
        var actGrp = t('mind_cmdk_group_actions')
        var docGrp = t('mind_cmdk_group_docs')
        var navGrp = t('mind_cmdk_group_nav')
        list.push({ id: 'act-consolidate', group: actGrp, label: t('mind_consolidate_btn'), sub: t('mind_consolidate_title'), keywords: 'consolidate tidy slim 整理 瘦身 去重', run: function () { void openConsolidateModal(false) } })
        list.push({ id: 'act-new-topic', group: actGrp, label: t('mind_topic_new'), sub: t('mind_topic_scope_global'), keywords: 'topic shard new 新建 专题', run: function () { navigate({ route: 'memory', newTopic: { scope: 'global', scopeKey: '', workspaceName: '' } }) } })
        var m = data && data.muse
        if (m) {
          list.push({ id: 'doc-id', group: docGrp, label: 'IDENTITY.md', sub: t('mind_doc_identity_sub'), keywords: 'identity 人设 身份', content: (m.identity && m.identity.content) || '', run: function () { navigate({ route: 'memory', docKey: 'identity' }) } })
          list.push({ id: 'doc-soul', group: docGrp, label: 'SOUL.md', sub: t('muse_card_soul'), keywords: 'soul 原则 风格', content: (m.soul && m.soul.content) || '', run: function () { navigate({ route: 'memory', docKey: 'soul' }) } })
          list.push({ id: 'doc-gm', group: docGrp, label: 'MEMORY.md', sub: t('muse_card_global'), keywords: 'memory global 全体 记忆', content: (m.globalMemory && m.globalMemory.content) || '', run: function () { navigate({ route: 'memory', docKey: 'global-memory' }) } })
          ;(Array.isArray(m.globalTopics) ? m.globalTopics : []).forEach(function (tp) {
            list.push({ id: 'tp-g-' + tp.topic, group: docGrp, label: tp.topic, sub: t('mind_topic_scope_global'), keywords: 'topic 专题 ' + tp.topic, content: topicContents['topic:global:' + tp.topic] || '', run: function () { navigate({ route: 'memory', docKey: 'topic:global:' + tp.topic }) } })
          })
          ;(Array.isArray(m.workspaces) ? m.workspaces : []).forEach(function (w) {
            var wName = w.workspaceName || w.scopeKey
            list.push({ id: 'doc-ws-' + w.scopeKey, group: docGrp, label: wName + ' / MEMORY.md', sub: t('mind_group_workspaces'), keywords: 'workspace project ' + wName, content: w.content || '', run: function () { navigate({ route: 'memory', docKey: 'ws:' + w.scopeKey }) } })
            ;(Array.isArray(w.topics) ? w.topics : []).forEach(function (tp) {
              list.push({ id: 'tp-w-' + w.scopeKey + '-' + tp.topic, group: docGrp, label: wName + ' / ' + tp.topic, sub: t('mind_topics_label'), keywords: 'topic ' + wName + ' ' + tp.topic, content: topicContents['topic:ws:' + w.scopeKey + ':' + tp.topic] || '', run: function () { navigate({ route: 'memory', docKey: 'topic:ws:' + w.scopeKey + ':' + tp.topic }) } })
            })
          })
        }
        list.push({ id: 'nav-docs', group: navGrp, label: t('muse_tab_docs'), sub: '', keywords: 'docs 文档', run: function () { setRoute('memory') } })
        list.push({ id: 'nav-tl', group: navGrp, label: t('muse_tab_timeline'), sub: '', keywords: 'timeline facts 时间线 事实', run: function () { setRoute('timeline') } })
        list.push({ id: 'nav-raws', group: navGrp, label: t('muse_tab_raws'), sub: '', keywords: 'quotes raw digests 原话 摘要', run: function () { setRoute('raws') } })
        list.push({ id: 'nav-set', group: navGrp, label: t('muse_tab_settings'), sub: '', keywords: 'settings 设置', run: function () { setRoute('settings') } })
        return list
      }, [data && data.muse, t, topicContents])

      // ---- Cross-view channels ----
      var VIEW_ROUTES = ['memory', 'timeline', 'raws', 'settings']
      var [visited, setVisited] = useState({ memory: true })
      useEffect(function () {
        setVisited(function (prev) { return prev[route] ? prev : Object.assign({}, prev, { [route]: true }) })
      }, [route])
      var [intent, setIntent] = useState(null)
      var intentSeq = useRef(0)
      function navigate(patch) {
        var next = Object.assign({ seq: intentSeq.current + 1 }, patch)
        intentSeq.current = next.seq
        if (typeof patch.route === 'string') setRoute(patch.route)
        setIntent(next)
      }
      var [rawsEpoch, setRawsEpoch] = useState(0)
      var [docEpoch, setDocEpoch] = useState(0)
      var [timelineEpoch, setTimelineEpoch] = useState(0)
      var syncedDocEpoch = useRef(0)
      function bumpRaws() { setRawsEpoch(function (n) { return n + 1 }) }
      function bumpDocs(options) {
        setDocEpoch(function (n) { return n + 1 })
        if (!(options && options.timeline === false)) setTimelineEpoch(function (n) { return n + 1 })
      }

      function consumeIntent(seq) {
        setIntent(function (prev) { return prev !== null && prev.seq === seq ? null : prev })
      }

      function viewProps(name) {
        return {
          key: 'view-' + name,
          active: route === name,
          hidden: route !== name,
          t: t,
          cwd: cwd,
          data: data,
          setData: setData,
          enabled: enabled,
          status: status,
          settingsError: settingsError,
          settingsBroken: settingsBroken,
          phase: phase,
          errorText: errorText,
          load: load,
          post: post,
          showToast: showToast,
          showError: showError,
          clearToast: clearToast,
          setConfirmState: setConfirmState,
          openConsolidateModal: openConsolidateModal,
          navigate: navigate,
          toggleEnabled: toggleEnabled,
          settingsTruth: settingsTruth,
          intent: intent,
          rawsEpoch: rawsEpoch,
          docEpoch: docEpoch,
          timelineEpoch: timelineEpoch,
          bumpRaws: bumpRaws,
          bumpDocs: bumpDocs,
          trashDays: trashDays,
          trashDraft: trashDraft,
          setTrashDraft: setTrashDraft,
          trashBusy: trashBusy,
          trashActionEpoch: trashActionEpoch,
          saveTrashDays: saveTrashDays,
          openTrashModal: openTrashModal,
          nowMs: nowMs,
          onJumpRaw: function (raw) { navigate({ route: 'raws', rawId: raw.id, clearQuery: true }) },
          onUndoImportSnapshot: function (snapshotId) { return undoConsolidateSnapshot(snapshotId) },
          onUndoSnapshot: function (snapshotId) { return askUndoSnapshot(snapshotId) },
          dreamSnapshotEpoch: dreamSnapshotEpoch,
          onIntentConsumed: consumeIntent,
        }
      }

      function renderContent() {
        // Visited views stay mounted (hidden) so unsaved drafts and selections survive a tab switch.
        var order = [route].concat(VIEW_ROUTES.filter(function (name) { return name !== route && visited[name] }))
        return order.map(function (name) {
          if (name === 'timeline') return h(TimelineView, viewProps(name))
          if (name === 'raws') return h(RawsView, viewProps(name))
          if (name === 'settings') return h(SettingsView, viewProps(name))
          return h(DocsView, viewProps(name))
        })
      }

      var overlays = []
      if (trashModal !== null && trashModal.open) {
        overlays.push(h(TrashActionModal, {
          key: 'trash-action',
          state: trashModal,
          busy: trashBusy,
          dialogRef: trashDialogRef,
          t: t,
          onClose: closeTrashModal,
          onToggleForce: function (checked) {
            setTrashModal(function (prev) { return prev ? Object.assign({}, prev, { forceCited: checked }) : prev })
          },
          onConfirm: function () { void confirmTrashModal() },
        }))
      }
      if (confirmState !== null) {
        overlays.push(h(ConfirmModalView, { key: 'confirm', confirmState: confirmState, confirmDialogRef: confirmDialogRef, onClose: closeConfirm, t: t }))
      }
      if (consState.open) {
        overlays.push(h(ConsolidateModalView, {
          key: 'consolidate',
          state: consState,
          dialogRef: consDialogRef,
          t: t,
          post: post,
          onClose: function () { setConsState(function (prev) { return Object.assign({}, prev, { open: false }) }) },
          onScopeChange: function (all) { void openConsolidateModal(all, consState.scopeKey) },
          onConfirm: function (selectedIds, options) { void confirmConsolidate(selectedIds, options) },
          onUndoSnapshot: function (snapshotId) { void askUndoSnapshot(snapshotId) },
        }))
      }
      if (cmdkOpen) {
        overlays.push(h(CommandPaletteModal, {
          key: 'cmdk',
          open: cmdkOpen,
          dialogRef: cmdkDialogRef,
          items: cmdkItems,
          t: t,
          onOpenTimeline: function (row, term) {
            var qv = ((row && row.subject ? String(row.subject) : '') + (row && row.predicate ? ' ' + String(row.predicate) : '')).trim()
            navigate({ route: 'timeline', factQuery: qv || term || '', factId: row && row.id ? row.id : null })
          },
          onOpenRaw: function (row) {
            if (!row || !row.id) return
            navigate({ route: 'raws', rawId: row.id, clearQuery: true })
          },
          onOpenDigest: function (row, term) {
            if (!row || !row.id) return
            navigate({ route: 'raws', rawRole: 'digests', digestQuery: term || '', digestId: row.id })
          },
          onClose: function () { setCmdkOpen(false) },
        }))
      }
      if (toast !== null) overlays.push(renderToast())

      return h('div', { className: 'soul-root' },
        h('header', { className: 'soul-wb-topbar' },
          h('nav', { className: 'soul-wb-tabs', role: 'tablist' },
            [
              ['memory', 'muse_tab_docs'],
              ['timeline', 'muse_tab_timeline'],
              ['raws', 'muse_tab_raws'],
              ['settings', 'muse_tab_settings'],
            ].map(function (pair) {
              var activeTab = route === pair[0]
              return h('button', { key: pair[0], type: 'button', role: 'tab', 'aria-selected': activeTab ? 'true' : 'false', className: 'soul-wb-tab' + (activeTab ? ' active' : ''), onClick: function () { setRoute(pair[0]) } }, t(pair[1]))
            })),
          h('div', { className: 'soul-wb-top-right' },
            h('button', {
              type: 'button',
              className: 'soul-cmdk-btn',
              'aria-label': t('mind_cmdk_trigger') + ' (Ctrl+K)',
              title: t('mind_cmdk_trigger') + ' (Ctrl+K)',
              onClick: function () { setCmdkOpen(true) },
            }, iconSearch(), h('span', { className: 'soul-cmdk-lbl' }, t('mind_cmdk_trigger')), h('span', { className: 'soul-kbd', 'aria-hidden': 'true' }, 'Ctrl K')),
            h('button', {
              type: 'button',
              className: 'soul-muse-status-pill' + (enabled ? ' on' : ' paused'),
              disabled: settingsBroken(),
              title: t('enable_memory'),
              onClick: function () { if (!settingsBroken()) void toggleEnabled() },
            },
              h('span', { className: 'soul-muse-status-dot', 'aria-hidden': 'true' }),
              enabled ? t('muse_status_on') : t('muse_status_off')))),
        h(StatusBarView, { status: status, t: t }),
        h(RemindersBarView, {
          reminders: data && data.reminders,
          t: t,
          onTidyAll: function () { void openConsolidateModal(true) },
          onTidy: function (rem) {
            var isWsReminder = rem && (rem.scope === 'workspace' || rem.scope === 'project')
            var sk = isWsReminder && typeof rem.scopeKey === 'string' && rem.scopeKey !== '' && rem.scopeKey !== 'person' ? rem.scopeKey : ''
            void openConsolidateModal(false, sk)
          },
        }),
        h('main', { className: 'soul-content' }, renderContent()),
        overlays)
    }

    function MindRightTabTitle(props) {
      var p = props || {}
      var t = typeof p.t === 'function' ? p.t : localT
      return h('span', null, t('mind_right_tab'))
    }

    function MindRightTab(props) {
      var p = props || {}
      var t = typeof p.t === 'function' ? p.t : localT
      var sessionId = typeof p.sessionId === 'string' ? p.sessionId : ''
      var propCwd = workspaceOf(p) || ''
      if (propCwd !== '') sharedMindCwd = propCwd
      var [muse, setMuse] = useState(null)
      var [memEnabled, setMemEnabled] = useState(true)
      var [expandedKey, setExpandedKey] = useState(null)
      var [docsOpen, setDocsOpen] = useState(true)
      var [openActId, setOpenActId] = useState(null)
      var [loading, setLoading] = useState(false)
      var [noteText, setNoteText] = useState('')
      var [noteTarget, setNoteTarget] = useState(function () {
        var saved = readPref('dsh_memora_quick_target', '')
        return saved === 'workspace' || saved === 'global' ? saved : ''
      })
      var [noteBusy, setNoteBusy] = useState(false)
      var [quickDone, setQuickDone] = useState(null)
      var [inspError, setInspError] = useState('')
      var [inspNotice, setInspNotice] = useState('')
      var [vectorState, setVectorState] = useState('')
      var [vectorRebuild, setVectorRebuild] = useState(null)
      var [rerankState, setRerankState] = useState(null)
      var [revertBusyId, setRevertBusyId] = useState(null)
      var [recalled, setRecalled] = useState([])
      var [hasRecalled, setHasRecalled] = useState(false)
      var [sessionMode, setSessionMode] = useState('normal')
      var [recallOpen, setRecallOpen] = useState(true)
      var [recallBusyId, setRecallBusyId] = useState(null)
      var [modeBusy, setModeBusy] = useState(false)
      var [topicsExpanded, setTopicsExpanded] = useState(false)
      var [pinnedChangeByDoc, setPinnedChangeByDoc] = useState({})
      var [docRevertErrByDoc, setDocRevertErrByDoc] = useState({})
      useEffect(function () {
        setTopicsExpanded(false)
        setDocRevertErrByDoc({})
      }, [propCwd])
      var noticeTimer = useRef(null)
      var quickDoneTimer = useRef(null)
      var lastFetchAtRef = useRef(0)
      var inspectorSeq = useRef(0)
      var tabVisible = p.tabVisible !== false && !(p.tab && p.tab.visible === false)

      async function fetchInspector(force, silent) {
        var now = Date.now()
        if (!force && lastFetchAtRef.current > 0 && now - lastFetchAtRef.current < 2000) return
        lastFetchAtRef.current = now
        var reqSeq = inspectorSeq.current + 1
        inspectorSeq.current = reqSeq
        if (!silent) setLoading(true)
        try {
          var params = ['view=inspector']
          var targetCwd = propCwd || sharedMindCwd
          if (targetCwd) params.push('cwd=' + encodeURIComponent(targetCwd))
          if (sessionId) params.push('sessionId=' + encodeURIComponent(sessionId))
          var res = await fetch(API + '?' + params.join('&'), { credentials: 'same-origin' })
          var json = await res.json()
          if (inspectorSeq.current !== reqSeq) return
          if (json && json.ok) {
            if (json.muse) setMuse(json.muse)
            if (typeof json.enabled === 'boolean') setMemEnabled(json.enabled)
            if (json.vector && typeof json.vector === 'object') {
              if (typeof json.vector.state === 'string') setVectorState(json.vector.state)
              setVectorRebuild(json.vector.rebuilding === true
                ? { done: Number(json.vector.doneCount) || 0, total: Number(json.vector.totalCount) || 0 }
                : null)
              setRerankState(json.vector.rerank && typeof json.vector.rerank === 'object' ? json.vector.rerank : null)
            }
            if (Array.isArray(json.recalled)) {
              setHasRecalled(true)
              setRecalled(json.recalled)
            }
            if (typeof json.sessionMode === 'string' && json.sessionMode !== '') setSessionMode(json.sessionMode)
          }
        } catch {} finally { if (!silent && inspectorSeq.current === reqSeq) setLoading(false) }
      }

      useEffect(function () { if (tabVisible) void fetchInspector(true) }, [tabVisible, sessionId, propCwd])
      useEffect(function () {
        if (!tabVisible) return
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
        var onFocus = function () { void fetchInspector(false, true) }
        window.addEventListener('focus', onFocus)
        return function () { window.removeEventListener('focus', onFocus) }
      }, [tabVisible, sessionId, propCwd])
      useEffect(function () {
        if (!tabVisible) return undefined
        if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return undefined
        var timer = window.setInterval(function () {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          void fetchInspector(false, true)
        }, 10000)
        return function () { if (typeof window.clearInterval === 'function') window.clearInterval(timer) }
      }, [tabVisible, sessionId, propCwd])
      useEffect(function () {
        var listener = function (nextMuse, nextEnabled) {
          if (nextMuse) setMuse(nextMuse)
          if (typeof nextEnabled === 'boolean') setMemEnabled(nextEnabled)
        }
        sharedMindListeners.push(listener)
        return function () {
          var idx = sharedMindListeners.indexOf(listener)
          if (idx >= 0) sharedMindListeners.splice(idx, 1)
        }
      }, [])

      useEffect(function () {
        return function () {
          if (noticeTimer.current !== null) { clearTimeout(noticeTimer.current); noticeTimer.current = null }
          if (quickDoneTimer.current !== null) { clearTimeout(quickDoneTimer.current); quickDoneTimer.current = null }
        }
      }, [])

      function flashInspNotice(text) {
        setInspNotice(text)
        if (noticeTimer.current !== null) clearTimeout(noticeTimer.current)
        noticeTimer.current = setTimeout(function () {
          noticeTimer.current = null
          setInspNotice('')
        }, 4000)
      }

      function clearQuickDoneTimer() {
        if (quickDoneTimer.current !== null) { clearTimeout(quickDoneTimer.current); quickDoneTimer.current = null }
      }

      function chooseNoteTarget(val) {
        if (val !== 'workspace' && val !== 'global') return
        setNoteTarget(val)
        writePref('dsh_memora_quick_target', val)
      }

      async function setGlobalEnabledInline(next) {
        var prev = memEnabled
        setInspError('')
        setMemEnabled(next)
        try {
          var res = await fetch(API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'set-enabled', enabled: next }),
          })
          var json = await res.json()
          if (!json || !json.ok) { setMemEnabled(prev); setInspError(errorTextOf(json, t)); return }
          notifyMindSync({ enabled: next })
          flashInspNotice(t(next ? 'mind_global_enabled_toast' : 'mind_global_paused_toast'))
        } catch (error) {
          setMemEnabled(prev)
          setInspError(t('action_failed', { 0: String((error && error.message) || error) }))
        }
      }

      function onStatusPillClick() {
        void setGlobalEnabledInline(!memEnabled)
      }

      function shortTime(ts) {
        if (!ts) return ''
        var d = new Date(ts)
        return String(d.getMonth() + 1).padStart(2, '0') + '.' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
      }

      function postMindOp(payload) { return apiPost(payload, { credentials: 'same-origin' }) }

      async function submitQuickNote() {
        var text = noteText.trim()
        if (text === '' || noteBusy) return
        clearQuickDoneTimer()
        setQuickDone(null)
        setNoteBusy(true); setInspError('')
        try {
          var json = await postMindOp({ op: 'quick-note', target: quickTarget, text: text, cwd: propCwd || sharedMindCwd })
          if (!json || json.ok !== true) { setInspError(errorTextOf(json, t)); return }
          setNoteText('')
          if (json.muse) setMuse(json.muse)
          notifyMindSync({ muse: json.muse, enabled: memEnabled })
          if (!json.muse) void fetchInspector(true)
          var savedTarget = json.target === 'workspace' || json.target === 'global' ? json.target : quickTarget
          var savedLabel = savedTarget === 'workspace' ? t('mind_quick_target_ws') : t('mind_quick_target_global')
          var savedTargetKey = typeof json.targetKey === 'string' && json.targetKey !== ''
            ? json.targetKey
            : (savedTarget === 'workspace' ? 'ws:' + ((ws && ws.scopeKey) || '') : 'global-memory')
          setQuickDone({
            text: t('mind_quick_saved', { 0: savedLabel }),
            targetKey: savedTargetKey,
            activityId: json.activityId !== undefined ? json.activityId : null,
          })
          clearQuickDoneTimer()
          quickDoneTimer.current = setTimeout(function () {
            quickDoneTimer.current = null
            setQuickDone(null)
          }, 6000)
        } catch (error) {
          setInspError(t('action_failed', { 0: String((error && error.message) || error) }))
        } finally { setNoteBusy(false) }
      }

      async function revertActivity(id, docTargetKey) {
        if (revertBusyId !== null) return
        setRevertBusyId(id); setInspError('')
        if (docTargetKey) {
          setDocRevertErrByDoc(function (prev) {
            var next = Object.assign({}, prev)
            delete next[docTargetKey]
            return next
          })
        }
        try {
          var json = await postMindOp({ op: 'revert-activity', id: id })
          if (!json || json.ok !== true) {
            var errMsg = errorTextOf(json, t)
            setInspError(errMsg)
            if (docTargetKey) {
              setDocRevertErrByDoc(function (prev) {
                var next = Object.assign({}, prev)
                next[docTargetKey] = errMsg
                return next
              })
            }
            return
          }
          if (docTargetKey) {
            setPinnedChangeByDoc(function (prev) {
              var next = Object.assign({}, prev)
              next[docTargetKey] = id
              return next
            })
          }
          if (json.muse) setMuse(json.muse)
          notifyMindSync({ muse: json.muse, enabled: memEnabled })
          setOpenActId(null)
        } catch (error) {
          var msg = t('action_failed', { 0: String((error && error.message) || error) })
          setInspError(msg)
          if (docTargetKey) {
            setDocRevertErrByDoc(function (prev) {
              var next = Object.assign({}, prev)
              next[docTargetKey] = msg
              return next
            })
          }
        } finally { setRevertBusyId(null) }
      }

      async function changeSessionMode(mode) {
        if (!sessionId || modeBusy) return
        var prev = sessionMode
        setSessionMode(mode)
        setModeBusy(true)
        setInspError('')
        try {
          var json = await postMindOp(opBody('set-session-mode', { sessionId: sessionId, mode: mode }))
          if (!json || json.ok !== true) { setSessionMode(prev); setInspError(errorTextOf(json, t)); return }
          if (typeof json.mode === 'string' && json.mode !== '') setSessionMode(json.mode)
          var modeLabel = mode === 'read-only' ? t('mind_session_mode_read_only')
            : mode === 'no-recall' ? t('mind_session_mode_no_recall')
              : mode === 'paused' ? t('mind_session_mode_paused') : t('mind_session_mode_normal')
          flashInspNotice(t('mind_session_mode_saved', { 0: modeLabel }))
        } catch (error) {
          setSessionMode(prev)
          setInspError(t('action_failed', { 0: String((error && error.message) || error) }))
        } finally { setModeBusy(false) }
      }

      async function retireRecalled(item) {
        if (!item || recallBusyId !== null) return
        var opName = item.kind === 'raw' ? 'retire-raw' : item.kind === 'fact' ? 'fact-retract' : item.kind === 'digest' ? 'digest-retire' : ''
        if (opName === '') return
        setRecallBusyId(item.id)
        setInspError('')
        try {
          var json = await postMindOp(opBody(opName, { id: item.id }))
          if (!json || json.ok !== true) { setInspError(errorTextOf(json, t)); return }
          setRecalled(function (prev) {
            return (Array.isArray(prev) ? prev : []).filter(function (x) { return !(x && x.id === item.id && x.kind === item.kind) })
          })
          await fetchInspector(true)
        } catch (error) {
          setInspError(t('action_failed', { 0: String((error && error.message) || error) }))
        } finally { setRecallBusyId(null) }
      }

      async function muteRecalled(item) {
        if (!item || typeof item.ref !== 'string' || item.ref === '' || recallBusyId !== null) return
        var busyKey = 'mute:' + item.ref
        setRecallBusyId(busyKey)
        setInspError('')
        try {
          var json = await postMindOp(opBody('mute-recall-ref', { ref: item.ref }))
          if (!json || json.ok !== true) { setInspError(errorTextOf(json, t)); return }
          setRecalled(function (prev) {
            return (Array.isArray(prev) ? prev : []).filter(function (entry) { return !(entry && entry.ref === item.ref) })
          })
          flashInspNotice(t('mind_insp_recall_muted'))
        } catch (error) {
          setInspError(t('action_failed', { 0: String((error && error.message) || error) }))
        } finally {
          setRecallBusyId(null)
        }
      }

      var m = muse || {}
      var card = (m.identity && m.identity.card) || {}
      var ws = m.workspaceMemory || null
      var budgets = m.budgets || { globalMemory: 3000, workspaceMemory: 2000 }
      var activity = Array.isArray(m.activity) ? m.activity : []
      var quickTarget = ws ? (noteTarget === 'global' ? 'global' : 'workspace') : 'global'
      var quickPlaceholder = t('mind_quick_placeholder_target', {
        0: quickTarget === 'workspace' ? t('mind_quick_target_ws') : t('mind_quick_target_global'),
      })

      var FRESH_WINDOW_MS = 5 * 60 * 1000
      var nowTs = Date.now()
      var freshTargets = {}
      activity.forEach(function (item) {
        if (!item || item.reverted === true) return
        if (item.kind !== 'doc_write' && item.kind !== 'quick_note' && item.kind !== 'topic_write') return
        if (!Number.isFinite(item.ts) || nowTs - item.ts > FRESH_WINDOW_MS) return
        if (typeof item.target === 'string' && item.target !== '') freshTargets[item.target] = true
      })

      var docs = [
        { key: 'identity', targetKey: 'identity', name: 'IDENTITY.md', sub: card.name ? (card.name + (card.callUser ? ' · ' + card.callUser : '')) : t('mind_doc_identity_sub'), content: m.identity && typeof m.identity.content === 'string' ? m.identity.content : '', budget: null, disabled: false },
        { key: 'soul', targetKey: 'soul', name: 'SOUL.md', sub: t('muse_card_soul'), content: m.soul && typeof m.soul.content === 'string' ? m.soul.content : '', budget: null, disabled: false },
        { key: 'global-memory', targetKey: 'global-memory', name: 'MEMORY.md', sub: t('muse_card_global'), content: m.globalMemory && typeof m.globalMemory.content === 'string' ? m.globalMemory.content : '', budget: budgets.globalMemory || 3000, disabled: false },
        { key: 'workspace-memory', targetKey: ws && ws.scopeKey ? ('ws:' + ws.scopeKey) : 'workspace-memory', name: ws && ws.workspaceName ? (ws.workspaceName + ' / MEMORY.md') : t('muse_card_workspace'), sub: ws ? (ws.exists ? t('muse_card_workspace') : t('mind_ws_uncreated')) : t('muse_no_workspace'), content: ws && ws.exists && typeof ws.content === 'string' ? ws.content : '', budget: budgets.workspaceMemory || 2000, disabled: !ws },
      ]

      var pencilIcon = svg(['M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'], { w: 13, h: 13, sw: 1.8 })
      var chevIcon = svg(['M6 4l4 4-4 4'], { vb: '0 0 16 16', w: 12, h: 12, sw: 1.6 })
      var openIcon = svg(['M5 11L11 5M6.5 5H11v4.5'], { vb: '0 0 16 16', w: 12, h: 12, sw: 1.6 })
      var refreshIcon = svg(['M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3'], { vb: '0 0 16 16', w: 12, h: 12, sw: 1.6 })
      var actWriteIcon = svg(['M2.5 13.5h11M11 2.5l2.5 2.5L6 12.5 3 13l.5-3z'], { vb: '0 0 16 16', w: 12, h: 12, sw: 1.6 })
      var actSearchIcon = svg(['M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.5 10.5L14 14'], { vb: '0 0 16 16', w: 12, h: 12, sw: 1.6 })
      var actGuardIcon = svg(['M8 1.5l5.5 2v4.2c0 3-2.3 5.4-5.5 6.3-3.2-.9-5.5-3.3-5.5-6.3V3.5zM8 5.5v3M8 10.6v.1'], { vb: '0 0 16 16', w: 12, h: 12, sw: 1.6 })

      function isActivityRevertable(item) {
        if (!item || item.reverted === true) return false
        var d = item.detail || {}
        var m = item.kind === 'quick_note' ? 'append' : d.mode
        if (item.kind === 'quick_note') return true
        if (item.kind === 'dream' && typeof d.snapshotId === 'string' && d.snapshotId !== '') return true
        if (item.kind === 'doc_write' || item.kind === 'topic_write') {
          if (m === 'replace' || m === 'append' || m === 'upsert') return true
          if (m === 'text' && (d.canRevertText === true || (typeof d.prevText === 'string' && d.prevText.trim() !== '' && typeof d.postHash === 'string' && d.postHash !== ''))) return true
        }
        return false
      }

      function activityFileLabel(item) {
        var d = (item && item.detail) || {}
        var f = typeof d.file === 'string' ? d.file.trim() : ''
        if (f.indexOf('topics/') === 0) return '#' + f.slice(7).replace(/\.md$/i, '')
        if (f !== '') return f
        return ''
      }

      function activityDisplaySubtitle(item) {
        if (!item) return ''
        var base = String(item.subtitle || '')
        if (item.kind !== 'doc_write' && item.kind !== 'topic_write') return base
        var d = item.detail || {}
        var fileLabel = activityFileLabel(item)
        var modeLabel = d.mode === 'text' && d.existedBefore === false ? t('mind_act_created') : base
        if (fileLabel && modeLabel && modeLabel.indexOf(fileLabel) < 0) return fileLabel + ' · ' + modeLabel
        return modeLabel || fileLabel
      }

      function renderDiffLinesBlock(added, removed, addedCount, removedCount, maxEach) {
        var addList = Array.isArray(added) ? added.slice(0, maxEach) : []
        var remList = Array.isArray(removed) ? removed.slice(0, maxEach) : []
        if (addList.length === 0 && remList.length === 0) return null
        var totalAdd = Number.isInteger(addedCount) ? addedCount : addList.length
        var totalRem = Number.isInteger(removedCount) ? removedCount : remList.length
        var hiddenLines = Math.max(0, totalAdd - addList.length) + Math.max(0, totalRem - remList.length)
        var lineNodes = []
        remList.forEach(function (line, i) {
          lineNodes.push(h('div', { key: 'del-' + i, className: 'soul-insp-diff-line del' }, '- ' + String(line)))
        })
        addList.forEach(function (line, i) {
          lineNodes.push(h('div', { key: 'add-' + i, className: 'soul-insp-diff-line add' }, '+ ' + String(line)))
        })
        if (hiddenLines > 0) {
          lineNodes.push(h('div', { key: 'more', className: 'soul-insp-diff-more' }, t('mind_act_diff_more', { 0: hiddenLines })))
        }
        return h('div', { className: 'soul-insp-diff' }, lineNodes)
      }

      function latestChangeForDoc(targetKey) {
        if (!targetKey) return null
        var pinnedId = pinnedChangeByDoc[targetKey]
        var pinnedItem = null
        var newestUnreverted = null
        for (var i = 0; i < activity.length; i += 1) {
          var it = activity[i]
          if (!it || it.target !== targetKey) continue
          if (it.kind !== 'doc_write' && it.kind !== 'quick_note') continue
          if (pinnedId !== undefined && pinnedId !== null && it.id === pinnedId) pinnedItem = it
          if (newestUnreverted === null && it.reverted !== true) newestUnreverted = it
        }
        if (pinnedItem !== null) {
          if (newestUnreverted !== null && Number(newestUnreverted.id) > Number(pinnedItem.id)) return newestUnreverted
          return pinnedItem
        }
        return newestUnreverted
      }

      function renderDocChangeBox(doc) {
        var act = latestChangeForDoc(doc.targetKey)
        if (!act) return null
        var d = act.detail || {}
        var m = act.kind === 'quick_note' ? 'append' : d.mode
        var diffNode = null
        if (m === 'text') {
          diffNode = renderDiffLinesBlock(d.addedLines, d.removedLines, d.addedCount, d.removedCount, 4)
        } else if (m === 'replace' || (m === 'upsert' && typeof d.oldText === 'string' && d.oldText !== '')) {
          var oldArr = String(d.oldText || '').split(/\r?\n/).map(function (s) { return s.trim() }).filter(Boolean)
          var newArr = String(d.newText || '').split(/\r?\n/).map(function (s) { return s.trim() }).filter(Boolean)
          diffNode = renderDiffLinesBlock(newArr, oldArr, newArr.length, oldArr.length, 4)
        } else if (m === 'append' || m === 'upsert') {
          var appArr = String(d.appendText || d.newText || '').split(/\r?\n/).map(function (s) { return s.trim() }).filter(Boolean)
          diffNode = renderDiffLinesBlock(appArr, [], appArr.length, 0, 4)
        }
        var actorLabel = act.actor === 'user' ? t('mind_insp_actor_user') : t('mind_insp_actor_model')
        var canRev = isActivityRevertable(act)
        var docErr = docRevertErrByDoc[doc.targetKey] || ''
        return h('div', { className: 'soul-insp-change-box' + (act.reverted === true ? ' reverted' : '') },
          h('div', { className: 'soul-insp-change-head' },
            h('span', { className: 'soul-insp-change-title', title: String(act.title || '') }, t('mind_insp_recent_change') + ' · ' + actorLabel + (act.title ? ' · ' + String(act.title) : '')),
            h('span', { className: 'soul-insp-change-meta' }, shortTime(act.ts))),
          diffNode || h('div', { className: 'soul-insp-diff-more' }, String(d.prevCharCount || 0) + ' → ' + String(d.charCount || 0) + ' ' + t('muse_chars')),
          docErr ? h('div', { className: 'soul-insp-change-err', role: 'alert' }, docErr) : null,
          (canRev || act.reverted === true)
            ? h('div', { className: 'soul-insp-change-foot' },
                act.reverted === true
                  ? h('span', { className: 'soul-insp-act-tag' }, t('mind_act_reverted'))
                  : h('button', {
                      type: 'button',
                      className: 'soul-insp-act-revert',
                      disabled: revertBusyId === act.id,
                      onClick: function () { void revertActivity(act.id, doc.targetKey) },
                    }, revertBusyId === act.id ? t('mind_act_reverting') : t('mind_act_revert')))
            : null)
      }

      function docKeyForTarget(target) {
        if (target === 'identity' || target === 'soul' || target === 'global-memory') return target
        if (typeof target === 'string' && (target.indexOf('ws:') === 0 || target.indexOf('topic:') === 0)) return target
        return null
      }

      function actField(label, value) {
        return h('div', { className: 'soul-insp-act-field' },
          h('span', { className: 'soul-insp-act-label' }, label),
          h('pre', { className: 'soul-insp-act-pre' }, value))
      }

      function renderActivityBody(item) {
        var detail = item.detail && typeof item.detail === 'object' ? item.detail : {}
        var mode = item.kind === 'quick_note' ? 'append' : detail.mode
        var nodes = []
        if (item.kind === 'secret_blocked') {
          nodes.push(actField(t('mind_act_guard_target'), String(detail.target || '—')))
          nodes.push(actField(t('mind_act_guard_rule'), String(detail.rule || '—')))
        } else if (item.kind === 'search') {
          nodes.push(actField(t('mind_act_query'), String(detail.query || '')))
          if (Number.isFinite(detail.days) && detail.days > 0) {
            nodes.push(actField(t('mind_act_days', { 0: detail.days }), t('mind_act_hits', { 0: Number(detail.hits) || 0 })))
          } else {
            nodes.push(actField(t('mind_act_hits', { 0: Number(detail.hits) || 0 }), ''))
          }
          var rows = Array.isArray(detail.rows) ? detail.rows : []
          rows.forEach(function (row, index) {
            var meta = String(row.date || '') + ' · ' + (row.role === 'assistant' ? t('mind_role_assistant') : t('mind_role_user'))
            nodes.push(h('div', { key: String(row.id || index), className: 'soul-insp-act-hit' },
              h('span', { className: 'soul-insp-act-hit-meta' }, meta),
              h('span', { className: 'soul-insp-act-hit-text' }, String(row.text || ''))))
          })
        } else if (item.kind === 'consolidate') {
          var consolidatedShardCount = Array.isArray(detail.shardTargets) && detail.shardTargets.length > 0
            ? detail.shardTargets.length
            : (Array.isArray(detail.shardedTopics) ? detail.shardedTopics.length : 0)
          nodes.push(actField(
            t('mind_act_cons_summary'),
            t('mind_consolidate_done', {
              0: Number(detail.deduplicated) || 0,
              1: consolidatedShardCount,
              2: Number(detail.factsSynced) || 0,
            }),
          ))
          var shardEntries = []
          if (Array.isArray(detail.shardTargets) && detail.shardTargets.length > 0) {
            detail.shardTargets.forEach(function (entry, index) {
              if (!entry || typeof entry.slug !== 'string' || entry.slug === '') return
              var entryScopeKey = typeof entry.scopeKey === 'string' ? entry.scopeKey : ''
              var targetKey = entry.scope === 'workspace' && entryScopeKey !== ''
                ? 'topic:ws:' + entryScopeKey + ':' + entry.slug
                : 'topic:global:' + entry.slug
              shardEntries.push({ key: 'cs-' + targetKey + '-' + index, slug: entry.slug, targetKey: targetKey })
            })
          } else if (Array.isArray(detail.shardedTopics) && detail.shardedTopics.length > 0) {
            var activityScopeKey = ''
            if (typeof item.target === 'string') {
              if (item.target.indexOf('ws:') === 0) activityScopeKey = item.target.slice(3)
              else if (item.target.indexOf('topic:ws:') === 0) {
                var restTopicTarget = item.target.slice('topic:ws:'.length)
                var sepTopicTarget = restTopicTarget.indexOf(':')
                if (sepTopicTarget > 0) activityScopeKey = restTopicTarget.slice(0, sepTopicTarget)
              }
            }
            if (!activityScopeKey && detail && typeof detail.scopeKey === 'string' && detail.scopeKey !== '') activityScopeKey = detail.scopeKey
            detail.shardedTopics.forEach(function (slug, index) {
              var targetKey = activityScopeKey ? ('topic:ws:' + activityScopeKey + ':' + slug) : ('topic:global:' + slug)
              shardEntries.push({ key: 'cs-' + slug + '-' + index, slug: slug, targetKey: targetKey })
            })
          }
          if (shardEntries.length > 0) {
            nodes.push(h('div', { key: 'cons-shards', className: 'soul-insp-act-field' },
              h('span', { className: 'soul-insp-act-label' }, t('mind_act_cons_shards')),
              h('div', { className: 'soul-insp-topics-row' },
                shardEntries.map(function (entry) {
                  return h('button', {
                    key: entry.key,
                    type: 'button',
                    className: 'soul-insp-topic-btn',
                    onClick: function () { openWorkbenchDoc(entry.targetKey, 'preview') },
                  }, '#' + entry.slug)
                }))))
          }
        } else if (item.kind === 'dream') {
          if (typeof detail.summary === 'string' && detail.summary !== '') {
            nodes.push(actField(t('mind_act_dream_summary'), detail.summary))
          }
          var dreamUsageText = formatDreamUsage(detail.usage, t)
          if (dreamUsageText !== '') {
            nodes.push(actField(t('mind_act_dream_tokens'), dreamUsageText))
          }
        } else if (item.kind === 'fact_write') {
          nodes.push(actField(t('mind_act_fact_value'), String(detail.subject || '') + ' · ' + String(detail.predicate || '') + '：' + String(detail.object || '')))
        } else if (item.kind === 'doc_delete') {
          nodes.push(actField(t('mind_act_delete_target'), String(detail.topic || detail.scopeKey || item.target || '—')))
        } else if (item.kind === 'import') {
          nodes.push(actField(t('mind_act_import_summary'), String(item.subtitle || '')))
        } else if (mode === 'upsert') {
          if (typeof detail.oldText === 'string' && detail.oldText !== '') {
            nodes.push(actField(t('mind_act_before'), String(detail.oldText)))
            nodes.push(actField(t('mind_act_after'), String(detail.newText || '')))
          } else {
            if (typeof detail.section === 'string' && detail.section !== '') nodes.push(actField(t('mind_act_section'), detail.section))
            nodes.push(actField(t('mind_act_appended'), String(detail.appendText || detail.newText || '')))
          }
        } else if (mode === 'replace') {
          nodes.push(actField(t('mind_act_before'), String(detail.oldText || '')))
          nodes.push(actField(t('mind_act_after'), String(detail.newText || '')))
        } else if (mode === 'append') {
          if (typeof detail.section === 'string' && detail.section !== '') nodes.push(actField(t('mind_act_section'), detail.section))
          nodes.push(actField(t('mind_act_appended'), String(detail.appendText || '')))
        } else if (item.kind === 'doc_write' || item.kind === 'topic_write') {
          var textDiffNode = renderDiffLinesBlock(detail.addedLines, detail.removedLines, detail.addedCount, detail.removedCount, 8)
          if (textDiffNode) {
            var addC = Number.isInteger(detail.addedCount) ? detail.addedCount : (Array.isArray(detail.addedLines) ? detail.addedLines.length : 0)
            var remC = Number.isInteger(detail.removedCount) ? detail.removedCount : (Array.isArray(detail.removedLines) ? detail.removedLines.length : 0)
            nodes.push(h('div', { key: 'text-diff', className: 'soul-insp-act-field' },
              h('span', { className: 'soul-insp-act-lbl' }, t('mind_act_diff_title') + ' · ' + t('mind_act_diff_summary', { 0: addC, 1: remC }) + '（' + String(detail.prevCharCount || 0) + ' → ' + String(detail.charCount || 0) + ' ' + t('muse_chars') + '）'),
              textDiffNode))
          } else {
            nodes.push(actField(t('mind_act_chars'), String(detail.prevCharCount || 0) + ' → ' + String(detail.charCount || 0) + ' ' + t('muse_chars')))
          }
          if (detail.truncatedInPrompt === true) nodes.push(h('div', { className: 'soul-insp-act-note' }, t('mind_act_truncated')))
        }
        var revertable = isActivityRevertable(item)
        var editKey = docKeyForTarget(item.target)
        var isFactAct = item.kind === 'fact_write'
        if (revertable || editKey || isFactAct) {
          nodes.push(h('div', { className: 'soul-insp-act-foot' },
            revertable
              ? h('button', { type: 'button', className: 'soul-insp-act-revert', disabled: revertBusyId === item.id, onClick: function () { void revertActivity(item.id) } }, revertBusyId === item.id ? t('mind_act_reverting') : t('mind_act_revert'))
              : null,
            isFactAct
              ? h('button', { type: 'button', className: 'soul-insp-link', onClick: function () { openWorkbenchTarget({ route: 'timeline', factQuery: String(detail.subject || '') }) } }, t('mind_insp_view_timeline') + ' →')
              : (editKey
                  ? h('button', { type: 'button', className: 'soul-insp-link', onClick: function () { openWorkbenchDoc(editKey, 'edit') } }, t('mind_edit_in_workbench') + ' →')
                  : null)))
        }
        return nodes
      }

      var globalTopics = Array.isArray(m.globalTopics) ? m.globalTopics : []
      var wsTopics = ws && Array.isArray(ws.topics) ? ws.topics : []
      var activeTopics = []
      globalTopics.forEach(function (tp) { if (tp && tp.topic) activeTopics.push({ key: 'topic:global:' + tp.topic, label: tp.topic, scopeLabel: t('muse_card_global') }) })
      wsTopics.forEach(function (tp) { if (tp && tp.topic && ws && ws.scopeKey) activeTopics.push({ key: 'topic:ws:' + ws.scopeKey + ':' + tp.topic, label: tp.topic, scopeLabel: (ws.workspaceName || t('muse_card_workspace')) }) })
      var SIDEBAR_TOPICS_LIMIT = 6
      var visibleTopics = topicsExpanded || activeTopics.length <= SIDEBAR_TOPICS_LIMIT ? activeTopics : activeTopics.slice(0, SIDEBAR_TOPICS_LIMIT)
      var hiddenTopicsCount = activeTopics.length - visibleTopics.length
      var budgetNeedsTidy = docs.some(function (d) {
        if (d.disabled || d.budget === null) return false
        return Array.from(d.content).length >= Math.round(d.budget * 0.85)
      })
      var rerankDegraded = !!(rerankState && rerankState.state === 'unavailable')
      var recallHealthy = !vectorRebuild && !rerankDegraded && (!vectorState || vectorState === 'ready' || vectorState === 'idle')
      var recallIndexLabel = vectorRebuild
        ? t('mind_set_embed_rebuilding', { 0: vectorRebuild.done, 1: vectorRebuild.total })
        : rerankDegraded
          ? t('mind_set_rerank_status_off')
          : recallHealthy
            ? t('mind_set_recall_index_ready')
            : (vectorState === 'loading' || vectorState === 'initializing' || vectorState === 'warming')
              ? t('mind_set_recall_index_loading')
              : t('mind_set_recall_index_off')

      return h('div', { className: 'soul-insp-root' },
        h('header', { className: 'soul-insp-head' },
          h('div', { className: 'soul-insp-head-left' },
            h('button', { type: 'button', role: 'switch', 'aria-checked': memEnabled ? 'true' : 'false', className: 'soul-muse-status-pill' + (memEnabled ? ' on' : ' paused'), onClick: onStatusPillClick },
              h('span', { className: 'soul-muse-status-dot', 'aria-hidden': 'true' }),
              memEnabled ? t('muse_status_on') : t('muse_status_off')),
            h('span', { className: 'soul-insp-ws-chip', title: ws && ws.workspaceName ? ws.workspaceName : t('mind_scope_global_session') }, ws && ws.workspaceName ? ws.workspaceName : t('mind_scope_global_session'))),
          h('div', { className: 'soul-insp-head-right' },
            budgetNeedsTidy
              ? h('button', { type: 'button', className: 'soul-insp-tidy-btn', title: t('mind_consolidate_title'), onClick: function () { openWorkbenchTarget({ route: 'memory', openConsolidate: true }) } }, iconSpark(), t('mind_insp_tidy_btn'))
              : null,
            h('button', { type: 'button', className: 'soul-insp-icon-btn', title: t('mind_refresh'), 'aria-label': t('mind_refresh'), onClick: function () { void fetchInspector(true) } }, refreshIcon),
            h('button', { type: 'button', className: 'soul-insp-wb-btn', onClick: function () { openWorkbenchDoc(null, 'preview') } }, t('mind_open_workbench'), openIcon))),
        inspNotice ? h('div', { className: 'soul-insp-notice', role: 'status' }, inspNotice) : null,
        sessionId
          ? h('div', { className: 'soul-insp-session', title: t('mind_session_mode_hint') },
              h('span', { className: 'soul-insp-session-lbl' }, t('mind_session_mode_label')),
              h(SegmentedControl, {
                compact: true,
                ariaLabel: t('mind_session_mode_label'),
                value: sessionMode,
                disabled: modeBusy,
                items: [
                  { value: 'normal', label: t('mind_session_mode_normal') },
                  { value: 'read-only', label: t('mind_session_mode_read_only') },
                  { value: 'no-recall', label: t('mind_session_mode_no_recall') },
                  { value: 'paused', label: t('mind_session_mode_paused') },
                ],
                onChange: function (val) { void changeSessionMode(val) },
              }),
              h('div', { className: 'soul-insp-session-legend' }, t('mind_session_mode_legend')))
          : null,
        h('div', { className: 'soul-insp-scroll' },
          muse === null && loading
            ? h(SkeletonLines, { widths: ['42%', '90%', '84%', '70%', '62%'], label: t('loading') })
            : [
                h('section', { key: 'docs-sec', className: 'soul-insp-sec' },
                  h('button', { type: 'button', className: 'soul-insp-sec-head toggle', 'aria-expanded': docsOpen ? 'true' : 'false', onClick: function () { setDocsOpen(!docsOpen) } },
                    h('span', { className: 'soul-insp-sec-left' },
                      h('span', { className: 'soul-insp-sec-caret' }, chevIcon),
                      h('span', null, t('mind_insp_injected_title'))),
                    h('span', null, loading ? '…' : String(docs.length))),
                  docsOpen
                    ? h('div', { className: 'soul-insp-list' },
                        docs.map(function (doc) {
                          var count = Array.from(doc.content).length
                          var over = doc.budget !== null && count > doc.budget
                          var pct = doc.budget !== null ? Math.min(100, Math.round((count / doc.budget) * 100)) : 0
                          var open = expandedKey === doc.key
                          return h('div', { key: doc.key, className: 'soul-insp-doc' },
                            h('div', { className: 'soul-insp-doc-row' },
                              h('button', { type: 'button', className: 'soul-insp-doc-main', disabled: doc.disabled, 'aria-expanded': open ? 'true' : 'false', onClick: function () { if (!doc.disabled) setExpandedKey(open ? null : doc.key) } },
                                h('span', { className: 'soul-insp-chev' }, chevIcon),
                                h('span', { className: 'soul-insp-doc-copy' },
                                  h('span', { className: 'soul-insp-doc-name' }, doc.name),
                                  h('span', { className: 'soul-insp-doc-sub' }, doc.sub))),
                              freshTargets[doc.targetKey] === true ? h('span', { className: 'soul-insp-fresh' }, t('mind_fresh_badge')) : null,
                              h('div', { className: 'soul-insp-doc-stat' },
                                h('span', { className: 'soul-insp-doc-meta' + (over ? ' warn' : '') }, doc.disabled ? '—' : (doc.budget !== null ? (count + '/' + doc.budget) : (count + ' ' + t('muse_chars')))),
                                !doc.disabled && doc.budget !== null
                                  ? h('span', { className: 'soul-insp-bar' + (over || pct >= 85 ? ' warn' : ''), 'aria-hidden': 'true' },
                                      h('span', { className: 'soul-insp-bar-fill', style: { width: pct + '%' } }))
                                  : null),
                              h('button', { type: 'button', className: 'soul-insp-edit-btn', disabled: doc.disabled, title: t('mind_edit_in_workbench'), 'aria-label': t('mind_edit_in_workbench'), onClick: function () { if (!doc.disabled) openWorkbenchDoc(doc.targetKey, 'edit') } }, pencilIcon)),
                            open
                              ? h('div', { className: 'soul-insp-preview' },
                                  renderDocChangeBox(doc),
                                  renderMuseMarkdownPreview(doc.content, { t: t }),
                                  h('div', { className: 'soul-insp-preview-foot' },
                                    h('button', { type: 'button', className: 'soul-insp-link', onClick: function () { openWorkbenchDoc(doc.targetKey, 'edit') } }, t('mind_edit_in_workbench') + ' →')))
                              : null)
                        }),
                        activeTopics.length > 0
                          ? h('div', { className: 'soul-insp-topics-block' },
                              h('span', { className: 'soul-insp-topics-lbl' }, t('mind_insp_topics_title') + ' (' + activeTopics.length + ')'),
                              h('div', { className: 'soul-insp-topics-row' },
                                visibleTopics.map(function (tp) {
                                  return h('button', {
                                    key: tp.key,
                                    type: 'button',
                                    className: 'soul-insp-topic-btn',
                                    title: tp.scopeLabel + ' · #' + tp.label,
                                    onClick: function () { openWorkbenchDoc(tp.key, 'preview') },
                                  }, '#' + tp.label)
                                }),
                                activeTopics.length > SIDEBAR_TOPICS_LIMIT
                                  ? h('button', {
                                      key: 'topics-more-toggle',
                                      type: 'button',
                                      className: 'soul-insp-topic-btn',
                                      'aria-expanded': topicsExpanded ? 'true' : 'false',
                                      onClick: function () { setTopicsExpanded(!topicsExpanded) },
                                    }, topicsExpanded ? t('mind_insp_topics_less') : t('mind_insp_topics_more', { 0: hiddenTopicsCount }))
                                  : null))
                          : null)
                    : null,
                hasRecalled
                  ? h('section', { key: 'recall-sec', className: 'soul-insp-sec soul-insp-recall' },
                      h('button', { type: 'button', className: 'soul-insp-sec-head toggle', 'aria-expanded': recallOpen ? 'true' : 'false', onClick: function () { setRecallOpen(!recallOpen) } },
                        h('span', { className: 'soul-insp-sec-left' },
                          h('span', { className: 'soul-insp-sec-caret' }, chevIcon),
                          h('span', null, t('mind_insp_recalled_title'))),
                        h('span', null, loading ? '…' : String(recalled.length))),
                      !recallHealthy
                        ? h('div', { className: 'soul-insp-recall-status' },
                            h('span', null, recallIndexLabel))
                        : null,
                      recallOpen
                        ? (recalled.length === 0
                            ? h('div', { className: 'soul-insp-empty' }, t('mind_insp_recalled_empty'))
                            : h('div', { className: 'soul-insp-recall-list' },
                                recalled.map(function (item, idx) {
                                  if (!item || typeof item !== 'object') return null
                                  var kindLabel = item.kind === 'raw' ? t('mind_insp_recall_kind_raw')
                                    : item.kind === 'fact' ? t('mind_insp_recall_kind_fact')
                                    : item.kind === 'digest' ? t('mind_insp_recall_kind_digest')
                                    : item.kind === 'topic' ? t('mind_insp_recall_kind_topic')
                                    : String(item.kind || '')
                                  var isRetired = item.retired === true
                                  var canRetire = !isRetired && (item.kind === 'raw' || item.kind === 'fact' || item.kind === 'digest')
                                  var mainText = String(item.summary || item.line || item.id || '')
                                  var extraLine = typeof item.line === 'string' && item.line !== '' && item.line !== mainText ? item.line : ''
                                  var reasonTerms = Array.isArray(item.reasonTerms) ? item.reasonTerms.filter(function (term) { return typeof term === 'string' && term !== '' }) : []
                                  var reasonParts = []
                                  var baseReason = item.reasonKind === 'hybrid' ? t('mind_insp_recall_reason_hybrid')
                                    : item.reasonKind === 'semantic' ? t('mind_insp_recall_reason_semantic')
                                      : item.reasonKind === 'keyword' ? (reasonTerms.length > 0 ? t('mind_insp_recall_reason_keyword', { 0: reasonTerms.join('、') }) : t('mind_raw_match_keyword'))
                                        : item.reasonKind === 'rerank' ? t('mind_insp_recall_reason_rerank')
                                          : ''
                                  if (baseReason) reasonParts.push(baseReason)
                                  if (item.rerankConfirmed === true && item.reasonKind !== 'rerank') {
                                    reasonParts.push(t('mind_insp_recall_reason_rerank_confirmed'))
                                  }
                                  var sectionRaw = typeof item.sectionTitle === 'string' ? item.sectionTitle.trim() : ''
                                  if (sectionRaw !== '' && mainText.indexOf(sectionRaw) === -1) {
                                    reasonParts.push(t('mind_insp_recall_reason_section', { 0: digestClipChars(sectionRaw, 24) }))
                                  }
                                  var reasonText = reasonParts.join(' · ')
                                  var muteBusy = recallBusyId === 'mute:' + item.ref
                                  var retireBusy = recallBusyId === item.id
                                  return h('div', { key: String(item.ref || ((item.kind || 'item') + ':' + (item.id || idx))), className: 'soul-insp-recall-item' + (isRetired ? ' retired' : '') },
                                    h('div', { className: 'soul-insp-recall-top' },
                                      h('div', { className: 'soul-insp-recall-meta' },
                                        h('span', { className: 'soul-insp-recall-kind' }, kindLabel),
                                        extraLine ? h('span', { className: 'soul-insp-recall-extra' }, extraLine) : null),
                                      h('div', { className: 'soul-insp-recall-actions' },
                                        !isRetired && item.ref
                                          ? h('button', { type: 'button', className: 'soul-insp-recall-mute-btn', disabled: recallBusyId !== null, title: t('mind_insp_recall_mute'), onClick: function () { void muteRecalled(item) } }, muteBusy ? t('loading') : t('mind_insp_recall_mute'))
                                          : null,
                                        isRetired
                                          ? h('span', { className: 'soul-insp-recall-tag' }, t('mind_insp_recalled_retired'))
                                          : (canRetire
                                              ? h('button', { type: 'button', className: 'soul-insp-recall-btn', disabled: recallBusyId !== null, onClick: function () { void retireRecalled(item) } }, retireBusy ? t('loading') : t('mind_recall_mark_stale'))
                                              : null))),
                                    h('div', { className: 'soul-insp-recall-text' }, mainText),
                                    reasonText ? h('div', { className: 'soul-insp-recall-reason' }, reasonText) : null)
                                })))
                          : null)
                    : null),
                h('section', { key: 'act-sec', className: 'soul-insp-sec' },
                  h('div', { className: 'soul-insp-sec-head' },
                    h('span', null, t('mind_insp_activity_title')),
                    h('span', null, String(activity.length))),
                  h('div', { className: 'soul-insp-list' },
                    activity.length === 0
                      ? h('div', { className: 'soul-insp-empty' }, t('muse_empty_activity'))
                      : activity.map(function (item) {
                          var kind = item.kind === 'search' ? 'search' : (item.kind === 'secret_blocked' ? 'guard' : (item.kind === 'consolidate' ? 'consolidate' : 'write'))
                          var open = openActId === item.id
                          return h('div', { key: item.id, className: 'soul-insp-act' + (item.reverted === true ? ' reverted' : '') },
                            h('button', { type: 'button', className: 'soul-insp-act-btn', 'aria-expanded': open ? 'true' : 'false', onClick: function () { setOpenActId(open ? null : item.id) } },
                              h('span', { className: 'soul-insp-act-ico ' + kind, 'aria-hidden': 'true' },
                                kind === 'search' ? actSearchIcon : (kind === 'guard' ? actGuardIcon : (kind === 'consolidate' ? iconSpark() : actWriteIcon))),
                              h('span', { className: 'soul-insp-act-copy' },
                                h('span', { className: 'soul-insp-act-title' }, String(item.title || '')),
                                (function () {
                                  var subText = activityDisplaySubtitle(item)
                                  return subText ? h('span', { className: 'soul-insp-act-sub' }, subText) : null
                                })()),
                              item.reverted === true ? h('span', { className: 'soul-insp-act-tag' }, t('mind_act_reverted')) : null,
                              h('span', { className: 'soul-insp-act-time' }, shortTime(item.ts))),
                            open ? h('div', { className: 'soul-insp-act-body' }, renderActivityBody(item)) : null)
                        }))),
              ]),
        h('div', { className: 'soul-insp-quick' },
          inspError ? h('div', { className: 'soul-insp-quick-err', role: 'alert' }, inspError) : null,
          h('div', { className: 'soul-insp-quick-row' },
            h('div', { className: 'soul-insp-quick-bar' },
              h('button', {
                type: 'button',
                className: 'soul-insp-quick-target',
                disabled: !ws,
                title: quickPlaceholder,
                'aria-label': quickPlaceholder,
                onClick: function () { chooseNoteTarget(quickTarget === 'workspace' ? 'global' : 'workspace') },
              }, quickTarget === 'workspace' ? t('mind_quick_target_ws') : t('mind_quick_target_global')),
              h('input', {
                type: 'text',
                className: 'soul-insp-quick-input',
                value: noteText,
                placeholder: quickPlaceholder,
                'aria-label': quickPlaceholder,
                onChange: function (event) { setNoteText((event && event.target && event.target.value) || '') },
                onKeyDown: function (event) {
                  if (!event || event.key !== 'Enter') return
                  var native = event.nativeEvent || event
                  if (native.isComposing === true || event.isComposing === true) return
                  if (typeof event.preventDefault === 'function') event.preventDefault()
                  void submitQuickNote()
                },
              }),
              h('button', { type: 'button', className: 'soul-insp-quick-send', disabled: noteBusy || noteText.trim() === '', onClick: function () { void submitQuickNote() } }, noteBusy ? t('mind_quick_sending') : t('mind_quick_send')))),
          quickDone
            ? h('div', { className: 'soul-insp-quick-done', role: 'status' },
                h('span', { className: 'soul-insp-quick-done-text' }, quickDone.text),
                h('button', { type: 'button', className: 'soul-insp-link', onClick: function () { openWorkbenchDoc(quickDone.targetKey, 'preview') } }, t('mind_quick_view')),
                h('button', { type: 'button', className: 'soul-insp-link', disabled: revertBusyId !== null || quickDone.activityId === null || quickDone.activityId === undefined, onClick: function () {
                  var done = quickDone
                  clearQuickDoneTimer()
                  setQuickDone(null)
                  if (done && done.activityId !== null && done.activityId !== undefined) void revertActivity(done.activityId)
                } }, t('undo')))
            : null))
    }

    function mountStyles() {
      if (document.getElementById(STYLE_ID) !== null) return function () {}
      var element = document.createElement('style')
      element.id = STYLE_ID
      element.textContent = CSS
      document.head.appendChild(element)
      return function () { element.remove() }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(mountStyles, 'dsh-memora: panel styles')
        ctx.effect(function () { return ctx.locale.register(NS, { zh: ZH, en: EN }) }, 'dsh-memora: panel dictionaries')
        var boundT = typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : localT

        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({ name: 'sidebar.panellist', id: MIND_PANEL_KEY, order: 20, label: function () { return boundT('soul') }, locale: NS }, SoulIcon)
        })
        ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: MIND_PANEL_KEY, locale: NS }, Panel)
        })
        if (typeof ctx.inject === 'function') {
          ctx.inject(['layout'], function (scope) {
            sharedLayout = scope.layout || null
            return function () {
              if (sharedLayout === scope.layout) sharedLayout = null
            }
          })
          ctx.inject(['sidebarRightTabs'], function (scope) {
            var disposers = []
            var push = function (d) { if (typeof d === 'function') disposers.push(d) }
            try {
              var reg = scope.sidebarRightTabs
              if (reg && typeof reg.register === 'function') {
                push(reg.register({
                  id: MIND_RIGHT_TAB_ID,
                  kind: MIND_RIGHT_TAB_KIND,
                  title: function () { return boundT('mind_right_tab') },
                  guide: [{
                    id: MIND_RIGHT_TAB_KIND,
                    order: 15,
                    title: function () { return boundT('mind_right_tab') },
                    description: function () { return boundT('muse_guide_desc') },
                    icon: SoulIcon,
                  }],
                }))
                push(scope.slots.inject('sidebar.right.pane.tab', function () {
                  return scope.slots.register({ name: 'sidebar.right.pane.tab', key: MIND_RIGHT_TAB_ID, locale: NS }, MindRightTab)
                }))
                push(scope.slots.inject('sidebar.right.pane.tab.title', function () {
                  return scope.slots.register({ name: 'sidebar.right.pane.tab.title', key: MIND_RIGHT_TAB_ID, locale: NS }, MindRightTabTitle)
                }))
              }
            } catch {}
            return function () {
              for (var i = 0; i < disposers.length; i += 1) {
                try { disposers[i]() } catch {}
              }
            }
          })
        }
      },
      panel: Panel,
      rightTab: MindRightTab,
      i18n: { zh: ZH, en: EN },
      helpers: {
        renderMuseInlineMd: renderMuseInlineMd,
        renderQuoteParagraphs: renderQuoteParagraphs,
        QuotePreviewCard: QuotePreviewCard,
        focusQuoteExcerpt: focusQuoteExcerpt,
        formatDigestCardTitle: formatDigestCardTitle,
        focusableIn: focusableIn,
        focusFirstIn: focusFirstIn,
        trapDialogFocus: trapDialogFocus,
        restoreFocusTo: restoreFocusTo,
        hostWorkspacesOf: hostWorkspacesOf,
        formatRelative: formatRelative,
        formatDate: formatDate,
        formatFullDate: formatFullDate,
        statusChips: statusChips,
        workspaceOf: workspaceOf,
        slugifyTopic: slugifyTopic,
      },
    }
  },
})
