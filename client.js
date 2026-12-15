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

    function renderMuseInlineMd(text, onOpenTopicLink) {
      var parts = []
      var re = /(\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g
      var last = 0
      var match
      var idx = 0
      while ((match = re.exec(text)) !== null) {
        if (match.index > last) parts.push(text.slice(last, match.index))
        var tok = match[0]
        if (tok.charAt(0) === '[') {
          var lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok)
          if (lm) {
            var label = lm[1]
            var href = lm[2].trim()
            var topicMatch = /^(?:\.\/)?topics\/([^/\\#?]+?)(?:\.md)?$/i.exec(href)
            if (topicMatch && typeof onOpenTopicLink === 'function') {
              ;(function (slug, lbl, keyIdx) {
                parts.push(h('button', {
                  key: 'lnk-' + keyIdx,
                  type: 'button',
                  className: 'soul-md-topic-link',
                  onClick: function (e) {
                    if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                    onOpenTopicLink(slug)
                  },
                }, lbl))
              })(safeDecodeUri(topicMatch[1]), label, idx++)
            } else {
              parts.push(h('span', { key: 'txt-' + (idx++), className: 'soul-md-link-text' }, label))
            }
          } else {
            parts.push(tok)
          }
        } else if (tok.indexOf('**') === 0) {
          parts.push(h('strong', { key: 'b-' + (idx++) }, tok.slice(2, -2)))
        } else if (tok.charAt(0) === '*') {
          parts.push(h('em', { key: 'i-' + (idx++) }, tok.slice(1, -1)))
        } else if (tok.charAt(0) === '`') {
          parts.push(h('code', { key: 'c-' + (idx++), className: 'soul-muse-code' }, tok.slice(1, -1)))
        }
        last = re.lastIndex
      }
      if (last < text.length) parts.push(text.slice(last))
      return parts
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
     *   rgba(65,118,230,.14) accent soft wash (selection, fresh tag, pinned stripe)
     *   rgba(224,169,74,.16) warn wash (search mark, over-budget tint)
     *   rgba(200,63,73,.13)  danger wash (errbox & danger hover)
     *   rgba(200,63,73,.4)   danger hairline
     * /* R2-REGISTRY-END *\/
     */
    /* R2-REGISTRY-START */
    // #f5f5f7 #ffffff #fafafb #f2f3f5 #fcfdfeb3 #202127 #565964 #727580 #4176e6 #0f1115 #43454a #13795b #946516 #c83f49
    // #0000003d #0000000a #00000029 #0000000d #0003 #00000005 #00000014
    // rgba(0,0,0,.1) rgba(0,0,0,.12) rgba(0,0,0,.2) rgba(38,49,72,.06) rgba(65,118,230,.14) rgba(224,169,74,.16) rgba(200,63,73,.13) rgba(200,63,73,.4)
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
      '--soul-accent-soft:rgba(65,118,230,.14);',
      '--soul-hover:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));',
      '--soul-ok:var(--dsw-alias-state-success-primary,#13795b);',
      '--soul-warn:var(--dsw-alias-state-warn-primary,#946516);',
      '--soul-warn-bg:rgba(224,169,74,.16);',
      '--soul-danger:var(--dsw-alias-state-error-primary,#c83f49);',
      '--soul-danger-bg:rgba(200,63,73,.13);',
      '--soul-danger-line:rgba(200,63,73,.4);',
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
      '--soul-motion:var(--ds-transition-duration-fast,.1s);',
      '--soul-ease:var(--ds-ease-in-out,cubic-bezier(.4,0,.2,1));',
      '--soul-s2:2px;--soul-s4:4px;--soul-s6:6px;--soul-s8:8px;--soul-s10:10px;--soul-s12:12px;--soul-s14:14px;--soul-s16:16px;--soul-s20:20px;--soul-s24:24px;--soul-s32:32px;',
      'height:100%;width:100%;min-height:0;display:flex;flex-direction:column;color:var(--soul-ink);font-family:var(--soul-font);-webkit-font-smoothing:antialiased}',
      '.soul-root{background:var(--soul-bg);font:var(--dsw-font-s-14)}',
      '.soul-insp-root{background:var(--soul-panel);font:var(--dsw-font-xs-13)}',
      ':where(.soul-root,.soul-insp-root) :where(button,input,textarea){font-family:inherit;color:inherit}',
      '.soul-root button:focus-visible,.soul-root input:focus-visible,.soul-root textarea:focus-visible,.soul-root [tabindex]:focus-visible,.soul-insp-root button:focus-visible,.soul-insp-root input:focus-visible{outline-offset:2px}',
      '.soul-root button:disabled,.soul-insp-root button:disabled{opacity:.4;cursor:not-allowed}',
      '.soul-root ::selection,.soul-insp-root ::selection{background:var(--soul-accent-soft);color:var(--soul-ink)}',
      '.soul-root mark{background:var(--soul-warn-bg);color:inherit;border-radius:var(--soul-r-xs);padding:0 2px}',
      // Host-aligned buttons (Spec 5.1 — crisp hover without mushy transition)
      '.soul-btn{height:36px;padding:0 var(--soul-s14);border:0;box-shadow:inset 0 0 0 .5px var(--soul-line2);border-radius:var(--soul-r-md);background:transparent;color:var(--soul-ink);display:inline-flex;align-items:center;justify-content:center;gap:var(--soul-s6);cursor:pointer;font:var(--dsw-font-xs-13);font-weight:500;white-space:nowrap}',
      '.soul-btn:hover:not(:disabled){background:var(--soul-hover)}',
      '.soul-btn svg{width:14px;height:14px;flex:none}',
      '.soul-btn.primary{background:var(--soul-btn-fill);box-shadow:none;color:var(--soul-on-brand)}',
      '.soul-btn.primary:hover:not(:disabled){background:var(--soul-btn-fill-hover)}',
      '.soul-btn.ghost{box-shadow:none;color:var(--soul-ink2)}',
      '.soul-btn.ghost:hover:not(:disabled){background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-btn.danger{color:var(--soul-danger);box-shadow:inset 0 0 0 .5px var(--soul-danger-line)}',
      '.soul-btn.danger:hover:not(:disabled){background:var(--soul-danger-bg)}',
      '.soul-btn.accent-quiet{color:var(--soul-accent);box-shadow:inset 0 0 0 .5px var(--soul-line2)}',
      '.soul-btn.accent-quiet:hover:not(:disabled){background:var(--soul-accent-soft)}',
      '.soul-btn.small{height:28px;padding:0 var(--soul-s10);font:var(--dsw-font-xxs-12);font-weight:500;border-radius:var(--soul-r-sm)}',
      // Switch (Spec 5.4 — dual thumb tokens for light & dark contrast)
      '.soul-switch{width:36px;height:20px;border:0;border-radius:999px;corner-shape:round;background:var(--soul-line2);padding:2px;cursor:pointer;position:relative;flex:none}',
      '.soul-switch:after{content:"";display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--soul-switch-thumb);box-shadow:0 1px 2px rgba(0,0,0,.2);transition:transform .12s ease}',
      '.soul-switch.on{background:var(--soul-brand)}',
      '.soul-switch.on:after{transform:translateX(16px);background:var(--soul-on-brand)}',
      '.soul-switch:disabled{opacity:.5;cursor:default}',
      // Sliding Segmented Control (Spec 5.3)
      '.soul-seg{position:relative;display:inline-grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;padding:3px;border-radius:var(--soul-r-md);background:var(--soul-hover);flex:none}',
      '.soul-seg.compact{border-radius:var(--soul-r-sm);padding:2px}',
      '.soul-seg-thumb{position:absolute;top:3px;left:3px;height:calc(100% - 6px);width:calc((100% - 6px - 2px * (var(--dsh-plugin-seg-count,2) - 1)) / var(--dsh-plugin-seg-count,2));border-radius:var(--soul-r-sm);background:var(--soul-panel);box-shadow:var(--soul-elev-soft);pointer-events:none;transform:translateX(calc(var(--dsh-plugin-seg-index,0) * (100% + 2px)));transition:transform .16s ease}',
      '.soul-seg.compact .soul-seg-thumb{top:2px;left:2px;height:calc(100% - 4px);width:calc((100% - 4px - 2px * (var(--dsh-plugin-seg-count,2) - 1)) / var(--dsh-plugin-seg-count,2));border-radius:var(--soul-r-xs)}',
      '.soul-seg-btn{position:relative;z-index:1;height:26px;padding:0 var(--soul-s12);border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12);font-weight:500;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:4px;transition:color .12s ease}',
      '.soul-seg.compact .soul-seg-btn{height:24px;padding:0 var(--soul-s8)}',
      '.soul-seg-btn:hover:not(:disabled),.soul-seg-btn.active{color:var(--soul-ink)}',
      '.soul-seg-btn.active{font-weight:600}',
      '.soul-seg-count{color:var(--soul-ink3);font-variant-numeric:tabular-nums;font-weight:400}',
      // Skeleton shimmer (Spec 6.3 & 12)
      '@keyframes soul-skel{0%{opacity:1}40%{opacity:.6}80%,to{opacity:1}}',
      '@keyframes soul-fade{from{opacity:0}to{opacity:1}}',
      '@keyframes soul-modal-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}',
      '@keyframes soul-toast-in{from{opacity:0;transform:translate(-50%,-8px)}to{opacity:1;transform:translate(-50%,0)}}',
      '.soul-skel-wrap{display:flex;flex-direction:column;gap:var(--soul-s12);padding:var(--soul-s20) 0}',
      '.soul-skel-bar{height:12px;border-radius:var(--soul-r-xs);background:var(--soul-skel);animation:soul-skel 2s cubic-bezier(.36,0,.64,1) infinite}',
      // Status bar & inline error alert (Spec 5.8)
      '.soul-statusbar{font:var(--dsw-font-xxs-12);display:flex;align-items:center;gap:var(--soul-s12);height:24px;flex:none;padding:0 var(--soul-s24);background:var(--soul-panel);border-bottom:.5px solid var(--soul-line);color:var(--soul-ink3);overflow:hidden;white-space:nowrap}',
      '.soul-st{display:inline-flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-st-warn{color:var(--soul-warn)}',
      '.soul-st-error{color:var(--soul-danger)}',
      '.soul-errbox{font:var(--dsw-font-xxs-12);line-height:1.6;padding:var(--soul-s10) var(--soul-s14);background:var(--soul-danger-bg);border:.5px solid var(--soul-danger-line);border-radius:var(--soul-r-sm);color:var(--soul-danger)}',
      // Top bar & primary tabs (Spec 6.1)
      '.soul-wb-topbar{height:48px;flex:none;padding:0 var(--soul-s24);background:var(--soul-panel);border-bottom:.5px solid var(--soul-line);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12)}',
      '.soul-wb-tabs{display:inline-flex;align-items:center;gap:22px;height:100%;min-width:0;overflow-x:auto;scrollbar-width:none}',
      '.soul-wb-tabs::-webkit-scrollbar{display:none}',
      '.soul-wb-tab{position:relative;height:100%;padding:0 2px;border:0;background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xs-13);font-weight:500;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;flex:none;transition:color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-tab:focus-visible{outline-offset:-2px}',
      '.soul-wb-tab:hover,.soul-wb-tab.active{color:var(--soul-ink)}',
      '.soul-wb-tab.active::after{content:"";position:absolute;left:0;right:0;bottom:0;height:2px;border-radius:2px 2px 0 0;background:var(--soul-ink)}',
      '.soul-wb-top-right{display:flex;align-items:center;gap:var(--soul-s8);flex:none}',
      '.soul-muse-status-pill{display:inline-flex;align-items:center;gap:var(--soul-s6);height:28px;padding:0 var(--soul-s10);border-radius:var(--soul-r-sm);border:.5px solid var(--soul-line);background:transparent;font:var(--dsw-font-xxs-12);font-weight:500;color:var(--soul-ink2);white-space:nowrap;flex:none;cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease),border-color var(--soul-motion) var(--soul-ease)}',
      '.soul-muse-status-pill:hover:not(:disabled){background:var(--soul-hover);border-color:var(--soul-line2);color:var(--soul-ink)}',
      '.soul-muse-status-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--soul-ok);flex:none}',
      '.soul-muse-status-pill.paused .soul-muse-status-dot{background:var(--soul-warn)}',
      '.soul-content{flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column}',
      // Docs 2-column workbench
      '.soul-wb-split{flex:1;min-height:0;height:100%;display:grid;grid-template-columns:244px minmax(0,1fr);background:var(--soul-bg)}',
      '.soul-wb-nav{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-bg);border-right:.5px solid var(--soul-line)}',
      '.soul-wb-nav-search{flex:none;padding:var(--soul-s12) var(--soul-s10) var(--soul-s8);border-bottom:.5px solid var(--soul-line)}',
      '.soul-wb-filter-box{height:32px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-panel);display:flex;align-items:center;gap:var(--soul-s6);color:var(--soul-ink3)}',
      '.soul-wb-filter-box:focus-within{border-color:var(--soul-accent);color:var(--soul-ink2)}',
      '.soul-wb-filter-box svg{width:13px;height:13px;flex:none}',
      '.soul-wb-filter-box input{flex:1;min-width:0;height:100%;border:0;outline:0;background:transparent;color:var(--soul-ink);font:var(--dsw-font-xxs-12)}',
      '.soul-wb-filter-box input::placeholder{color:var(--soul-ink3)}',
      '.soul-wb-nav-scroll{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:var(--soul-s12) var(--soul-s10) var(--soul-s24);display:flex;flex-direction:column;gap:var(--soul-s20)}',
      '.soul-wb-nav-group{display:flex;flex-direction:column;gap:2px}',
      '.soul-wb-nav-title{display:flex;align-items:center;justify-content:space-between;padding:0 var(--soul-s10) var(--soul-s6);font:var(--dsw-font-xxs-12);font-weight:600;color:var(--soul-ink3)}',
      '.soul-wb-nav-title-right{display:inline-flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-wb-nav-add{height:22px;padding:0 var(--soul-s6);border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xxs-12);font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:2px;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-nav-add:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-wb-nav-count{font-variant-numeric:tabular-nums;font-weight:500;color:var(--soul-ink3)}',
      '.soul-wb-nav-item{position:relative;width:100%;padding:8px var(--soul-s10);border:.5px solid transparent;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink2);text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:2px;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease),border-color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-nav-item:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-wb-nav-item.active{background:var(--soul-panel);border-color:var(--soul-line);color:var(--soul-ink)}',
      '.soul-wb-nav-item.active::before{content:"";position:absolute;left:0;top:8px;bottom:8px;width:2px;border-radius:2px;background:var(--soul-ink)}',
      '.soul-wb-nav-item.topic{padding:6px var(--soul-s10) 6px 24px}',
      '.soul-wb-nav-item.topic.active::before{left:12px;top:7px;bottom:7px;background:var(--soul-accent)}',
      '.soul-wb-nav-row{display:flex;align-items:center;gap:var(--soul-s6);min-width:0}',
      '.soul-wb-nav-name{font:var(--dsw-font-xs-13);font-weight:500;color:inherit;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}',
      '.soul-wb-nav-item.topic .soul-wb-nav-name{font:var(--dsw-font-xxs-12);font-weight:500}',
      '.soul-wb-nav-item.active .soul-wb-nav-name{font-weight:600}',
      '.soul-wb-nav-meta{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);font:var(--dsw-font-xxs-12);color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-wb-nav-meta span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.soul-wb-nav-warn{color:var(--soul-warn);font-weight:500;font-variant-numeric:tabular-nums;flex:none;font:var(--dsw-font-xxs-12)}',
      '.soul-wb-ws-block{display:flex;flex-direction:column;gap:2px}',
      '.soul-wb-ws-row-wrap{position:relative;display:flex;align-items:center}',
      '.soul-wb-ws-add-topic{position:absolute;right:6px;top:6px;width:22px;height:22px;padding:0;border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);cursor:pointer;display:grid;place-items:center;opacity:0;transition:opacity var(--soul-motion) var(--soul-ease),background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-ws-row-wrap:hover .soul-wb-ws-add-topic,.soul-wb-ws-add-topic:focus-visible{opacity:1}',
      '.soul-wb-ws-add-topic:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-wb-ws-caret{position:absolute;right:32px;top:6px;width:22px;height:22px;padding:0;border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);cursor:pointer;display:grid;place-items:center}',
      '.soul-wb-ws-caret:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-wb-ws-caret svg{transition:transform var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-ws-caret[aria-expanded=true] svg{transform:rotate(90deg)}',
      '.soul-wb-ws-row-wrap.has-topics .soul-wb-nav-item{padding-right:58px}',
      '.soul-wb-nav-row .soul-wb-nav-count{flex:none;font:var(--dsw-font-xxs-12)}',
      '.soul-wb-dot-live{width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--soul-ok);flex:none}',
      '.soul-wb-dot-dirty{width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--soul-warn);flex:none}',
      '.soul-wb-nav-empty{padding:var(--soul-s8) var(--soul-s10);font:var(--dsw-font-xxs-12);color:var(--soul-ink3);line-height:1.6}',
      // Editor pane & toolbar
      '.soul-muse-editor-col{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-panel)}',
      '.soul-muse-editor-bar{flex:none;min-height:48px;padding:var(--soul-s8) var(--soul-s16);border-bottom:.5px solid var(--soul-line);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s10);flex-wrap:wrap}',
      '.soul-muse-editor-title{display:flex;align-items:center;gap:var(--soul-s8);min-width:0;flex:1 1 180px}',
      '.soul-crumb-btn{border:0;padding:2px 6px;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xxs-12);cursor:pointer;white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-crumb-btn:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-crumb-sep{color:var(--soul-ink3);font:var(--dsw-font-xxs-12)}',
      '.soul-muse-file-pill{font:var(--dsw-font-xs-13);font-weight:600;color:var(--soul-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-wb-budget{display:inline-flex;align-items:center;gap:var(--soul-s6);flex:none}',
      '.soul-wb-budget-track{width:36px;height:3px;border-radius:999px;corner-shape:round;background:var(--soul-line);overflow:hidden;display:inline-block}',
      '.soul-wb-budget-fill{display:block;height:100%;border-radius:999px;corner-shape:round;background:var(--soul-ink2);transition:width var(--soul-motion) var(--soul-ease),background-color var(--soul-motion) var(--soul-ease)}',
      '.soul-wb-budget.near .soul-wb-budget-fill,.soul-wb-budget.over .soul-wb-budget-fill{background:var(--soul-warn)}',
      '.soul-muse-char-count{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.soul-muse-char-count.warn{color:var(--soul-warn);font-weight:600}',
      '.soul-muse-fmt-bar{flex:none;display:flex;align-items:center;gap:2px;padding:var(--soul-s6) var(--soul-s24);border-bottom:.5px solid var(--soul-line);background:var(--soul-bg);overflow-x:auto}',
      '.soul-muse-fmt-btn{height:26px;min-width:26px;padding:0 var(--soul-s8);border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-muse-fmt-btn:hover:not(:disabled){background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-muse-fmt-sep{width:1px;height:14px;background:var(--soul-line);margin:0 var(--soul-s4);flex:none}',
      '.soul-muse-editor-actions{display:flex;align-items:center;justify-content:flex-end;gap:var(--soul-s8);flex:none;flex-wrap:wrap}',
      '.soul-muse-dirty{font:var(--dsw-font-xxs-12);color:var(--soul-warn);font-weight:500;white-space:nowrap}',
      // Document sheet canvas & Split mode
      '.soul-muse-canvas{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:32px var(--soul-s32) 64px;display:flex;flex-direction:column;align-items:center}',
      '.soul-muse-sheet{width:100%;max-width:680px;display:flex;flex-direction:column;flex:1 0 auto}',
      '.soul-muse-sheet.split-wide{max-width:1180px}',
      '.soul-muse-sheet-head{display:flex;flex-direction:column;gap:var(--soul-s6);padding-bottom:var(--soul-s14);margin-bottom:var(--soul-s16);border-bottom:.5px solid var(--soul-line)}',
      '.soul-muse-sheet-title{margin:0;font:var(--dsw-font-l-20);letter-spacing:-.02em;color:var(--soul-ink)}',
      '.soul-muse-sheet-meta{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);min-width:0;flex-wrap:wrap}',
      '.soul-wb-path{font-family:var(--soul-code);font-size:12px;line-height:18px;color:var(--soul-ink3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.soul-wb-updated{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);font-variant-numeric:tabular-nums;white-space:nowrap;flex:none}',
      '.soul-muse-about{width:100%;margin:0 0 var(--soul-s20);padding:2px 0 2px var(--soul-s12);border-left:2px solid var(--soul-line2);color:var(--soul-ink3);font:var(--dsw-font-xxs-12);line-height:1.7}',
      '.soul-muse-about strong{color:var(--soul-ink2);font-weight:600}',
      '.soul-toc-bar{display:flex;align-items:center;gap:var(--soul-s6);flex-wrap:wrap;margin:0 0 var(--soul-s20);padding-bottom:var(--soul-s12);border-bottom:.5px solid var(--soul-line)}',
      '.soul-toc-label{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);margin-right:4px}',
      '.soul-toc-btn{border:0;padding:2px var(--soul-s8);border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12);cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-toc-btn:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-split-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:var(--soul-s24);flex:1 1 auto;min-height:420px;align-items:stretch}',
      '.soul-split-pane{min-width:0;display:flex;flex-direction:column}',
      '.soul-split-pane.preview{padding-left:var(--soul-s24);border-left:.5px solid var(--soul-line)}',
      // Markdown typography (strict 3-step body discipline: 14px body, 13px UI, 12px meta)
      '.soul-muse-preview{width:100%;color:var(--soul-ink);cursor:text}',
      '.soul-muse-md-h1{margin:0 0 var(--soul-s12);font:var(--dsw-font-l-20);letter-spacing:-.02em;color:var(--soul-ink)}',
      '.soul-muse-md-h2{margin:var(--soul-s24) 0 var(--soul-s10);padding-bottom:var(--soul-s6);border-bottom:.5px solid var(--soul-line);font:var(--dsw-font-s-14);font-weight:600;color:var(--soul-ink)}',
      '.soul-muse-md-h3{margin:var(--soul-s16) 0 var(--soul-s6);font:var(--dsw-font-s-14);font-weight:600;color:var(--soul-ink2)}',
      '.soul-muse-md-p{margin:0 0 var(--soul-s12);font:var(--dsw-font-s-14);line-height:1.8;color:var(--soul-ink)}',
      '.soul-muse-md-ul{margin:0 0 var(--soul-s14);padding-left:20px;display:flex;flex-direction:column;gap:var(--soul-s6)}',
      '.soul-muse-md-ul li{font:var(--dsw-font-s-14);line-height:1.8;color:var(--soul-ink)}',
      '.soul-muse-md-quote{margin:0 0 var(--soul-s14);padding:var(--soul-s8) var(--soul-s12);border-left:2px solid var(--soul-ink3);background:var(--soul-bg);border-radius:0 var(--soul-r-sm) var(--soul-r-sm) 0;color:var(--soul-ink2)}',
      '.soul-muse-md-quote p{margin:0;font:var(--dsw-font-s-14);line-height:1.75}',
      '.soul-md-pinned{padding:4px var(--soul-s10);border-left:2px solid var(--soul-accent);background:var(--soul-accent-soft);border-radius:0 var(--soul-r-xs) var(--soul-r-xs) 0}',
      '.soul-muse-md-ul li.soul-md-pinned{list-style:none;margin-left:-20px}',
      '.soul-muse-md-ul li.soul-md-task{list-style:none;margin-left:-18px}',
      '.soul-md-check{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;margin-right:6px;border:.5px solid var(--soul-line2);border-radius:var(--soul-r-xs);font-size:11px;vertical-align:-2px;color:var(--soul-ok)}',
      '.soul-md-check.done{border-color:var(--soul-ok)}',
      '.soul-md-codeblock{margin:0 0 var(--soul-s14);padding:var(--soul-s12) var(--soul-s14);border-radius:var(--soul-r-sm);border:.5px solid var(--soul-line);background:var(--soul-bg);overflow-x:auto;font-family:var(--soul-code);font-size:12px;line-height:1.65;color:var(--soul-ink)}',
      '.soul-md-table-wrap{margin:0 0 var(--soul-s14);overflow-x:auto}',
      '.soul-md-table{width:100%;border-collapse:collapse;font:var(--dsw-font-xs-13)}',
      '.soul-md-table th,.soul-md-table td{padding:var(--soul-s6) var(--soul-s10);border-bottom:.5px solid var(--soul-line);text-align:left;vertical-align:top}',
      '.soul-md-table th{font-weight:600;color:var(--soul-ink2);border-bottom-color:var(--soul-line2)}',
      '.soul-md-topic-link{border:0;padding:0 2px;background:transparent;color:var(--soul-accent);font:inherit;font-weight:500;cursor:pointer;text-decoration:underline;text-underline-offset:3px}',
      '.soul-md-topic-link:hover{opacity:.82}',
      '.soul-md-link-text{color:var(--soul-ink2);text-decoration:underline;text-underline-offset:3px}',
      '.soul-muse-code{font-family:var(--soul-code);font-size:12px;padding:1px 6px;border-radius:var(--soul-r-xs);background:var(--soul-bg);border:.5px solid var(--soul-line)}',
      '.soul-muse-md-empty{color:var(--soul-ink3);font:var(--dsw-font-s-14);padding:var(--soul-s16) 0}',
      '.soul-muse-textarea{width:100%;flex:1 1 auto;min-height:420px;border:0;outline:0;resize:none;background:transparent;color:var(--soul-ink);font:var(--dsw-font-s-14);line-height:1.8;caret-color:var(--soul-accent)}',
      // Quotes 2-column explorer
      '.soul-raws-split{flex:1;min-height:0;height:100%;display:grid;grid-template-columns:minmax(320px,396px) minmax(0,1fr);background:var(--soul-bg)}',
      '.soul-raws-pane{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-bg);border-right:.5px solid var(--soul-line)}',
      '.soul-raws-head{flex:none;padding:var(--soul-s14) var(--soul-s14) var(--soul-s12);border-bottom:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:var(--soul-s10)}',
      '.soul-raws-search{height:34px;padding:0 var(--soul-s12);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-md);background:var(--soul-layer3);display:flex;align-items:center;gap:var(--soul-s8);color:var(--soul-ink3)}',
      '.soul-raws-search:focus-within{border-color:var(--soul-accent);color:var(--soul-ink2)}',
      '.soul-raws-search svg{width:14px;height:14px;flex:none}',
      '.soul-raws-search input{flex:1;min-width:0;height:100%;border:0;outline:0;background:transparent;color:var(--soul-ink);font:var(--dsw-font-xs-13)}',
      '.soul-raws-search input::placeholder{color:var(--soul-ink3)}',
      '.soul-raws-clear{flex:none;width:22px;height:22px;padding:0;border:0;border-radius:50%;corner-shape:round;background:transparent;color:var(--soul-ink3);font-size:15px;line-height:1;cursor:pointer;display:grid;place-items:center}',
      '.soul-raws-clear:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-bar{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8)}',
      '.soul-raws-action-btn{flex:none;height:28px;padding:0 var(--soul-s8);border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12);font-weight:500;cursor:pointer;white-space:nowrap}',
      '.soul-raws-action-btn:hover:not(:disabled){background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-action-btn.danger{color:var(--soul-danger)}',
      '.soul-raws-scroll{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:var(--soul-s8) var(--soul-s10) var(--soul-s24);display:flex;flex-direction:column;gap:2px}',
      '.soul-raws-item{position:relative;width:100%;padding:10px var(--soul-s12);border:.5px solid transparent;border-radius:var(--soul-r-sm);background:transparent;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:var(--soul-s4)}',
      '.soul-raws-item:hover{background:var(--soul-hover)}',
      '.soul-raws-item.active{background:var(--soul-panel);border-color:var(--soul-line)}',
      '.soul-raws-item.active::before{content:"";position:absolute;left:0;top:10px;bottom:10px;width:2px;border-radius:2px;background:var(--soul-ink)}',
      '.soul-raws-item-top{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8)}',
      '.soul-raws-role{font:var(--dsw-font-xxs-12);font-weight:500;color:var(--soul-ink3)}',
      '.soul-raws-role.user{color:var(--soul-ink2)}',
      '.soul-raws-time{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.soul-raws-snippet{font:var(--dsw-font-xs-13);line-height:1.55;color:var(--soul-ink);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}',
      '.soul-raws-more{width:100%;margin-top:var(--soul-s8);height:34px;border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink2);font:var(--dsw-font-xxs-12);font-weight:500;cursor:pointer}',
      '.soul-raws-more:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-empty{padding:var(--soul-s24) var(--soul-s14);text-align:center;font:var(--dsw-font-xs-13);color:var(--soul-ink3);line-height:1.6}',
      '.soul-raws-reader{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-panel)}',
      '.soul-raws-reader-head{flex:none;min-height:48px;padding:var(--soul-s8) var(--soul-s24);border-bottom:.5px solid var(--soul-line);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);flex-wrap:wrap}',
      '.soul-raws-reader-meta{display:flex;align-items:center;gap:var(--soul-s8);min-width:0}',
      '.soul-raws-speaker{font:var(--dsw-font-xs-13);font-weight:600;color:var(--soul-ink2)}',
      '.soul-raws-speaker.user{color:var(--soul-ink)}',
      '.soul-raws-meta-sep{color:var(--soul-ink3);font:var(--dsw-font-xxs-12)}',
      '.soul-raws-reader-date{font:var(--dsw-font-xxs-12);color:var(--soul-ink2);font-variant-numeric:tabular-nums}',
      '.soul-raws-reader-rel{font:var(--dsw-font-xxs-12);color:var(--soul-ink3)}',
      '.soul-raws-reader-acts{display:flex;align-items:center;gap:var(--soul-s10)}',
      '.soul-raws-trash-inline{display:inline-flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-raws-trash-lbl{font:var(--dsw-font-xxs-12);color:var(--soul-ink3)}',
      '.soul-raws-del-btn{height:28px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12);font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-raws-del-btn svg{width:13px;height:13px}',
      '.soul-raws-del-btn:hover{border-color:var(--soul-danger);color:var(--soul-danger);background:var(--soul-danger-bg)}',
      '.soul-raws-confirm{flex:none;padding:var(--soul-s12) var(--soul-s24);border-bottom:.5px solid var(--soul-line);background:var(--soul-bg);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);flex-wrap:wrap}',
      '.soul-raws-confirm-copy{font:var(--dsw-font-xs-13);color:var(--soul-ink2);line-height:1.5}',
      '.soul-raws-confirm-acts{display:flex;align-items:center;gap:var(--soul-s8);flex:none}',
      '.soul-raws-reader-body{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:32px var(--soul-s32) 64px;display:flex;flex-direction:column;align-items:center}',
      '.soul-raws-article{width:100%;max-width:680px;display:flex;flex-direction:column;gap:24px}',
      '.soul-raws-fulltext{font:var(--dsw-font-s-14);line-height:1.85;color:var(--soul-ink);white-space:pre-wrap;overflow-wrap:anywhere}',
      '.soul-raws-dl{margin:0;padding-top:var(--soul-s16);border-top:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:var(--soul-s10)}',
      '.soul-raws-dl-row{display:grid;grid-template-columns:92px minmax(0,1fr);gap:var(--soul-s12);align-items:baseline}',
      '.soul-raws-dl-row dt{font:var(--dsw-font-xxs-12);color:var(--soul-ink3)}',
      '.soul-raws-dl-row dd{margin:0;font:var(--dsw-font-xs-13);color:var(--soul-ink2);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}',
      '.soul-raws-empty-reader{flex:1;display:grid;place-items:center;padding:var(--soul-s32);font:var(--dsw-font-xs-13);color:var(--soul-ink3)}',
      // Settings page (Spec 4.2 PreferenceRow: padding 16px 0 + .5px divider, zero row gap)
      '.soul-wb-settings{flex:1;min-height:0;height:100%;overflow-y:auto;scrollbar-gutter:stable;padding:32px var(--soul-s32) 64px;background:var(--soul-panel)}',
      '.soul-wb-settings-inner{max-width:760px;margin:0 auto;display:flex;flex-direction:column;gap:32px}',
      '.soul-wb-set-header{display:flex;flex-direction:column;gap:var(--soul-s4);padding-bottom:var(--soul-s14);border-bottom:.5px solid var(--soul-line)}',
      '.soul-wb-set-heading{margin:0;font:var(--dsw-font-l-20);letter-spacing:-.02em;color:var(--soul-ink)}',
      '.soul-wb-set-sub{margin:0;font:var(--dsw-font-xs-13);color:var(--soul-ink3)}',
      '.soul-wb-sec{display:flex;flex-direction:column}',
      '.soul-wb-sec-title{margin:0 0 var(--soul-s4);font:var(--dsw-font-s-14);font-weight:600;color:var(--soul-ink)}',
      '.soul-wb-set-row{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);padding:var(--soul-s16) 0;border-bottom:.5px solid var(--soul-line)}',
      '.soul-wb-set-row.wrap{flex-wrap:wrap}',
      '.soul-wb-set-copy{flex:1;min-width:200px;padding-right:48px;display:flex;flex-direction:column;gap:var(--soul-s4)}',
      '.soul-wb-set-name{font:var(--dsw-font-s-14);font-weight:400;color:var(--soul-ink)}',
      '.soul-wb-set-desc{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);line-height:1.55}',
      '.soul-wb-set-ctrl{display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap}',
      '.soul-wb-inline-input{display:inline-flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-wb-num{width:72px;height:30px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-sm);background:var(--soul-layer3);color:var(--soul-ink);font:var(--dsw-font-xs-13);font-variant-numeric:tabular-nums}',
      '.soul-wb-num:focus{border-color:var(--soul-accent)}',
      '.soul-wb-code-val{font-family:var(--soul-code);font-size:12px;line-height:18px;color:var(--soul-ink2);max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-wb-status-ok{display:inline-flex;align-items:center;gap:var(--soul-s6);color:var(--soul-ok);font:var(--dsw-font-xxs-12);font-weight:500;white-space:nowrap}',
      '.soul-wb-status-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--soul-ok);flex:none}',
      // Modals (Spec 5.7 — 28px radius, bg-layer-2, zero border, independent scrolling body)
      '.soul-modal-root{position:fixed;inset:0;z-index:1000;background:var(--dsw-alias-bg-mask-1,#0000003d);display:flex;align-items:center;justify-content:center;padding:var(--soul-s24);animation:soul-fade .2s var(--soul-ease)}',
      '.soul-modal{width:min(420px,100%);max-height:min(88vh,calc(100dvh - 48px));overflow:hidden;display:flex;flex-direction:column;background:var(--soul-layer2);border:0;border-radius:var(--soul-r-panel);box-shadow:var(--soul-shadow);padding:0 0 var(--soul-s24);animation:soul-modal-in .2s var(--soul-ease)}',
      '.soul-modal:focus{outline:none}',
      '.soul-modal.wide{width:min(600px,100%)}',
      '.soul-modal-head{flex:none;display:flex;align-items:flex-start;justify-content:space-between;gap:var(--soul-s8);padding:22px var(--soul-s14) var(--soul-s12) var(--soul-s24)}',
      '.soul-modal-title{font:var(--dsw-font-base-16);font-weight:500;margin:0;color:var(--soul-ink)}',
      '.soul-modal-sub{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);margin-top:var(--soul-s4);line-height:1.5}',
      '.soul-modal-close{flex:none;width:28px;height:28px;border:0;background:transparent;border-radius:var(--soul-r-sm);color:var(--soul-ink3);cursor:pointer;display:grid;place-items:center}',
      '.soul-modal-close:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-modal-close svg{width:14px;height:14px}',
      '.soul-modal-body{flex:1 1 auto;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:var(--soul-s8) var(--soul-s24) 0;display:flex;flex-direction:column;gap:var(--soul-s16)}',
      '.soul-modal-actions{flex:none;display:flex;align-items:center;justify-content:flex-end;gap:var(--soul-s8);padding:var(--soul-s20) var(--soul-s24) 0;flex-wrap:wrap}',
      '.soul-modal-actions .soul-btn{min-width:72px}',
      '.soul-modal-actions .right{margin-left:auto}',
      '.soul-confirm-text{font:var(--dsw-font-xs-13);line-height:1.7;color:var(--soul-ink2);overflow-wrap:anywhere}',
      '.soul-confirm-list{max-height:220px;overflow-y:auto;padding:var(--soul-s10) var(--soul-s12);background:var(--soul-bg);border-radius:var(--soul-r-sm);font:var(--dsw-font-xxs-12);line-height:1.7;color:var(--soul-ink2)}',
      // Form fields inside modals (Spec 12 input)
      '.soul-form-field{display:flex;flex-direction:column;gap:var(--soul-s6)}',
      '.soul-form-label{font:var(--dsw-font-xxs-12);font-weight:500;color:var(--soul-ink2)}',
      '.soul-form-input{height:34px;padding:0 var(--soul-s12);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-md);background:var(--soul-layer3);color:var(--soul-ink);font:var(--dsw-font-xs-13)}',
      '.soul-form-input:focus{border-color:var(--soul-accent)}',
      '.soul-form-textarea{min-height:110px;padding:var(--soul-s10) var(--soul-s12);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-md);background:var(--soul-layer3);color:var(--soul-ink);font:var(--dsw-font-xs-13);line-height:1.6;resize:vertical}',
      '.soul-form-textarea:focus{border-color:var(--soul-accent)}',
      '.soul-form-hint{font-family:var(--soul-code);font-size:12px;color:var(--soul-ink3)}',
      // Consolidate dry-run preview layout (typographic grid, zero card cages)
      '.soul-cons-bar{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);flex-wrap:wrap}',
      '.soul-cons-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-top:.5px solid var(--soul-line);border-bottom:.5px solid var(--soul-line);padding:var(--soul-s12) 0;gap:var(--soul-s12)}',
      '.soul-cons-metric{display:flex;flex-direction:column;gap:2px}',
      '.soul-cons-metric-lbl{font:var(--dsw-font-xxs-12);color:var(--soul-ink3)}',
      '.soul-cons-metric-val{font:var(--dsw-font-s-14);font-weight:600;color:var(--soul-ink);font-variant-numeric:tabular-nums}',
      '.soul-cons-sec{display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-cons-sec-title{font:var(--dsw-font-xxs-12);font-weight:600;color:var(--soul-ink2)}',
      '.soul-cons-diff{padding:var(--soul-s8) 0;border-bottom:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:4px}',
      '.soul-cons-diff:last-child{border-bottom:0}',
      '.soul-cons-diff-meta{font:var(--dsw-font-xxs-12);color:var(--soul-ink3)}',
      '.soul-cons-old{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);text-decoration:line-through;overflow-wrap:anywhere}',
      '.soul-cons-kept{font:var(--dsw-font-xs-13);color:var(--soul-ink);overflow-wrap:anywhere}',
      '.soul-cons-shard-row{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);padding:var(--soul-s8) 0;border-bottom:.5px solid var(--soul-line);font:var(--dsw-font-xs-13)}',
      '.soul-cons-shard-row:last-child{border-bottom:0}',
      '.soul-cons-clean{padding:var(--soul-s12) 0;font:var(--dsw-font-xs-13);color:var(--soul-ink2);line-height:1.65}',
      // Toast (Spec 5.8 — top center, host toast pair, dynamic hold)
      '.soul-toast{position:fixed;top:40px;left:50%;transform:translate(-50%,0);z-index:1100;background:var(--dsw-alias-toast-bg,#202127);color:var(--dsw-alias-toast-label,#ffffff);border-radius:var(--soul-r-lg);box-shadow:var(--soul-shadow-toast);padding:var(--soul-s12) var(--soul-s16);display:flex;align-items:center;gap:var(--soul-s10);font:var(--dsw-font-s-14);width:max-content;max-width:min(640px,calc(100vw - 48px));animation:soul-toast-in .16s ease-out}',
      '.soul-toast button{border:0;background:transparent;color:var(--soul-accent);font-weight:600;cursor:pointer;padding:2px var(--soul-s4)}',
      '.soul-toast button.soul-toast-close{width:20px;height:20px;padding:0;opacity:.7;color:inherit;display:grid;place-items:center;flex:none}',
      '.soul-toast button.soul-toast-close:hover{opacity:1}',
      '.soul-toast button.soul-toast-close svg{width:14px;height:14px}',
      // Right-sidebar inspector
      '.soul-insp-head{flex:none;min-height:46px;padding:var(--soul-s8) var(--soul-s16);border-bottom:.5px solid var(--soul-line);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8)}',
      '.soul-insp-head-left{display:flex;align-items:center;gap:var(--soul-s8);min-width:0;flex:1}',
      '.soul-insp-head-right{display:flex;align-items:center;gap:var(--soul-s6);flex:none}',
      '.soul-insp-icon-btn{flex:none;width:28px;height:28px;padding:0;border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink3);cursor:pointer;display:grid;place-items:center}',
      '.soul-insp-icon-btn:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-insp-icon-btn svg{width:14px;height:14px}',
      '.soul-insp-ws-chip{flex:1;font:var(--dsw-font-xxs-12);color:var(--soul-ink3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.soul-insp-wb-btn{flex:none;height:28px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12);font-weight:500;white-space:nowrap;cursor:pointer;display:inline-flex;align-items:center;gap:var(--soul-s4)}',
      '.soul-insp-wb-btn:hover{background:var(--soul-hover);border-color:var(--soul-line2);color:var(--soul-ink)}',
      '.soul-insp-scroll{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:var(--soul-s16) var(--soul-s16) 28px;display:flex;flex-direction:column;gap:24px}',
      '.soul-insp-sec{display:flex;flex-direction:column}',
      '.soul-insp-sec-head{display:flex;align-items:center;justify-content:space-between;padding-bottom:var(--soul-s8);border-bottom:.5px solid var(--soul-line);font:var(--dsw-font-xxs-12);font-weight:600;color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-insp-sec-head.toggle{width:100%;border:0;border-bottom:.5px solid var(--soul-line);background:transparent;text-align:left;cursor:pointer}',
      '.soul-insp-sec-head.toggle:hover{color:var(--soul-ink2)}',
      '.soul-insp-sec-left{display:inline-flex;align-items:center;gap:var(--soul-s6)}',
      '.soul-insp-sec-caret{display:inline-flex;align-items:center;transition:transform var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-sec-head.toggle[aria-expanded=true] .soul-insp-sec-caret{transform:rotate(90deg);color:var(--soul-ink2)}',
      '.soul-insp-list{display:flex;flex-direction:column}',
      '.soul-insp-doc{border-bottom:.5px solid var(--soul-line)}',
      '.soul-insp-doc-row{display:flex;align-items:center;gap:var(--soul-s8);padding:10px var(--soul-s4);border-radius:var(--soul-r-sm)}',
      '.soul-insp-doc-row:hover{background:var(--soul-hover)}',
      '.soul-insp-doc-main{flex:1;min-width:0;border:0;padding:0;background:transparent;text-align:left;cursor:pointer;display:flex;align-items:center;gap:var(--soul-s8)}',
      '.soul-insp-doc-main:disabled{cursor:default;opacity:.5}',
      '.soul-insp-chev{flex:none;color:var(--soul-ink3);transition:transform var(--soul-motion) var(--soul-ease);display:inline-flex;align-items:center}',
      '.soul-insp-doc-main[aria-expanded=true] .soul-insp-chev{transform:rotate(90deg);color:var(--soul-ink)}',
      '.soul-insp-doc-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.soul-insp-doc-name{font:var(--dsw-font-xs-13);font-weight:500;color:var(--soul-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-insp-doc-sub{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.soul-insp-fresh{flex:none;font:var(--dsw-font-xxs-12);color:var(--soul-accent);background:var(--soul-accent-soft);border-radius:var(--soul-r-xs);padding:1px 6px;white-space:nowrap}',
      '.soul-insp-doc-stat{display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex:none}',
      '.soul-insp-doc-meta{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.soul-insp-doc-meta.warn{color:var(--soul-warn);font-weight:600}',
      '.soul-insp-bar{width:38px;height:2px;border-radius:999px;corner-shape:round;background:var(--soul-line);overflow:hidden;display:block}',
      '.soul-insp-bar-fill{display:block;height:100%;border-radius:999px;corner-shape:round;background:var(--soul-ink2);transition:width var(--soul-motion) var(--soul-ease)}',
      '.soul-insp-bar.warn .soul-insp-bar-fill{background:var(--soul-warn)}',
      '.soul-insp-edit-btn{flex:none;width:28px;height:28px;padding:0;border:0;border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink3);cursor:pointer;display:grid;place-items:center;opacity:.65}',
      '.soul-insp-doc-row:hover .soul-insp-edit-btn,.soul-insp-edit-btn:focus-visible{opacity:1}',
      '.soul-insp-edit-btn:hover:not(:disabled){background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-insp-edit-btn:disabled{opacity:.25;cursor:not-allowed}',
      '.soul-insp-preview{margin:0 0 var(--soul-s10);padding:var(--soul-s12) var(--soul-s14);border-radius:var(--soul-r-sm);border:.5px solid var(--soul-line);background:var(--soul-bg);max-height:240px;overflow-y:auto;scrollbar-gutter:stable}',
      '.soul-insp-preview .soul-muse-md-h1{font:var(--dsw-font-s-14);font-weight:600;margin:0 0 var(--soul-s6)}',
      '.soul-insp-preview .soul-muse-md-h2{font:var(--dsw-font-xs-13);font-weight:600;margin:var(--soul-s10) 0 var(--soul-s4);padding-bottom:0;border-bottom:0}',
      '.soul-insp-preview .soul-muse-md-h3{font:var(--dsw-font-xxs-12);font-weight:600;margin:var(--soul-s8) 0 var(--soul-s4)}',
      '.soul-insp-preview .soul-muse-md-p,.soul-insp-preview .soul-muse-md-ul li{font:var(--dsw-font-xxs-12);line-height:1.65;margin-bottom:var(--soul-s6)}',
      '.soul-insp-preview-foot{margin-top:var(--soul-s8);padding-top:var(--soul-s8);border-top:.5px solid var(--soul-line);display:flex;justify-content:flex-end}',
      '.soul-insp-link{border:0;padding:0;background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12);font-weight:500;cursor:pointer}',
      '.soul-insp-link:hover{color:var(--soul-ink);text-decoration:underline}',
      '.soul-insp-act{border-bottom:.5px solid var(--soul-line)}',
      '.soul-insp-act-btn{width:100%;padding:10px var(--soul-s4);border:0;background:transparent;text-align:left;cursor:pointer;display:flex;align-items:flex-start;gap:var(--soul-s8)}',
      '.soul-insp-act-btn:hover{background:var(--soul-hover)}',
      '.soul-insp-act-ico{flex:none;width:16px;height:16px;margin-top:1px;color:var(--soul-ink3);display:grid;place-items:center}',
      '.soul-insp-act-ico svg{width:14px;height:14px}',
      '.soul-insp-act-ico.search{color:var(--soul-accent)}',
      '.soul-insp-act-ico.guard{color:var(--soul-danger)}',
      '.soul-insp-act-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.soul-insp-act-title{font:var(--dsw-font-xs-13);color:var(--soul-ink);line-height:1.5;overflow-wrap:anywhere}',
      '.soul-insp-act-sub{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);line-height:1.5;overflow-wrap:anywhere}',
      '.soul-insp-act-time{flex:none;font:var(--dsw-font-xxs-12);color:var(--soul-ink3);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.soul-insp-act-tag{flex:none;font:var(--dsw-font-xxs-12);color:var(--soul-ink3);border:.5px solid var(--soul-line);border-radius:var(--soul-r-xs);padding:0 5px;white-space:nowrap}',
      '.soul-insp-act.reverted .soul-insp-act-title,.soul-insp-act.reverted .soul-insp-act-sub{color:var(--soul-ink3)}',
      '.soul-insp-act-body{padding:0 var(--soul-s4) var(--soul-s12) 28px;display:flex;flex-direction:column;gap:var(--soul-s8)}',
      '.soul-insp-act-field{display:flex;flex-direction:column;gap:var(--soul-s4)}',
      '.soul-insp-act-label{font:var(--dsw-font-xxs-12);color:var(--soul-ink3)}',
      '.soul-insp-act-pre{margin:0;padding:var(--soul-s8) var(--soul-s10);border-radius:var(--soul-r-sm);border:.5px solid var(--soul-line);background:var(--soul-bg);font:var(--dsw-font-xxs-12);line-height:1.6;color:var(--soul-ink);white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow-y:auto}',
      '.soul-insp-act-note{font:var(--dsw-font-xxs-12);color:var(--soul-warn);line-height:1.5}',
      '.soul-insp-act-hit{display:flex;flex-direction:column;gap:2px;padding:var(--soul-s6) 0;border-bottom:.5px solid var(--soul-line)}',
      '.soul-insp-act-hit:last-child{border-bottom:0}',
      '.soul-insp-act-hit-meta{font:var(--dsw-font-xxs-12);color:var(--soul-ink3)}',
      '.soul-insp-act-hit-text{font:var(--dsw-font-xxs-12);line-height:1.55;color:var(--soul-ink);overflow-wrap:anywhere}',
      '.soul-insp-act-foot{display:flex;align-items:center;gap:var(--soul-s12)}',
      '.soul-insp-act-revert{height:26px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12);cursor:pointer}',
      '.soul-insp-act-revert:hover:not(:disabled){border-color:var(--soul-danger);color:var(--soul-danger)}',
      '.soul-insp-empty{padding:var(--soul-s14) var(--soul-s4);font:var(--dsw-font-xxs-12);color:var(--soul-ink3);line-height:1.6}',
      '.soul-insp-quick{flex:none;border-top:.5px solid var(--soul-line);background:var(--soul-panel)}',
      '.soul-insp-quick-err{padding:var(--soul-s8) var(--soul-s16) 0;font:var(--dsw-font-xxs-12);line-height:1.5;color:var(--soul-danger)}',
      '.soul-insp-quick-row{display:flex;flex-direction:column;gap:var(--soul-s8);padding:var(--soul-s10) var(--soul-s16)}',
      '.soul-insp-quick-bar{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8)}',
      '.soul-insp-quick-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:var(--soul-r-sm);background:var(--soul-bg);border:.5px solid var(--soul-line);flex:none}',
      '.soul-insp-quick-seg button{height:24px;padding:0 var(--soul-s8);border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xxs-12);cursor:pointer;white-space:nowrap}',
      '.soul-insp-quick-seg button.active{background:var(--soul-panel);color:var(--soul-ink);font-weight:600}',
      '.soul-insp-quick-input{width:100%;min-width:0;height:32px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-sm);background:var(--soul-layer3);color:var(--soul-ink);font:var(--dsw-font-xs-13)}',
      '.soul-insp-quick-input:focus{border-color:var(--soul-accent)}',
      '.soul-insp-quick-send{flex:none;height:28px;padding:0 var(--soul-s12);border:0;border-radius:var(--soul-r-sm);background:var(--soul-btn-fill);color:var(--soul-on-brand);font:var(--dsw-font-xxs-12);font-weight:500;white-space:nowrap;cursor:pointer}',
      '.soul-insp-quick-send:hover:not(:disabled){background:var(--soul-btn-fill-hover)}',
      '.soul-wb-engine-line{font:var(--dsw-font-xxs-12);color:var(--soul-ink2);font-variant-numeric:tabular-nums;line-height:1.6}',
      '.soul-insp-topics-block{padding:var(--soul-s10) var(--soul-s4) var(--soul-s4);display:flex;flex-direction:column;gap:var(--soul-s6)}',
      '.soul-insp-topics-lbl{font:var(--dsw-font-xxs-12);color:var(--soul-ink3)}',
      '.soul-insp-topics-row{display:flex;flex-wrap:wrap;gap:var(--soul-s6)}',
      '.soul-insp-topic-btn{height:24px;padding:0 var(--soul-s8);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-bg);color:var(--soul-ink2);font:var(--dsw-font-xxs-12);cursor:pointer;display:inline-flex;align-items:center;gap:4px}',
      '.soul-insp-topic-btn:hover{background:var(--soul-hover);border-color:var(--soul-accent);color:var(--soul-accent)}',
      '.soul-insp-tidy-btn{height:22px;padding:0 var(--soul-s8);border:.5px solid var(--soul-line);border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-warn);font:var(--dsw-font-xxs-12);font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:4px}',
      '.soul-insp-tidy-btn:hover{background:var(--soul-warn-bg)}',
      '.soul-insp-act-ico.consolidate{color:var(--soul-accent)}',
      // Quotes time window & engineering digests
      '.soul-raws-days{display:flex;align-items:center;gap:var(--soul-s4);flex-wrap:wrap}',
      '.soul-raws-day-btn{height:24px;padding:0 var(--soul-s8);border:0;border-radius:var(--soul-r-xs);background:transparent;color:var(--soul-ink3);font:var(--dsw-font-xxs-12);cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-raws-day-btn:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-raws-day-btn.active{background:var(--soul-panel);color:var(--soul-ink);font-weight:600;box-shadow:inset 0 0 0 .5px var(--soul-line)}',
      '.soul-digest-ents{display:flex;flex-wrap:wrap;gap:var(--soul-s6)}',
      '.soul-ent-btn{height:26px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:var(--soul-bg);color:var(--soul-ink2);font-family:var(--soul-code);font-size:12px;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:background-color var(--soul-motion) var(--soul-ease),border-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-ent-btn:hover{background:var(--soul-hover);border-color:var(--soul-accent);color:var(--soul-accent)}',
      '.soul-ent-rel{font-family:var(--soul-font);color:var(--soul-ink3);font-size:12px}',
      // Bi-Temporal Fact Timeline (2-column matching workbench grammar)
      '.soul-tl-split{flex:1;min-height:0;height:100%;display:grid;grid-template-columns:minmax(320px,388px) minmax(0,1fr);background:var(--soul-bg)}',
      '.soul-tl-pane{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-bg);border-right:.5px solid var(--soul-line)}',
      '.soul-tl-head{flex:none;padding:var(--soul-s14) var(--soul-s14) var(--soul-s12);border-bottom:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:var(--soul-s10)}',
      '.soul-tl-scope-row{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);flex-wrap:wrap}',
      '.soul-tl-item{position:relative;width:100%;padding:10px var(--soul-s12);border:.5px solid transparent;border-radius:var(--soul-r-sm);background:transparent;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:4px}',
      '.soul-tl-item:hover{background:var(--soul-hover)}',
      '.soul-tl-item.active{background:var(--soul-panel);border-color:var(--soul-line)}',
      '.soul-tl-item.active::before{content:"";position:absolute;left:0;top:10px;bottom:10px;width:2px;border-radius:2px;background:var(--soul-accent)}',
      '.soul-tl-item.superseded .soul-tl-obj{color:var(--soul-ink3)}',
      '.soul-tl-item-top{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);min-width:0}',
      '.soul-tl-subj{font:var(--dsw-font-xs-13);font-weight:600;color:var(--soul-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.soul-tl-meta{display:inline-flex;align-items:center;gap:var(--soul-s6);font:var(--dsw-font-xxs-12);color:var(--soul-ink3);font-variant-numeric:tabular-nums;flex:none}',
      '.soul-tl-pin-ico{color:var(--soul-accent);display:inline-flex;align-items:center}',
      '.soul-tl-obj{font:var(--dsw-font-xs-13);line-height:1.5;color:var(--soul-ink2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}',
      '.soul-tl-detail{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--soul-panel)}',
      '.soul-tl-detail-head{flex:none;min-height:52px;padding:var(--soul-s10) var(--soul-s24);border-bottom:.5px solid var(--soul-line);display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s12);flex-wrap:wrap}',
      '.soul-tl-detail-title{margin:0;font:var(--dsw-font-s-14);font-weight:600;color:var(--soul-ink)}',
      '.soul-tl-detail-sub{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);margin-top:2px}',
      '.soul-tl-detail-acts{display:flex;align-items:center;gap:var(--soul-s8);flex:none}',
      '.soul-tl-revise{flex:none;padding:var(--soul-s12) var(--soul-s24);border-bottom:.5px solid var(--soul-line);background:var(--soul-bg);display:flex;align-items:center;gap:var(--soul-s8);flex-wrap:wrap}',
      '.soul-tl-revise input{flex:1;min-width:200px;height:32px;padding:0 var(--soul-s10);border:.5px solid var(--soul-line2);border-radius:var(--soul-r-sm);background:var(--soul-panel);color:var(--soul-ink);font:var(--dsw-font-xs-13)}',
      '.soul-tl-revise input:focus{border-color:var(--soul-accent)}',
      '.soul-tl-body{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:28px var(--soul-s32) 64px;display:flex;flex-direction:column;align-items:center}',
      '.soul-tl-sheet{width:100%;max-width:680px;display:flex;flex-direction:column;gap:28px}',
      '.soul-tl-sec{display:flex;flex-direction:column;gap:var(--soul-s12)}',
      '.soul-tl-sec-title{margin:0;font:var(--dsw-font-xxs-12);font-weight:600;color:var(--soul-ink3);padding-bottom:var(--soul-s6);border-bottom:.5px solid var(--soul-line)}',
      '.soul-tl-rail{display:flex;flex-direction:column}',
      '.soul-tl-node{position:relative;display:grid;grid-template-columns:20px minmax(0,1fr);gap:var(--soul-s12);padding:0 0 var(--soul-s20)}',
      '.soul-tl-node:last-child{padding-bottom:0}',
      '.soul-tl-node:not(:last-child)::before{content:"";position:absolute;left:5px;top:14px;bottom:0;width:1px;background:var(--soul-line2)}',
      '.soul-tl-dot{width:11px;height:11px;margin-top:5px;border-radius:50%;corner-shape:round;border:1.5px solid var(--soul-ink3);background:var(--soul-panel);position:relative;z-index:1}',
      '.soul-tl-node.active .soul-tl-dot{border-color:var(--soul-accent);background:var(--soul-accent)}',
      '.soul-tl-node-main{min-width:0;display:flex;flex-direction:column;gap:4px}',
      '.soul-tl-node-head{display:flex;align-items:baseline;gap:var(--soul-s4) var(--soul-s10);flex-wrap:wrap;font:var(--dsw-font-xxs-12);color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-tl-node-state{white-space:nowrap}',
      '.soul-tl-node-time{color:var(--soul-ink3)}',
      '.soul-tl-node.active .soul-tl-node-state{color:var(--soul-accent);font-weight:600}',
      '.soul-tl-node-val{font:var(--dsw-font-s-14);color:var(--soul-ink);line-height:1.7;overflow-wrap:anywhere}',
      '.soul-tl-node:not(.active) .soul-tl-node-val{color:var(--soul-ink2)}',
      '.soul-tl-src-row{padding:var(--soul-s10) 0;border-bottom:.5px solid var(--soul-line);display:flex;flex-direction:column;gap:4px}',
      '.soul-tl-src-row:last-child{border-bottom:0}',
      '.soul-tl-src-meta{display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s8);font:var(--dsw-font-xxs-12);color:var(--soul-ink3);font-variant-numeric:tabular-nums}',
      '.soul-tl-src-text{font:var(--dsw-font-xs-13);color:var(--soul-ink2);line-height:1.6;overflow-wrap:anywhere}',
      // Command Palette (Ctrl+K, Spec 5.5 glass surface + Spec 12 keycap)
      '.soul-cmdk-btn{height:28px;padding:0 var(--soul-s8);border:.5px solid var(--soul-line);border-radius:var(--soul-r-sm);background:transparent;color:var(--soul-ink2);font:var(--dsw-font-xxs-12);display:inline-flex;align-items:center;gap:var(--soul-s6);cursor:pointer;transition:background-color var(--soul-motion) var(--soul-ease),color var(--soul-motion) var(--soul-ease)}',
      '.soul-cmdk-btn:hover{background:var(--soul-hover);color:var(--soul-ink)}',
      '.soul-cmdk-btn svg{width:13px;height:13px;color:var(--soul-ink3)}',
      '.soul-kbd{display:inline-flex;align-items:center;justify-content:center;height:16px;padding:0 4px;border-radius:var(--soul-r-xs);background:var(--dsw-alias-tooltip-key-bg,rgba(38,49,72,.06));font-family:var(--soul-code);font-size:11px;color:var(--soul-ink3);line-height:1}',
      '.soul-cmdk-root{position:fixed;inset:0;z-index:1000;background:var(--dsw-alias-bg-mask-1,#0000003d);display:flex;align-items:flex-start;justify-content:center;padding:12vh var(--soul-s24) var(--soul-s24);animation:soul-fade .16s var(--soul-ease)}',
      '.soul-cmdk{width:min(540px,100%);max-height:min(70vh,calc(100dvh - 120px));display:flex;flex-direction:column;overflow:hidden;border:0;border-radius:var(--soul-r-lg);background:var(--dsw-menu-surface-fill,#fcfdfeb3);backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));box-shadow:var(--soul-shadow);animation:soul-modal-in .16s var(--soul-ease)}',
      '.soul-cmdk:focus{outline:none}',
      '.soul-cmdk-head{flex:none;display:flex;align-items:center;gap:var(--soul-s8);padding:var(--soul-s12) var(--soul-s16);border-bottom:.5px solid var(--soul-line);color:var(--soul-ink3)}',
      '.soul-cmdk-head svg{width:15px;height:15px;flex:none}',
      '.soul-cmdk-head input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:var(--soul-ink);font:var(--dsw-font-s-14)}',
      '.soul-cmdk-head input::placeholder{color:var(--soul-ink3)}',
      '.soul-cmdk-list{flex:1 1 auto;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding:var(--soul-s6)}',
      '.soul-cmdk-group{padding:var(--soul-s6) var(--soul-s10) 4px;font:var(--dsw-font-xxs-12);font-weight:600;color:var(--soul-ink3)}',
      '.soul-cmdk-item{width:100%;min-height:34px;padding:6px var(--soul-s10);border:0;border-radius:var(--soul-r-md);background:transparent;color:var(--soul-ink);font:var(--dsw-font-xs-13);text-align:left;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:var(--soul-s10)}',
      '.soul-cmdk-item:hover,.soul-cmdk-item.active{background:var(--soul-hover)}',
      '.soul-cmdk-item-sub{font:var(--dsw-font-xxs-12);color:var(--soul-ink3);white-space:nowrap;flex:none}',
      '.soul-cmdk-empty{padding:var(--soul-s24);text-align:center;font:var(--dsw-font-xs-13);color:var(--soul-ink3)}',
      '.soul-check-row{display:inline-flex;align-items:center;gap:var(--soul-s8);font:var(--dsw-font-xs-13);color:var(--soul-ink2);cursor:pointer}',
      // Responsive, touch & motion accessibility (Spec Ch. 8 & 12)
      '@media(max-width:1100px){.soul-split-grid{grid-template-columns:1fr}.soul-split-pane.preview{padding-left:0;padding-top:var(--soul-s16);border-left:0;border-top:.5px solid var(--soul-line)}}',
      '@media(max-width:960px){.soul-wb-split{grid-template-columns:220px minmax(0,1fr)}.soul-cons-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '@media(max-width:760px){.soul-wb-topbar{padding:0 var(--soul-s16)}.soul-wb-split{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)}.soul-wb-nav{border-right:0;border-bottom:.5px solid var(--soul-line);max-height:230px}.soul-muse-canvas,.soul-wb-settings,.soul-raws-reader-body,.soul-tl-body{padding:var(--soul-s20) var(--soul-s16) var(--soul-s32)}.soul-wb-set-copy{padding-right:0}.soul-wb-code-val{max-width:100%}.soul-raws-split,.soul-tl-split{grid-template-columns:1fr;grid-template-rows:minmax(220px,42vh) minmax(0,1fr)}.soul-raws-pane,.soul-tl-pane{border-right:0;border-bottom:.5px solid var(--soul-line)}.soul-cmdk-btn .soul-kbd{display:none}}',
      '@media(max-width:560px){.soul-wb-topbar{padding:0 var(--soul-s12);gap:var(--soul-s8)}.soul-wb-tabs{gap:var(--soul-s12)}.soul-wb-tab{padding:0 var(--soul-s4)}.soul-cmdk-btn{padding:0 var(--soul-s8)}.soul-cmdk-btn .soul-cmdk-lbl{display:none}.soul-muse-editor-bar,.soul-raws-reader-head,.soul-tl-detail-head{padding:var(--soul-s8) var(--soul-s14)}}',
      '@media(hover:none){.soul-insp-edit-btn,.soul-wb-ws-add-topic{opacity:1}}',
      '@media(pointer:coarse){.soul-wb-tab{min-width:44px}.soul-wb-nav-item,.soul-raws-item,.soul-tl-item,.soul-cmdk-item,.soul-insp-doc-row,.soul-insp-act-btn{min-height:44px}}',
      '@media(prefers-reduced-motion:reduce){.soul-root *,.soul-root *::before,.soul-root *::after,.soul-insp-root *,.soul-insp-root *::before,.soul-insp-root *::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}}',
    ].join('')

    var ZH = {"soul":"记忆与人格","save":"保存","saving":"保存中…","enable_memory":"启用记忆","confirm":"确认","no_match":"没有符合条件的记忆","error_body":"读取记忆失败：连不上本地库。检查 mind.db 是否在、或稍后重试。","loading":"加载中…","action_failed":"操作失败：{0}","time_just_now":"刚刚","time_minutes":"{0} 分钟前","time_hours":"{0} 小时前","time_days":"{0} 天前","time_weeks":"{0} 周前","time_months":"{0} 个月前","never":"从未","err_secret_refused":"这段文本里有密钥，没有保存。去掉密钥再试。","status_vector_on":"向量路 开","status_vector_off":"语义搜索未启用","status_vector_unknown":"向量路 未知","status_db_ok":"本地库 连上","status_db_error":"本地库 连不上","export_json":"导出 JSON","export_done":"已导出","backup_done":"已保存备份","trash_keep_label":"自动清理：保留最近","trash_clear_btn":"清空回收站","trash_confirm_text":"确认清空回收站？所有已删除的原话将被永久删除，删了不可恢复。","trash_cleared":"已清空 {0} 条","trash_days_saved":"已设为保留 {0} 天","raw_search_placeholder":"搜索原话…","raw_delete":"删除","raw_delete_confirm_none":"这句没被任何记忆用到，删了不影响。","raw_delete_confirm_cited":"被 {0} 条记忆用到，删了那几条的出处会少一条。","raw_delete_ok":"删了，可以撤销。","raw_restore":"恢复","raw_restored":"恢复了。","raw_cleanup":"清理","raw_cleanup_done":"清理了 {0} 条，可在「已删除」里恢复。","raw_load_more":"加载更多（还有 {0} 条）","raw_load_more_approx":"加载更多","cancel":"取消","close":"关闭","confirm_please":"请确认这一步","raw_deleted_empty":"回收站是空的","raw_detail_title":"原话详情","undo":"撤销","raw_keep_now":"立即清除","raw_keep_forever":"永久保留","raw_keep_now_confirm":"无引用原话会立即移入回收站；被记忆引用的出处保留。","raw_keep_now_action":"立即清除原话","raw_keep_cleaned":"已移入回收站 {0} 条","raw_keep_invalid":"保留天数须为大于等于 1 的整数","settings_saved":"设置已保存","forget_undo_done":"记忆及其原话已恢复","forget_undo_partial":"只撤回一部分：回来 {0} 项；已在别处删掉 {1} 项；已被清空 {2} 项；其他没回来 {3} 项","forget_undo_already":"这些条目本来就在，不用再撤","forget_undo_done_mixed":"已撤回：回来 {0} 项，另有 {1} 项本来就在","forget_undo_expired":"这个撤销已经失效，没法按它恢复","raw_delete_plain":"删了","toast_close":"关闭","settings_broken_hint":"设置文件读不出来：下面这些开关一律只读，改不动。修好文件（或删掉它重新初始化）再回来。","export_markdown_done":"已导出可读 Markdown 备份","muse_default_name":"助手","muse_status_on":"已启用","muse_status_off":"已暂停","muse_card_soul":"原则与风格","muse_card_global":"全体记忆","muse_card_workspace":"本项目记忆","muse_no_workspace":"当前未打开项目工作区","muse_chars":"字","muse_unsaved":"未保存","muse_saved":"已保存","muse_about_identity":"关于此文件：记录它的名字、对你的称呼、角色设定与风格气质。每轮对话都会读取；平时模型不主动修改，仅当你明确要求时按指示更新。此说明不会写入文件。","muse_about_soul":"关于此文件：定义它的核心原则、行为边界与语言表达习惯。每轮对话都会注入提示词；平时模型不主动修改，仅当你明确要求时按指示更新。此说明不会写入文件。","muse_about_global_memory":"关于此文件：跨工作区的长期记忆。「## 关于你」放个人偏好与背景，「## 跨项目记忆」放长期安排与重要结论。每轮作为背景注入，你和模型都可以直接更新。此说明不会写入文件。","muse_about_ws_memory":"关于此文件：当前项目工作区的专属记忆，存放在 ~/.dsh/mind/workspaces/ 下，不会污染项目 Git 仓库。每轮作为背景注入，你和模型都可以直接更新。此说明不会写入文件。","muse_guide_desc":"检视当前会话注入的人设与记忆文档及近期动态，并一键跳转工作台编辑。","muse_tab_docs":"文档","muse_tab_raws":"原话搜索","muse_tab_settings":"设置","muse_empty_activity":"模型更新记忆、检索原话或触发密钥拦截时，会显示在这里。","mind_right_tab":"记忆","mind_about_lead":"关于此文件：","mind_group_global":"全局文档","mind_group_workspaces":"项目记忆","mind_ws_empty":"打开任意项目工作区后会自动显示在这里。","mind_ws_current":"当前","mind_ws_uncreated":"未创建","mind_ws_delete":"删除","mind_ws_delete_title":"删除项目记忆","mind_ws_delete_confirm":"确定删除「{0}」的项目记忆文件（MEMORY.md）吗？删除后无法恢复。","mind_ws_deleted":"已删除项目记忆","mind_budget_over":"超出常驻注入字数上限，超出部分将在提示词中截断","mind_mode_read":"阅读","mind_mode_edit":"编辑","mind_dblclick_edit":"双击进入编辑","mind_set_core_title":"核心与护栏","mind_set_enable_desc":"每轮对话注入人设与长期记忆，并允许模型维护 MEMORY.md。","mind_set_dir_title":"本地存储目录","mind_set_dir_desc":"所有 Markdown 文档与原话库均保存在本地，绝不写入项目 Git 仓库。","mind_set_secret_title":"密钥防泄漏护栏","mind_set_secret_desc":"写入文档或原话库前自动拦截 API Key、Token、私钥等敏感凭证。","mind_set_always_on":"始终开启","mind_set_raw_title":"原话记录保留策略（供 mind_memory_search 追溯）","raw_slim_label":"原话瘦身","raw_slim_desc":"自动过滤纯应答、寒暄等无信息短句，不落库。","raw_keep_label":"逐字原话保留时长","raw_keep_desc":"到期后未被引用的原话自动移入回收站。","raw_keep_days_opt":"按天保留","raw_keep_none":"立即清理","trash_days_label":"回收站保留天数","trash_days_desc":"0 表示永久保留，超过天数后自动彻底清理。","purge_trash":"立即清空","mind_set_export_title":"导出与备份","export_md":"导出 Markdown","mind_export_backup":"备份数据库 (mind.db)","mind_doc_identity_sub":"身份与称呼","mind_scope_global_session":"全局会话","mind_open_workbench":"工作台","mind_insp_injected_title":"本轮注入文档","mind_insp_activity_title":"近期动态","mind_edit_in_workbench":"在工作台编辑","mind_role_user":"你","mind_role_assistant":"助手","mind_raw_filter_user":"我说的","mind_raw_filter_all":"全部","mind_raw_filter_trash":"回收站","mind_raw_search_clear":"清除搜索","mind_raw_meta_time":"记录时间","mind_raw_meta_status":"状态","mind_raw_status_archived":"已存档（供 mind_memory_search 检索）","mind_raw_status_deleted":"位于回收站（可随时恢复）","mind_raw_empty_pick":"在左侧选择一条原话以查看完整内容。","mind_raw_empty":"暂无原话记录。对话结束后会自动存档，供 mind_memory_search 随时回溯。","mind_set_page_desc":"记忆注入、原话保留与本地备份策略。","mind_export_md_desc":"导出所有人设、记忆文档与专题分片为单个可读 .md 文件。","mind_export_json_desc":"导出完整结构化数据，便于脚本分析或迁移。","mind_export_backup_desc":"热拷贝本地 SQLite 数据库快照（mind.db），保存位置由你在弹出的窗口里选择。","mind_export_btn":"导出","mind_backup_btn":"立即备份","mind_import_json":"从 JSON 导入","mind_import_json_desc":"选择之前导出的 .json 文件，覆盖恢复 IDENTITY.md、SOUL.md、全体与各项目 MEMORY.md 及专题分片。","mind_import_btn":"选择文件","mind_import_title":"从 JSON 导入","mind_import_confirm":"导入会覆盖当前对应的 Markdown 文档（IDENTITY.md、SOUL.md、全体与各项目 MEMORY.md 及专题分片），覆盖后无法撤销。确定继续吗？","mind_import_invalid":"这个文件不是合法的 dsh-memora JSON 导出，没有导入。","mind_import_done":"已导入 {0} 份文档","err_settings_corrupt":"设置文件已损坏，请检查 panel-settings.json","mind_refresh":"刷新","mind_fresh_badge":"刚更新","mind_act_reverted":"已撤回","mind_act_before":"修改前","mind_act_after":"修改后","mind_act_section":"目标小节","mind_act_appended":"追加内容","mind_act_chars":"字数变化","mind_act_truncated":"超出常驻注入上限，末尾内容不会被注入。","mind_act_query":"搜索词","mind_act_days":"时间范围（{0}）","mind_act_hits":"命中 {0} 条","mind_act_guard_target":"被拦截目标","mind_act_guard_rule":"规则","mind_act_revert":"撤回","mind_act_reverting":"撤回中…","mind_quick_target_ws":"本项目","mind_quick_target_global":"全体","mind_quick_placeholder":"随手记一条约定，或 #专题名 归档专题…","mind_quick_send":"写入","mind_quick_sending":"写入中…","mind_md_empty":"还没有内容，双击此处或切到编辑模式开始编写…","mind_fmt_bold":"加粗","mind_fmt_italic":"斜体","mind_fmt_h1":"一级标题","mind_fmt_h2":"二级标题","mind_fmt_h3":"三级标题","mind_fmt_ul":"列表项","mind_fmt_code":"行内代码","mind_fmt_bold_sample":"加粗文本","mind_fmt_italic_sample":"斜体文本","mind_fmt_code_sample":"代码","mind_mode_split":"分屏","mind_discard_draft":"放弃修改","mind_doc_filter_placeholder":"筛选文档与专题…","mind_doc_filter_empty":"没有匹配的文档或专题","mind_outline_label":"章节目录","mind_back_to_parent":"返回主文档","mind_pinned_hint":"已置顶：超预算时优先保留","mind_topics_label":"专题分片","mind_topic_expand":"展开专题分片","mind_topic_collapse":"收起专题分片","mind_topics_badge":"{0} 个专题分片","mind_topic_new":"新建专题","mind_topic_new_title":"新建专题分片","mind_topic_new_sub":"按主题独立归档，不挤占主 MEMORY.md 常驻字数。","mind_topic_scope_label":"归属范围","mind_topic_scope_global":"全局专题","mind_topic_scope_ws":"项目专题：{0}","mind_topic_name_label":"专题名称","mind_topic_name_placeholder":"例如：部署规范、数据库、代码风格","mind_topic_path_preview":"保存路径：topics/{0}.md","mind_topic_create_btn":"创建并编辑","mind_topic_created":"已创建专题 {0}.md","mind_topic_delete":"删除专题","mind_topic_delete_title":"删除专题分片","mind_topic_delete_confirm":"确定删除专题「{0}.md」吗？删除后无法恢复。","mind_topic_deleted":"已删除专题分片","mind_about_topic":"关于此文件：按主题拆分的 L1 专题分片（topics/*.md）。平时不占每轮常驻字数，仅在对话相关或调用 mind_memory_search 时按需检索。此说明不会写入文件。","err_invalid_topic":"专题名称无效，请输入字母、数字或中文名称。","mind_consolidate_btn":"整理记忆","mind_consolidate_slim_btn":"整理瘦身","mind_consolidate_title":"记忆整理预览","mind_consolidate_sub":"纯本地确定性整理，不消耗任何模型额度；被合并的旧条目会自动转入双时态事实账本留档。","mind_consolidate_scope_current":"当前范围","mind_consolidate_scope_all":"全部工作区","mind_consolidate_stat_chars":"预计字数","mind_consolidate_stat_dedup":"合并重复","mind_consolidate_stat_shards":"拆出专题","mind_consolidate_stat_facts":"同步事实","mind_consolidate_retired_title":"将被合并归档的重复条目","mind_consolidate_shards_title":"超限章节将拆入专题分片","mind_consolidate_clean":"当前记忆结构很整洁，暂无重复条目或超限章节。仍可执行一次事实同步与本地索引优化。","mind_consolidate_confirm":"确认执行整理","mind_consolidate_running":"整理中…","mind_consolidate_done":"整理完成：去重 {0} 条，拆片 {1} 个，同步事实 {2} 条","mind_consolidate_noop":"已完成索引优化与事实检查，文档无需变动","mind_consolidate_old":"归档旧句","mind_consolidate_kept":"保留新句","muse_tab_timeline":"时间线","mind_tl_search_placeholder":"搜索主题、属性或结论…","mind_tl_filter_active":"现行","mind_tl_filter_superseded":"历史","mind_tl_filter_all":"全部","mind_tl_scope_all":"全部范围","mind_tl_scope_global":"全局","mind_tl_scope_ws":"本项目","mind_tl_new_btn":"记录事实","mind_tl_new_title":"记录双时态事实","mind_tl_new_sub":"若同一主题与属性已存在旧值，系统会自动为旧值标记失效时间并保留演进链。","mind_tl_field_subject":"主题","mind_tl_field_subject_ph":"例如：存储架构、代码规范、个人偏好","mind_tl_field_predicate":"属性","mind_tl_field_predicate_ph":"例如：数据库、测试命令、沟通风格","mind_tl_field_object":"结论","mind_tl_field_object_ph":"例如：使用 SQLite WAL 模式","mind_tl_field_pinned":"置顶此事实（检索时优先展示）","mind_tl_save_btn":"写入事实","mind_tl_saved":"已写入事实","mind_tl_updated":"已更新结论，旧版本已归档至演进链","mind_tl_revise_btn":"更新结论","mind_tl_revise_placeholder":"输入新结论，回车或保存将自动生成新版本…","mind_tl_pin_btn":"置顶","mind_tl_unpin_btn":"取消置顶","mind_tl_pinned_tag":"已置顶","mind_tl_versions":"{0} 版","mind_tl_status_active":"现行有效","mind_tl_status_superseded":"已被替代","mind_tl_valid_from":"生效于 {0}","mind_tl_valid_range":"{0} ～ {1}","mind_tl_rail_title":"双时态演进链","mind_tl_graph_title":"关联实体图谱","mind_tl_graph_neighbors":"关联邻居","mind_tl_sources_title":"关联原话出处","mind_tl_jump_raw":"在原话中查看","mind_tl_empty":"暂无结构化事实。执行「整理记忆」或点击右上角「记录事实」即可沉淀双时态演进账本。","mind_tl_empty_pick":"在左侧选择一条事实以查看完整演进时间线与图谱关联。","mind_raw_filter_digests":"工程摘要","mind_raw_days_all":"全部时间","mind_raw_days_7":"近 7 天","mind_raw_days_30":"近 30 天","mind_raw_meta_match":"召回依据","mind_raw_match_keyword":"分词关键词命中","mind_raw_match_semantic":"本地语义向量","mind_raw_match_graph":"实体图谱关联","mind_raw_match_hybrid":"关键词 + 语义多路融合","mind_digest_empty":"暂无工程操作摘要。模型修改文件、执行命令或定位报错后会自动沉淀于此。","mind_digest_empty_pick":"在左侧选择一条工程摘要以查看涉及的文件与实体。","mind_digest_entities":"关联实体与文件","mind_digest_search_entity":"检索该实体","mind_cmdk_trigger":"快速跳转","mind_cmdk_placeholder":"搜索文档、专题、或执行整理与页面切换…","mind_cmdk_empty":"没有匹配的文档或快捷操作","mind_cmdk_group_actions":"快捷操作","mind_cmdk_group_docs":"文档与专题","mind_cmdk_group_nav":"页面切换","mind_set_proactive_label":"主动历史召回","mind_set_proactive_desc":"对话涉及历史问题时，按意图门控自动补充高置信原话、专题与事实线索。","mind_set_maint_title":"记忆整理与索引状态","mind_set_consolidate_label":"记忆整理与瘦身","mind_set_consolidate_desc":"纯本地零模型去重、将超限章节自动拆入专题分片，并优化本地图谱与 SQLite 统计。","mind_set_consolidate_btn":"预览并整理","mind_set_engine_label":"本地索引概览","mind_set_engine_summary":"原话 {0} · 分块 {1} · 专题 {2} · 现行事实 {3} · 图谱 {4}/{5}","mind_set_tools_label":"记忆工具","mind_set_tools_ok":"模型可用的记忆工具已注册（{0}/{1}）","mind_set_tools_off":"记忆工具未完整注册（{0}/{1}），模型无法写入记忆","mind_set_tools_unknown":"读不到记忆工具状态","mind_insp_topics_title":"当前专题分片","mind_insp_tidy_btn":"整理","mind_insp_view_timeline":"在时间线查看","mind_act_cons_summary":"整理明细","mind_act_cons_shards":"已拆出专题","mind_act_fact_value":"事实结论","mind_act_import_summary":"导入结果","mind_act_delete_target":"已删除目标"}
    var EN = {"soul":"Memory & Persona","save":"Save","saving":"Saving…","enable_memory":"Enable memory","confirm":"Confirm","no_match":"No matching memory","error_body":"Could not read memory: the local database is unreachable. Check whether mind.db exists, or try again later.","loading":"Loading…","action_failed":"Action failed: {0}","time_just_now":"just now","time_minutes":"{0}m ago","time_hours":"{0}h ago","time_days":"{0}d ago","time_weeks":"{0}w ago","time_months":"{0}mo ago","never":"never","err_secret_refused":"That text looks like a credential, so it was not saved. Remove it and try again.","status_vector_on":"Vector on","status_vector_off":"Semantic search off","status_vector_unknown":"Vector unknown","status_db_ok":"Database connected","status_db_error":"Database unreachable","export_json":"Export JSON","export_done":"Exported","backup_done":"Backup saved","trash_keep_label":"Auto-clean: keep last","trash_clear_btn":"Empty recycle bin","trash_confirm_text":"Empty the recycle bin? All recycled fragments will be permanently removed; this cannot be undone.","trash_cleared":"Removed {0}","trash_days_saved":"Now keeping {0} days","raw_search_placeholder":"Search quotes…","raw_delete":"Delete","raw_delete_confirm_none":"No memory uses this one; deleting it changes nothing else.","raw_delete_confirm_cited":"Used by {0} memories; deleting it leaves them one source short.","raw_delete_ok":"Deleted. You can undo.","raw_restore":"Restore","raw_restored":"Restored.","raw_cleanup":"Clean up","raw_cleanup_done":"Cleaned {0}; restore them under Deleted.","raw_load_more":"Load more ({0} left)","raw_load_more_approx":"Load more","cancel":"Cancel","close":"Close","confirm_please":"Please confirm this step","raw_deleted_empty":"The trash is empty","raw_detail_title":"Quote detail","undo":"Undo","raw_keep_now":"Clear now","raw_keep_forever":"Keep forever","raw_keep_now_confirm":"Uncited quotes will enter the recycle bin now; cited sources remain.","raw_keep_now_action":"Clear quotes now","raw_keep_cleaned":"Moved {0} quotes to the recycle bin","raw_keep_invalid":"Days must be an integer of at least 1","settings_saved":"Settings saved","forget_undo_done":"Memory and its quotes restored","forget_undo_partial":"Only part came back: {0} restored, {1} deleted elsewhere, {2} purged, {3} other items missing","forget_undo_already":"These are already back, nothing to undo","forget_undo_done_mixed":"Undone: {0} restored, {1} were already back","forget_undo_expired":"This undo has expired; nothing can be restored with it","raw_delete_plain":"Deleted","toast_close":"Close","settings_broken_hint":"The settings file cannot be read: the switches below are read-only until it is fixed (or removed to re-initialise).","export_markdown_done":"Readable Markdown backup exported","muse_default_name":"Assistant","muse_status_on":"Active","muse_status_off":"Paused","muse_card_soul":"Principles & Style","muse_card_global":"Global Memory","muse_card_workspace":"Workspace Memory","muse_no_workspace":"No active workspace","muse_chars":"chars","muse_unsaved":"Unsaved","muse_saved":"Saved","muse_about_identity":"About this file: Records its name, how it calls you, role, and style. Read every turn; edited only by you or when you explicitly ask. This note is not part of the file.","muse_about_soul":"About this file: Defines core principles, boundaries, and communication style. Injected every turn; edited only by you or when you explicitly ask. This note is not part of the file.","muse_about_global_memory":"About this file: Cross-workspace long-term memory. Put personal preferences under '## 关于你' and cross-project decisions under '## 跨项目记忆'. Injected as background every turn. This note is not part of the file.","muse_about_ws_memory":"About this file: Memory scoped to this workspace, stored under ~/.dsh/mind/workspaces/ so it never pollutes your Git repo. Injected as background every turn. This note is not part of the file.","muse_guide_desc":"Inspect persona & memory files injected for this session and recent activity.","muse_tab_docs":"Documents","muse_tab_raws":"Quotes","muse_tab_settings":"Settings","muse_empty_activity":"Model memory writes, quote searches and secret blocks show up here.","mind_right_tab":"Memory","mind_about_lead":"About this file: ","mind_group_global":"Global documents","mind_group_workspaces":"Workspace memories","mind_ws_empty":"Open any project workspace to manage its MEMORY.md here.","mind_ws_current":"Active","mind_ws_uncreated":"Not created","mind_ws_delete":"Delete","mind_ws_delete_title":"Delete project memory","mind_ws_delete_confirm":"Delete the project memory file (MEMORY.md) for \"{0}\"? This cannot be undone.","mind_ws_deleted":"Project memory deleted","mind_budget_over":"Exceeds standing prompt budget; extra text will be clipped","mind_mode_read":"Read","mind_mode_edit":"Edit","mind_dblclick_edit":"Double-click to edit","mind_set_core_title":"Core & Guardrails","mind_set_enable_desc":"Inject persona and memory each turn and let the model update MEMORY.md.","mind_set_dir_title":"Local storage directory","mind_set_dir_desc":"All Markdown files and verbatim logs live locally and never pollute your Git repos.","mind_set_secret_title":"Secret guardrails","mind_set_secret_desc":"Automatically blocks API keys, tokens, and private keys before any write.","mind_set_always_on":"Always on","mind_set_raw_title":"Verbatim quote retention (for mind_memory_search)","raw_slim_label":"Slim quotes","raw_slim_desc":"Automatically skip filler acknowledgements and greetings on write.","raw_keep_label":"Quote retention","raw_keep_desc":"Expired uncited quotes automatically move to the recycle bin.","raw_keep_days_opt":"By days","raw_keep_none":"Clear now","trash_days_label":"Recycle bin retention (days)","trash_days_desc":"0 keeps forever; older entries are purged automatically.","purge_trash":"Empty bin","mind_set_export_title":"Export & Backup","export_md":"Export Markdown","mind_export_backup":"Backup database (mind.db)","mind_doc_identity_sub":"Identity & addressing","mind_scope_global_session":"Global session","mind_open_workbench":"Workbench","mind_insp_injected_title":"Injected documents","mind_insp_activity_title":"Recent activity","mind_edit_in_workbench":"Edit in workbench","mind_role_user":"You","mind_role_assistant":"Assistant","mind_raw_filter_user":"Mine","mind_raw_filter_all":"All","mind_raw_filter_trash":"Bin","mind_raw_search_clear":"Clear search","mind_raw_meta_time":"Recorded","mind_raw_meta_status":"Status","mind_raw_status_archived":"Archived (searchable via mind_memory_search)","mind_raw_status_deleted":"In recycle bin (restorable)","mind_raw_empty_pick":"Select a quote on the left to read it in full.","mind_raw_empty":"No verbatim quotes yet. Finished turns are archived here for mind_memory_search.","mind_set_page_desc":"Memory injection, quote retention, and local backups.","mind_export_md_desc":"Export all persona, memory documents, and topic shards into a single readable .md file.","mind_export_json_desc":"Export structured JSON data for scripting or migration.","mind_export_backup_desc":"Create a hot snapshot copy of your local SQLite database (mind.db) and save it wherever you choose.","mind_export_btn":"Export","mind_backup_btn":"Back up","mind_import_json":"Import from JSON","mind_import_json_desc":"Pick a previously exported .json file to overwrite IDENTITY.md, SOUL.md, global and project MEMORY.md files, and topic shards.","mind_import_btn":"Choose file","mind_import_title":"Import from JSON","mind_import_confirm":"Importing overwrites the matching Markdown documents (IDENTITY.md, SOUL.md, global and project MEMORY.md files, and topic shards). This cannot be undone. Continue?","mind_import_invalid":"That file is not a valid dsh-memora JSON export, so nothing was imported.","mind_import_done":"Imported {0} documents","err_settings_corrupt":"The settings file is corrupt; check panel-settings.json","mind_refresh":"Refresh","mind_fresh_badge":"Just updated","mind_act_reverted":"Reverted","mind_act_before":"Before","mind_act_after":"After","mind_act_section":"Target section","mind_act_appended":"Appended","mind_act_chars":"Length change","mind_act_truncated":"Over the standing injection budget; the tail is not injected.","mind_act_query":"Query","mind_act_days":"Range ({0})","mind_act_hits":"{0} hits","mind_act_guard_target":"Blocked target","mind_act_guard_rule":"Rule","mind_act_revert":"Revert","mind_act_reverting":"Reverting…","mind_quick_target_ws":"This project","mind_quick_target_global":"Global","mind_quick_placeholder":"Jot down a rule, or #topic note to file a shard…","mind_quick_send":"Save","mind_quick_sending":"Saving…","mind_md_empty":"Nothing here yet. Double-click or switch to Edit to start writing…","mind_fmt_bold":"Bold","mind_fmt_italic":"Italic","mind_fmt_h1":"Heading 1","mind_fmt_h2":"Heading 2","mind_fmt_h3":"Heading 3","mind_fmt_ul":"Bullet list","mind_fmt_code":"Inline code","mind_fmt_bold_sample":"bold text","mind_fmt_italic_sample":"italic text","mind_fmt_code_sample":"code","mind_mode_split":"Split","mind_discard_draft":"Discard","mind_doc_filter_placeholder":"Filter docs and topics…","mind_doc_filter_empty":"No matching documents or topics","mind_outline_label":"Outline","mind_back_to_parent":"Back to MEMORY.md","mind_pinned_hint":"Pinned: preserved first when trimming","mind_topics_label":"Topic shards","mind_topic_expand":"Expand topic shards","mind_topic_collapse":"Collapse topic shards","mind_topics_badge":"{0} topic shards","mind_topic_new":"New topic","mind_topic_new_title":"New topic shard","mind_topic_new_sub":"Stored separately under topics/ so it never crowds standing MEMORY.md.","mind_topic_scope_label":"Scope","mind_topic_scope_global":"Global topic","mind_topic_scope_ws":"Project topic: {0}","mind_topic_name_label":"Topic name","mind_topic_name_placeholder":"e.g. deployment, database, style-guide","mind_topic_path_preview":"File path: topics/{0}.md","mind_topic_create_btn":"Create and edit","mind_topic_created":"Created topic {0}.md","mind_topic_delete":"Delete topic","mind_topic_delete_title":"Delete topic shard","mind_topic_delete_confirm":"Delete topic shard \"{0}.md\"? This cannot be undone.","mind_topic_deleted":"Topic shard deleted","mind_about_topic":"About this file: An L1 topic shard under topics/*.md. It does not consume standing prompt budget every turn and is retrieved on demand. This note is not part of the file.","err_invalid_topic":"Invalid topic name. Enter letters, numbers, or words.","mind_consolidate_btn":"Consolidate","mind_consolidate_slim_btn":"Slim & tidy","mind_consolidate_title":"Memory consolidation preview","mind_consolidate_sub":"100% local deterministic cleanup using zero model tokens. Retired bullets are archived in the bi-temporal fact ledger.","mind_consolidate_scope_current":"Current scope","mind_consolidate_scope_all":"All workspaces","mind_consolidate_stat_chars":"Projected chars","mind_consolidate_stat_dedup":"Deduplicated","mind_consolidate_stat_shards":"Sharded topics","mind_consolidate_stat_facts":"Facts synced","mind_consolidate_retired_title":"Duplicate lines to retire","mind_consolidate_shards_title":"Oversized sections to shard","mind_consolidate_clean":"Memory files are already clean with no duplicates or oversized sections. You can still run fact sync and local index optimization.","mind_consolidate_confirm":"Apply consolidation","mind_consolidate_running":"Consolidating…","mind_consolidate_done":"Consolidated: {0} deduplicated, {1} sharded, {2} facts synced","mind_consolidate_noop":"Index optimization and fact check complete; documents unchanged","mind_consolidate_old":"Retired","mind_consolidate_kept":"Kept","muse_tab_timeline":"Timeline","mind_tl_search_placeholder":"Search subject, attribute, or decision…","mind_tl_filter_active":"Active","mind_tl_filter_superseded":"History","mind_tl_filter_all":"All","mind_tl_scope_all":"All scopes","mind_tl_scope_global":"Global","mind_tl_scope_ws":"This project","mind_tl_new_btn":"Add fact","mind_tl_new_title":"Record bi-temporal fact","mind_tl_new_sub":"If an active value already exists for the same subject and attribute, it is automatically timestamped and preserved in history.","mind_tl_field_subject":"Subject","mind_tl_field_subject_ph":"e.g. Storage, Style Guide, Preferences","mind_tl_field_predicate":"Attribute","mind_tl_field_predicate_ph":"e.g. Database, Test command, Tone","mind_tl_field_object":"Decision","mind_tl_field_object_ph":"e.g. Use SQLite WAL mode","mind_tl_field_pinned":"Pin this fact (prioritized during retrieval)","mind_tl_save_btn":"Save fact","mind_tl_saved":"Fact saved","mind_tl_updated":"Decision updated; previous version archived on timeline","mind_tl_revise_btn":"Update","mind_tl_revise_placeholder":"Enter updated decision to create a new version…","mind_tl_pin_btn":"Pin","mind_tl_unpin_btn":"Unpin","mind_tl_pinned_tag":"Pinned","mind_tl_versions":"{0} versions","mind_tl_status_active":"Active","mind_tl_status_superseded":"Superseded","mind_tl_valid_from":"Valid since {0}","mind_tl_valid_range":"{0} to {1}","mind_tl_rail_title":"Bi-temporal evolution","mind_tl_graph_title":"Entity graph links","mind_tl_graph_neighbors":"Connected neighbors","mind_tl_sources_title":"Source verbatim quotes","mind_tl_jump_raw":"Open in Quotes","mind_tl_empty":"No structured facts yet. Run Memory Consolidation or click Add fact to start tracking evolution.","mind_tl_empty_pick":"Select a fact on the left to inspect its timeline and graph links.","mind_raw_filter_digests":"Digests","mind_raw_days_all":"Any time","mind_raw_days_7":"Last 7d","mind_raw_days_30":"Last 30d","mind_raw_meta_match":"Matched by","mind_raw_match_keyword":"Segmented keyword","mind_raw_match_semantic":"Local semantic vector","mind_raw_match_graph":"Entity graph link","mind_raw_match_hybrid":"Keyword + semantic hybrid","mind_digest_empty":"No engineering digests yet. File edits, commands, and error fixes are archived here automatically.","mind_digest_empty_pick":"Select an engineering digest on the left to view touched files and entities.","mind_digest_entities":"Linked files & entities","mind_digest_search_entity":"Search entity","mind_cmdk_trigger":"Jump","mind_cmdk_placeholder":"Jump to docs, topics, consolidation, or tabs…","mind_cmdk_empty":"No matching documents or actions","mind_cmdk_group_actions":"Quick actions","mind_cmdk_group_docs":"Documents & topics","mind_cmdk_group_nav":"Navigation","mind_set_proactive_label":"Proactive historical recall","mind_set_proactive_desc":"Automatically surface high-confidence quotes, topics, and facts when a turn references past context.","mind_set_maint_title":"Consolidation & Index Health","mind_set_consolidate_label":"Memory consolidation","mind_set_consolidate_desc":"Zero-LLM local deduplication, automatic section sharding into topics/*.md, and SQLite/graph maintenance.","mind_set_consolidate_btn":"Preview & run","mind_set_engine_label":"Local index overview","mind_set_engine_summary":"Quotes {0} · Chunks {1} · Topics {2} · Active facts {3} · Graph {4}/{5}","mind_set_tools_label":"Memory tools","mind_set_tools_ok":"Memory tools registered for the model ({0}/{1})","mind_set_tools_off":"Memory tools not fully registered ({0}/{1}); the model cannot write memory","mind_set_tools_unknown":"Memory tool status unavailable","mind_insp_topics_title":"Active topic shards","mind_insp_tidy_btn":"Tidy","mind_insp_view_timeline":"View in Timeline","mind_act_cons_summary":"Consolidation summary","mind_act_cons_shards":"Sharded topics","mind_act_fact_value":"Fact decision","mind_act_import_summary":"Import summary","mind_act_delete_target":"Deleted target"}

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
    function focusFirstIn(container, preferredSelector) {
      if (!container) return null
      var preferred = preferredSelector && typeof container.querySelector === 'function' ? container.querySelector(preferredSelector) : null
      var first = preferred || focusableIn(container)[0] || container
      if (first && typeof first.focus === 'function') first.focus()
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
      element.focus()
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
        out.push({ path: item.path, name: typeof item.name === 'string' ? item.name : '' })
      })
      return out
    }

    function firstPathOf(items) {
      var first = (items || []).find(function (item) { return item && typeof item.path === 'string' && item.path !== '' })
      return first ? first.path : undefined
    }

    function workspaceOf(props) {
      var sessions = typeof props.useSessions === 'function' ? props.useSessions(function (state) { return state }) : undefined
      var rows = sessions && sessions.byId ? Object.keys(sessions.byId).map(function (id) { return sessions.byId[id] }) : []
      var shown = rows.find(function (row) {
        return row && (row.retainedBy && row.retainedBy.mainView > 0) && typeof row.cwd === 'string' && row.cwd !== ''
      })
      if (shown) return shown.cwd
      return firstPathOf(hostWorkspacesOf(props))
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

    function SoulIcon() {
      return h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M12 4.5a7.5 7.5 0 100 15 7.5 7.5 0 000-15z' }),
        h('path', { d: 'M12 12h.01' }))
    }

    function svg(paths, opts) {
      var o = opts || {}
      return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: o.sw || 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', width: o.w || 16, height: o.h || 16 },
        paths.map(function (d, i) { return h('path', { key: 'p' + i, d: d }) }))
    }
    function iconSearch() { return svg(['M11 4a7 7 0 100 14 7 7 0 000-14z', 'M20 20l-3.5-3.5']) }
    function iconClose() { return svg(['M6 6l12 12', 'M18 6L6 18']) }
    function iconTrash() { return svg(['M4 7h16', 'M9 7V4h6v3', 'M7 7l1 13h8l1-13']) }
    function iconPlus() { return svg(['M12 5v14', 'M5 12h14'], { w: 13, h: 13, sw: 2 }) }
    function iconCaret() { return svg(['M9 6l6 6-6 6'], { w: 12, h: 12, sw: 1.9 }) }
    function iconSpark() { return svg(['M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z'], { w: 13, h: 13, sw: 1.8 }) }
    function iconPin() { return svg(['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1h.5V3h-9v2H8a1 1 0 0 1 1 1z'], { w: 12, h: 12, sw: 1.7 }) }

    /** Zero-dependency windowed virtual list (DSH UI Spec Ch. 12). */
    var VirtualList = memo(function VirtualList(p) {
      var items = Array.isArray(p.items) ? p.items : []
      var rowHeight = Number(p.rowHeight) > 0 ? Number(p.rowHeight) : 76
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
        start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan)
        end = Math.min(items.length, Math.ceil((scrollTop + viewportH) / rowHeight) + overscan)
        padTop = start * rowHeight
        padBottom = Math.max(0, (items.length - end) * rowHeight)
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

    var ConfirmModalView = memo(function ConfirmModalView(p) {
      var m = p.confirmState
      if (m === null) return null
      return h('div', { className: 'soul-modal-root', onClick: function (e) { if (e.target === e.currentTarget) p.onClose(true) } },
        h('section', {
          className: 'soul-modal',
          role: 'alertdialog',
          'aria-modal': 'true',
          tabIndex: -1,
          ref: function (el) { p.confirmDialogRef.current = el },
          onKeyDown: function (e) {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); p.onClose(true); return }
            trapDialogFocus(p.confirmDialogRef.current, e)
          },
        },
          h('div', { className: 'soul-modal-head' },
            h('div', null,
              h('h2', { className: 'soul-modal-title' }, m.title),
              h('div', { className: 'soul-modal-sub' }, p.t('confirm_please'))),
            h('button', { className: 'soul-modal-close', type: 'button', 'aria-label': p.t('close'), onClick: function () { p.onClose(true) } }, iconClose())),
          h('div', { className: 'soul-modal-body' },
            h('div', { className: 'soul-confirm-text' }, m.text),
            m.list && m.list.length ? h('div', { className: 'soul-confirm-list' }, m.list.map(function (x, i) { return h('div', { key: 'l' + i }, x) })) : null),
          h('div', { className: 'soul-modal-actions' },
            h('button', { className: 'soul-btn', type: 'button', onClick: function () { p.onClose(true) } }, p.t('cancel')),
            h('button', { className: 'soul-btn right ' + (m.danger ? 'danger' : 'primary'), type: 'button', onClick: function () { var fn = m.onConfirm; p.onClose(true); if (fn) void fn() } }, m.label || p.t('confirm')))))
    })

    /** Dry-Run Consolidation Preview -> Confirm Modal (Spec 5.7). */
    var ConsolidateModalView = memo(function ConsolidateModalView(p) {
      var st = p.state
      if (!st || !st.open) return null
      var t = p.t
      var r = st.report
      var charsBefore = 0
      var charsAfter = 0
      if (r) {
        charsBefore += Number(r.global && r.global.charsBefore) || 0
        charsAfter += Number(r.global && r.global.charsAfter) || 0
        var wsRep = Array.isArray(r.workspaces) ? r.workspaces : []
        for (var wi = 0; wi < wsRep.length; wi += 1) {
          charsBefore += Number(wsRep[wi].charsBefore) || 0
          charsAfter += Number(wsRep[wi].charsAfter) || 0
        }
      }
      var retired = r && Array.isArray(r.retiredPreview) ? r.retiredPreview : []
      var shards = r && Array.isArray(r.shardPreviews) ? r.shardPreviews : []
      var hasChanges = r && (Number(r.deduplicated) > 0 || shards.length > 0)

      return h('div', { className: 'soul-modal-root', onClick: function (e) { if (e.target === e.currentTarget && !st.applying) p.onClose() } },
        h('section', {
          className: 'soul-modal wide',
          role: 'dialog',
          'aria-modal': 'true',
          tabIndex: -1,
          ref: function (el) { p.dialogRef.current = el },
          onKeyDown: function (e) {
            if (e.key === 'Escape' && !st.applying) { e.preventDefault(); e.stopPropagation(); p.onClose(); return }
            trapDialogFocus(p.dialogRef.current, e)
          },
        },
          h('div', { className: 'soul-modal-head' },
            h('div', null,
              h('h2', { className: 'soul-modal-title' }, t('mind_consolidate_title')),
              h('div', { className: 'soul-modal-sub' }, t('mind_consolidate_sub'))),
            h('button', { className: 'soul-modal-close', type: 'button', disabled: st.applying, 'aria-label': t('close'), onClick: p.onClose }, iconClose())),
          h('div', { className: 'soul-modal-body' },
            h('div', { className: 'soul-cons-bar' },
              h(SegmentedControl, {
                compact: true,
                value: st.allWorkspaces ? 'all' : 'current',
                disabled: st.loading || st.applying,
                items: [
                  { value: 'current', label: t('mind_consolidate_scope_current') },
                  { value: 'all', label: t('mind_consolidate_scope_all') },
                ],
                onChange: function (val) { p.onScopeChange(val === 'all') },
              })),
            st.error ? h('div', { className: 'soul-errbox', role: 'alert' }, st.error) : null,
            st.loading
              ? h(SkeletonLines, { widths: ['60%', '95%', '88%', '72%'], label: t('loading') })
              : r
                ? [
                    h('div', { key: 'metrics', className: 'soul-cons-metrics' },
                      h('div', { className: 'soul-cons-metric' },
                        h('span', { className: 'soul-cons-metric-lbl' }, t('mind_consolidate_stat_chars')),
                        h('span', { className: 'soul-cons-metric-val' }, charsBefore + ' → ' + charsAfter)),
                      h('div', { className: 'soul-cons-metric' },
                        h('span', { className: 'soul-cons-metric-lbl' }, t('mind_consolidate_stat_dedup')),
                        h('span', { className: 'soul-cons-metric-val' }, String(r.deduplicated || 0))),
                      h('div', { className: 'soul-cons-metric' },
                        h('span', { className: 'soul-cons-metric-lbl' }, t('mind_consolidate_stat_shards')),
                        h('span', { className: 'soul-cons-metric-val' }, String(shards.length))),
                      h('div', { className: 'soul-cons-metric' },
                        h('span', { className: 'soul-cons-metric-lbl' }, t('mind_consolidate_stat_facts')),
                        h('span', { className: 'soul-cons-metric-val' }, String(r.factsSynced || 0)))),
                    !hasChanges
                      ? h('div', { key: 'clean', className: 'soul-cons-clean' }, t('mind_consolidate_clean'))
                      : null,
                    retired.length > 0
                      ? h('div', { key: 'ret', className: 'soul-cons-sec' },
                          h('div', { className: 'soul-cons-sec-title' }, t('mind_consolidate_retired_title')),
                          retired.map(function (item, idx) {
                            return h('div', { key: 'r-' + idx, className: 'soul-cons-diff' },
                              h('div', { className: 'soul-cons-diff-meta' }, (item.label || 'MEMORY.md') + (item.section ? ' · ' + item.section : '')),
                              h('div', { className: 'soul-cons-old' }, t('mind_consolidate_old') + ': ' + item.oldLine),
                              h('div', { className: 'soul-cons-kept' }, t('mind_consolidate_kept') + ': ' + item.keptLine))
                          }))
                      : null,
                    shards.length > 0
                      ? h('div', { key: 'sh', className: 'soul-cons-sec' },
                          h('div', { className: 'soul-cons-sec-title' }, t('mind_consolidate_shards_title')),
                          shards.map(function (item, idx) {
                            return h('div', { key: 's-' + idx, className: 'soul-cons-shard-row' },
                              h('span', null, (item.workspaceName ? item.workspaceName + ' / ' : '') + item.heading),
                              h('code', { className: 'soul-wb-path' }, 'topics/' + item.slug + '.md (' + item.chars + ')'))
                          }))
                      : null,
                  ]
                : null),
          h('div', { className: 'soul-modal-actions' },
            h('button', { className: 'soul-btn', type: 'button', disabled: st.applying, onClick: p.onClose }, t('cancel')),
            h('button', {
              className: 'soul-btn primary',
              type: 'button',
              disabled: st.loading || st.applying || !r,
              onClick: p.onConfirm,
            }, st.applying ? t('mind_consolidate_running') : t('mind_consolidate_confirm')))))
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

      return h('div', { className: 'soul-modal-root', onClick: function (e) { if (e.target === e.currentTarget && !st.busy) p.onClose() } },
        h('section', {
          className: 'soul-modal',
          role: 'dialog',
          'aria-modal': 'true',
          tabIndex: -1,
          ref: function (el) { p.dialogRef.current = el },
          onKeyDown: function (e) {
            if (e.key === 'Escape' && !st.busy) { e.preventDefault(); e.stopPropagation(); p.onClose(); return }
            trapDialogFocus(p.dialogRef.current, e)
          },
        },
          h('div', { className: 'soul-modal-head' },
            h('div', null,
              h('h2', { className: 'soul-modal-title' }, t('mind_topic_new_title')),
              h('div', { className: 'soul-modal-sub' }, t('mind_topic_new_sub'))),
            h('button', { className: 'soul-modal-close', type: 'button', disabled: st.busy, 'aria-label': t('close'), onClick: p.onClose }, iconClose())),
          h('div', { className: 'soul-modal-body' },
            st.error ? h('div', { className: 'soul-errbox', role: 'alert' }, st.error) : null,
            h('div', { className: 'soul-form-field' },
              h('span', { className: 'soul-form-label' }, t('mind_topic_scope_label')),
              h('div', { className: 'soul-confirm-text' }, scopeLabel)),
            h('div', { className: 'soul-form-field' },
              h('label', { className: 'soul-form-label', htmlFor: 'soul-new-topic-name' }, t('mind_topic_name_label')),
              h('input', {
                id: 'soul-new-topic-name',
                type: 'text',
                className: 'soul-form-input',
                value: st.name,
                placeholder: t('mind_topic_name_placeholder'),
                disabled: st.busy,
                onChange: function (e) { p.onChange({ name: e.target.value, error: '' }) },
                onKeyDown: function (e) {
                  if (e.key === 'Enter' && slug && !st.busy) { e.preventDefault(); p.onSubmit() }
                },
              }),
              slug ? h('span', { className: 'soul-form-hint' }, t('mind_topic_path_preview', { 0: slug })) : null),
            h('div', { className: 'soul-form-field' },
              h('label', { className: 'soul-form-label', htmlFor: 'soul-new-topic-body' }, t('mind_mode_edit')),
              h('textarea', {
                id: 'soul-new-topic-body',
                className: 'soul-form-textarea',
                value: st.content,
                disabled: st.busy,
                placeholder: '# ' + (slug || 'Topic') + '\n\n- ...',
                onChange: function (e) { p.onChange({ content: e.target.value, error: '' }) },
              }))),
          h('div', { className: 'soul-modal-actions' },
            h('button', { className: 'soul-btn', type: 'button', disabled: st.busy, onClick: p.onClose }, t('cancel')),
            h('button', { className: 'soul-btn primary', type: 'button', disabled: st.busy || !slug, onClick: p.onSubmit }, st.busy ? t('saving') : t('mind_topic_create_btn')))))
    })

    /** Record New Bi-Temporal Fact Modal (Spec 5.7). */
    var NewFactModalView = memo(function NewFactModalView(p) {
      var st = p.state
      if (!st || !st.open) return null
      var t = p.t
      var valid = st.subject.trim() !== '' && st.predicate.trim() !== '' && st.object.trim() !== ''
      return h('div', { className: 'soul-modal-root', onClick: function (e) { if (e.target === e.currentTarget && !st.busy) p.onClose() } },
        h('section', {
          className: 'soul-modal',
          role: 'dialog',
          'aria-modal': 'true',
          tabIndex: -1,
          ref: function (el) { p.dialogRef.current = el },
          onKeyDown: function (e) {
            if (e.key === 'Escape' && !st.busy) { e.preventDefault(); e.stopPropagation(); p.onClose(); return }
            trapDialogFocus(p.dialogRef.current, e)
          },
        },
          h('div', { className: 'soul-modal-head' },
            h('div', null,
              h('h2', { className: 'soul-modal-title' }, t('mind_tl_new_title')),
              h('div', { className: 'soul-modal-sub' }, t('mind_tl_new_sub'))),
            h('button', { className: 'soul-modal-close', type: 'button', disabled: st.busy, 'aria-label': t('close'), onClick: p.onClose }, iconClose())),
          h('div', { className: 'soul-modal-body' },
            st.error ? h('div', { className: 'soul-errbox', role: 'alert' }, st.error) : null,
            h('div', { className: 'soul-form-field' },
              h('span', { className: 'soul-form-label' }, t('mind_topic_scope_label')),
              h(SegmentedControl, {
                compact: true,
                value: st.scopeKind,
                disabled: st.busy,
                items: [
                  { value: 'person', label: t('mind_tl_scope_global') },
                  { value: 'project', label: t('mind_tl_scope_ws'), disabled: !p.hasActiveWorkspace },
                ],
                onChange: function (val) { p.onChange({ scopeKind: val, error: '' }) },
              })),
            h('div', { className: 'soul-form-field' },
              h('label', { className: 'soul-form-label', htmlFor: 'soul-fact-subject' }, t('mind_tl_field_subject')),
              h('input', {
                id: 'soul-fact-subject',
                type: 'text',
                className: 'soul-form-input',
                value: st.subject,
                placeholder: t('mind_tl_field_subject_ph'),
                disabled: st.busy,
                onChange: function (e) { p.onChange({ subject: e.target.value, error: '' }) },
              })),
            h('div', { className: 'soul-form-field' },
              h('label', { className: 'soul-form-label', htmlFor: 'soul-fact-predicate' }, t('mind_tl_field_predicate')),
              h('input', {
                id: 'soul-fact-predicate',
                type: 'text',
                className: 'soul-form-input',
                value: st.predicate,
                placeholder: t('mind_tl_field_predicate_ph'),
                disabled: st.busy,
                onChange: function (e) { p.onChange({ predicate: e.target.value, error: '' }) },
              })),
            h('div', { className: 'soul-form-field' },
              h('label', { className: 'soul-form-label', htmlFor: 'soul-fact-object' }, t('mind_tl_field_object')),
              h('input', {
                id: 'soul-fact-object',
                type: 'text',
                className: 'soul-form-input',
                value: st.object,
                placeholder: t('mind_tl_field_object_ph'),
                disabled: st.busy,
                onChange: function (e) { p.onChange({ object: e.target.value, error: '' }) },
                onKeyDown: function (e) {
                  if (e.key === 'Enter' && valid && !st.busy) { e.preventDefault(); p.onSubmit() }
                },
              })),
            h('label', { className: 'soul-check-row' },
              h('input', {
                type: 'checkbox',
                checked: st.pinned === true,
                disabled: st.busy,
                onChange: function (e) { p.onChange({ pinned: Boolean(e.target.checked) }) },
              }),
              h('span', null, t('mind_tl_field_pinned')))),
          h('div', { className: 'soul-modal-actions' },
            h('button', { className: 'soul-btn', type: 'button', disabled: st.busy, onClick: p.onClose }, t('cancel')),
            h('button', { className: 'soul-btn primary', type: 'button', disabled: st.busy || !valid, onClick: p.onSubmit }, st.busy ? t('saving') : t('mind_tl_save_btn')))))
    })

    /** Global Ctrl+K Command Palette (DSH Spec 5.5 glass menu + keyboard nav). */
    var CommandPaletteModal = memo(function CommandPaletteModal(p) {
      if (!p.open) return null
      var t = p.t
      var [term, setTerm] = useState('')
      var [idx, setIdx] = useState(0)
      var q = term.trim().toLowerCase()

      var items = useMemo(function () {
        var out = []
        var all = p.items || []
        for (var i = 0; i < all.length; i += 1) {
          var it = all[i]
          if (!q || it.label.toLowerCase().indexOf(q) >= 0 || (it.sub && it.sub.toLowerCase().indexOf(q) >= 0) || (it.keywords && it.keywords.toLowerCase().indexOf(q) >= 0)) {
            out.push(it)
          }
        }
        return out
      }, [p.items, q])

      var activeIdx = items.length > 0 ? Math.min(idx, items.length - 1) : 0

      function runItem(item) {
        if (!item) return
        p.onClose()
        if (typeof item.run === 'function') item.run()
      }

      var groups = []
      var seenGroup = {}
      items.forEach(function (item, itemIndex) {
        if (!seenGroup[item.group]) {
          seenGroup[item.group] = true
          groups.push({ type: 'group', key: 'g-' + item.group, label: item.group })
        }
        groups.push({ type: 'item', key: item.id, item: item, idx: itemIndex })
      })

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
            if (e.key === 'ArrowDown' && items.length > 0) { e.preventDefault(); setIdx((activeIdx + 1) % items.length); return }
            if (e.key === 'ArrowUp' && items.length > 0) { e.preventDefault(); setIdx((activeIdx - 1 + items.length) % items.length); return }
            if (e.key === 'Enter' && items.length > 0) { e.preventDefault(); runItem(items[activeIdx]); return }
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
              onChange: function (e) { setTerm(e.target.value); setIdx(0) },
            }),
            h('span', { className: 'soul-kbd', 'aria-hidden': 'true' }, 'Esc')),
          h('div', { className: 'soul-cmdk-list', role: 'listbox' },
            items.length === 0
              ? h('div', { className: 'soul-cmdk-empty' }, t('mind_cmdk_empty'))
              : groups.map(function (entry) {
                  if (entry.type === 'group') return h('div', { key: entry.key, className: 'soul-cmdk-group' }, entry.label)
                  var active = entry.idx === activeIdx
                  return h('button', {
                    key: entry.key,
                    type: 'button',
                    role: 'option',
                    'aria-selected': active ? 'true' : 'false',
                    className: 'soul-cmdk-item' + (active ? ' active' : ''),
                    onMouseEnter: function () { setIdx(entry.idx) },
                    onClick: function () { runItem(entry.item) },
                  },
                    h('span', null, entry.item.label),
                    entry.item.sub ? h('span', { className: 'soul-cmdk-item-sub' }, entry.item.sub) : null)
                }))))
    })

    /** Bi-Temporal Fact Timeline & Entity Graph Workspace. */
    var TimelineWorkspace = memo(function TimelineWorkspace(p) {
      var t = p.t
      var tl = p.timeline
      var rows = Array.isArray(tl.rows) ? tl.rows : []
      var counts = tl.counts || { active: 0, superseded: 0, all: 0 }
      var sel = p.selectedRow
      var detail = p.detail
      var [revising, setRevising] = useState(false)
      var [reviseVal, setReviseVal] = useState('')

      useEffect(function () { setRevising(false); setReviseVal('') }, [sel && sel.id])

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

      var leftPane = h('aside', { className: 'soul-tl-pane', 'aria-label': t('muse_tab_timeline') },
        h('div', { className: 'soul-tl-head' },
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
            }, '×') : null),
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
          h('div', { className: 'soul-tl-scope-row' },
            h('div', { className: 'soul-raws-days', role: 'group' },
              [
                { value: 'all', label: t('mind_tl_scope_all') },
                { value: 'global', label: t('mind_tl_scope_global') },
                { value: 'workspace', label: t('mind_tl_scope_ws') },
              ].map(function (sc) {
                var active = p.scopeFilter === sc.value
                return h('button', {
                  key: sc.value,
                  type: 'button',
                  'aria-pressed': active ? 'true' : 'false',
                  className: 'soul-raws-day-btn' + (active ? ' active' : ''),
                  disabled: sc.value === 'workspace' && !p.hasActiveWorkspace,
                  onClick: function () { p.onScopeChange(sc.value) },
                }, sc.label)
              })),
            h('button', { type: 'button', className: 'soul-btn small', onClick: p.onOpenNewFact }, iconPlus(), t('mind_tl_new_btn')))),
        h(VirtualList, {
          items: rows,
          rowHeight: 78,
          className: 'soul-raws-scroll',
          loading: tl.loading,
          loadingLabel: t('loading'),
          onKeyDown: onListKeyDown,
          empty: h('div', { className: 'soul-raws-empty' }, p.query ? t('no_match') : t('mind_tl_empty')),
          renderItem: function (row) {
            var active = sel !== null && sel.id === row.id
            return h('button', {
              key: row.id,
              type: 'button',
              className: 'soul-tl-item' + (active ? ' active' : '') + (!row.active ? ' superseded' : ''),
              'aria-current': active ? 'true' : undefined,
              onClick: function () { p.onSelect(row) },
            },
              h('div', { className: 'soul-tl-item-top' },
                h('span', { className: 'soul-tl-subj' }, row.subject + ' · ' + row.predicate),
                h('span', { className: 'soul-tl-meta' },
                  row.pinned ? h('span', { className: 'soul-tl-pin-ico', title: t('mind_tl_pinned_tag') }, iconPin()) : null,
                  row.versionCount > 1 ? h('span', null, t('mind_tl_versions', { 0: row.versionCount })) : null,
                  h('span', null, formatDate(row.validFrom)))),
              h('div', { className: 'soul-tl-obj' }, highlightText(row.object, p.query)))
          },
          footer: rows.length < tl.total
            ? h('button', { type: 'button', className: 'soul-raws-more', onClick: p.onLoadMore }, t('raw_load_more', { 0: tl.total - rows.length }))
            : null,
        }))

      var rightPane = null
      if (!sel) {
        rightPane = h('div', { className: 'soul-raws-empty-reader' }, t('mind_tl_empty_pick'))
      } else {
        var history = detail && Array.isArray(detail.history) ? detail.history.slice().reverse() : [sel]
        var entities = detail && Array.isArray(detail.entities) ? detail.entities : []
        var neighbors = detail && Array.isArray(detail.neighbors) ? detail.neighbors : []
        var sourceRaws = detail && Array.isArray(detail.sourceRaws) ? detail.sourceRaws : []
        var activeVer = history.find(function (v) { return v && v.active }) || sel

        rightPane = [
          h('div', { key: 'head', className: 'soul-tl-detail-head' },
            h('div', null,
              h('h2', { className: 'soul-tl-detail-title' }, sel.subject + ' · ' + sel.predicate),
              h('div', { className: 'soul-tl-detail-sub' },
                (sel.scopeKind === 'project' ? t('mind_tl_scope_ws') : t('mind_tl_scope_global')) +
                ' · ' +
                (activeVer.active ? t('mind_tl_status_active') : t('mind_tl_status_superseded')))),
            h('div', { className: 'soul-tl-detail-acts' },
              h('button', {
                type: 'button',
                className: 'soul-btn small' + (activeVer.pinned ? ' accent-quiet' : ''),
                disabled: p.busy,
                onClick: function () { p.onTogglePin(activeVer) },
              }, iconPin(), activeVer.pinned ? t('mind_tl_unpin_btn') : t('mind_tl_pin_btn')),
              h('button', {
                type: 'button',
                className: 'soul-btn small primary',
                disabled: p.busy,
                onClick: function () { setRevising(!revising); setReviseVal(activeVer.object || '') },
              }, t('mind_tl_revise_btn')))),
          revising
            ? h('div', { key: 'rev', className: 'soul-tl-revise' },
                h('input', {
                  type: 'text',
                  value: reviseVal,
                  placeholder: t('mind_tl_revise_placeholder'),
                  disabled: p.busy,
                  onChange: function (e) { setReviseVal(e.target.value) },
                  onKeyDown: function (e) {
                    if (e.key === 'Enter' && reviseVal.trim() !== '' && !p.busy) {
                      e.preventDefault()
                      p.onRevise(sel, reviseVal.trim())
                      setRevising(false)
                    } else if (e.key === 'Escape') {
                      setRevising(false)
                    }
                  },
                }),
                h('button', { type: 'button', className: 'soul-btn small', onClick: function () { setRevising(false) } }, t('cancel')),
                h('button', {
                  type: 'button',
                  className: 'soul-btn small primary',
                  disabled: p.busy || reviseVal.trim() === '' || reviseVal.trim() === activeVer.object,
                  onClick: function () { p.onRevise(sel, reviseVal.trim()); setRevising(false) },
                }, t('save')))
            : null,
          h('div', { key: 'body', className: 'soul-tl-body' },
            h('div', { className: 'soul-tl-sheet' },
              detail && detail.loading
                ? h(SkeletonLines, { widths: ['35%', '90%', '72%', '84%'], label: t('loading') })
                : [
                    h('section', { key: 'rail', className: 'soul-tl-sec' },
                      h('h3', { className: 'soul-tl-sec-title' }, t('mind_tl_rail_title') + ' (' + history.length + ')'),
                      h('div', { className: 'soul-tl-rail' },
                        history.map(function (ver, vi) {
                          var verNum = history.length - vi
                          var timeLabel = ver.active
                            ? t('mind_tl_valid_from', { 0: formatFullDate(ver.validFrom) })
                            : t('mind_tl_valid_range', { 0: formatFullDate(ver.validFrom), 1: formatFullDate(ver.validTo) })
                          return h('div', { key: ver.id, className: 'soul-tl-node' + (ver.active ? ' active' : '') },
                            h('span', { className: 'soul-tl-dot', 'aria-hidden': 'true' }),
                            h('div', { className: 'soul-tl-node-main' },
                              h('div', { className: 'soul-tl-node-head' },
                                h('span', { className: 'soul-tl-node-state' }, 'v' + verNum + ' · ' + (ver.active ? t('mind_tl_status_active') : t('mind_tl_status_superseded'))),
                                h('span', { className: 'soul-tl-node-time' }, timeLabel)),
                              h('div', { className: 'soul-tl-node-val' }, ver.object)))
                        }))),
                    entities.length > 0 || neighbors.length > 0
                      ? h('section', { key: 'graph', className: 'soul-tl-sec' },
                          h('h3', { className: 'soul-tl-sec-title' }, t('mind_tl_graph_title')),
                          h('div', { className: 'soul-digest-ents' },
                            entities.map(function (ent) {
                              return h('button', {
                                key: 'e-' + ent.normName,
                                type: 'button',
                                className: 'soul-ent-btn',
                                title: t('mind_digest_search_entity'),
                                onClick: function () { p.onSearchEntity(ent.name) },
                              }, ent.name)
                            }),
                            neighbors.map(function (nb) {
                              return h('button', {
                                key: 'n-' + nb.normName,
                                type: 'button',
                                className: 'soul-ent-btn',
                                title: t('mind_tl_graph_neighbors'),
                                onClick: function () { p.onSearchEntity(nb.name) },
                              }, nb.name, h('span', { className: 'soul-ent-rel' }, nb.relation))
                            })))
                      : null,
                    sourceRaws.length > 0
                      ? h('section', { key: 'src', className: 'soul-tl-sec' },
                          h('h3', { className: 'soul-tl-sec-title' }, t('mind_tl_sources_title')),
                          sourceRaws.map(function (raw) {
                            return h('div', { key: raw.id, className: 'soul-tl-src-row' },
                              h('div', { className: 'soul-tl-src-meta' },
                                h('span', null, (raw.role === 'assistant' ? t('mind_role_assistant') : t('mind_role_user')) + ' · ' + formatFullDate(raw.ts)),
                                h('button', { type: 'button', className: 'soul-insp-link', onClick: function () { p.onJumpRaw(raw) } }, t('mind_tl_jump_raw') + ' →')),
                              h('div', { className: 'soul-tl-src-text' }, raw.text))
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
        var next = Object.assign({}, openMap)
        next[w.scopeKey] = !open
        setOpenMap(next)
        if (open && hasActiveTopic(w)) p.onSelect('ws:' + w.scopeKey)
      }

      var globalDocs = p.globalDocs || []
      var globalTopics = p.globalTopics || []
      var wsList = p.wsList || []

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
                  return h('button', {
                    key: item.key,
                    type: 'button',
                    className: 'soul-wb-nav-item' + (active ? ' active' : ''),
                    'aria-current': active ? 'page' : undefined,
                    onClick: function () { p.onSelect(item.key) },
                  },
                    h('div', { className: 'soul-wb-nav-row' },
                      h('span', { className: 'soul-wb-nav-name' }, item.name),
                      nearOrOver ? h('span', { className: 'soul-wb-nav-warn' }, Math.round((item.chars / item.budget) * 100) + '%') : null,
                      dirty ? h('span', { className: 'soul-wb-dot-dirty', title: t('muse_unsaved') }) : null),
                    h('div', { className: 'soul-wb-nav-meta' },
                      h('span', null, item.sub),
                      h('span', null, shortMonthDay(item.updatedAt))))
                }),
                shownGlobalTopics.map(function (tp) {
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
                      dirty ? h('span', { className: 'soul-wb-dot-dirty', title: t('muse_unsaved') }) : null),
                    h('div', { className: 'soul-wb-nav-meta' },
                      h('span', null, t('mind_topics_label')),
                      h('span', null, shortMonthDay(tp.updatedAt))))
                }))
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
                    groupOpen ? shownWsTopics.map(function (tp) {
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
                          tDirty ? h('span', { className: 'soul-wb-dot-dirty', title: t('muse_unsaved') }) : null),
                        h('div', { className: 'soul-wb-nav-meta' },
                          h('span', null, t('mind_topics_label')),
                          h('span', null, shortMonthDay(tp.updatedAt))))
                    }) : null)
                }))))
    })

    /** Isolated Document Editor + Preview + Split + TOC + Consolidate trigger. */
    var DocEditorPane = memo(function DocEditorPane(p) {
      var t = p.t
      var meta = p.meta
      var draft = p.draft
      var isDirty = p.isDirty
      var editorRef = useRef(null)

      var charCount = useMemo(function () { return Array.from(String(draft || '')).length }, [draft])
      var headings = useMemo(function () { return extractHeadings(draft) }, [draft])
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
              ? h('button', { type: 'button', className: 'soul-btn small danger', disabled: p.saving, onClick: p.onDeleteWorkspace }, t('mind_ws_delete'))
              : null,
            meta.topicInfo
              ? h('button', { type: 'button', className: 'soul-btn small danger', disabled: p.saving, onClick: p.onDeleteTopic }, t('mind_topic_delete'))
              : null,
            h('button', {
              type: 'button',
              className: 'soul-btn small' + (isDirty ? ' primary' : ''),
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
          h('div', { className: 'soul-muse-sheet' + (p.mode === 'split' ? ' split-wide' : '') },
            h('header', { className: 'soul-muse-sheet-head' },
              h('h1', { className: 'soul-muse-sheet-title' }, meta.title),
              h('div', { className: 'soul-muse-sheet-meta' },
                h('code', { className: 'soul-wb-path' }, meta.path),
                meta.updatedAt ? h('span', { className: 'soul-wb-updated' }, formatFullDate(meta.updatedAt)) : null)),
            h('blockquote', { className: 'soul-muse-about' },
              h('strong', null, meta.aboutLead),
              meta.aboutBody),
            p.mode !== 'edit' && headings.length >= 3
              ? h('nav', { className: 'soul-toc-bar', 'aria-label': t('mind_outline_label') },
                  h('span', { className: 'soul-toc-label' }, t('mind_outline_label')),
                  headings.map(function (hd) {
                    return h('button', { key: hd.id, type: 'button', className: 'soul-toc-btn', onClick: function () { scrollToAnchor(hd.id) } }, hd.title)
                  }))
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
      var load = props.load
      var bumpRaws = props.bumpRaws
      var bumpDocs = props.bumpDocs
      var trashDays = props.trashDays
      var trashDraft = props.trashDraft
      var setTrashDraft = props.setTrashDraft
      var trashBusy = props.trashBusy
      var saveTrashDays = props.saveTrashDays
      var purgeTrash = props.purgeTrash
      // Settings state follows the server payload; `load()` only refreshes `data`.
      useEffect(function () {
        var settings = (data && data.settings) || {}
        setProactiveRecall(settings.proactiveRecall !== false)
        setRawSlim(settings.rawSlim !== false)
        var keepDays = Number.isFinite(settings.rawKeepDays) ? settings.rawKeepDays : 7
        setRawKeepDays(keepDays)
        setRawKeepMode(keepDays === -1 ? 'now' : keepDays === 0 ? 'forever' : 'days')
        setRawKeepDraft(String(keepDays > 0 ? keepDays : 7))
      }, [data && data.settings])
      var [proactiveRecall, setProactiveRecall] = useState(true)
      var [rawSlim, setRawSlim] = useState(true)
      var [rawKeepDays, setRawKeepDays] = useState(7)
      var [rawKeepMode, setRawKeepMode] = useState('days')
      var [rawKeepDraft, setRawKeepDraft] = useState('7')
      var [rawKeepBusy, setRawKeepBusy] = useState(false)
      var importInputRef = useRef(null)
      var [importBusy, setImportBusy] = useState(false)
      async function toggleProactiveRecall() {
        var next = !proactiveRecall
        setProactiveRecall(next); clearToast()
        try {
          var payload = await post({ op: 'set-proactive-recall', proactiveRecall: next })
          if (!payload || payload.ok !== true) { setProactiveRecall(settingsTruth.current.proactiveRecall); showError(errorTextOf(payload, t)); return }
          settingsTruth.current.proactiveRecall = next
          showToast(t('settings_saved'))
        } catch (error) { setProactiveRecall(settingsTruth.current.proactiveRecall); showError(t('action_failed', { 0: String(error && error.message || error) })) }
      }
      async function toggleRawSlim() {
        var next = !rawSlim
        setRawSlim(next); clearToast()
        try {
          var payload = await post({ op: 'set-raw-slim', rawSlim: next })
          if (!payload || payload.ok !== true) { setRawSlim(settingsTruth.current.rawSlim); showError(errorTextOf(payload, t)); return }
          settingsTruth.current.rawSlim = next
          showToast(t('settings_saved'))
        } catch (error) { setRawSlim(settingsTruth.current.rawSlim); showError(t('action_failed', { 0: String(error && error.message || error) })) }
      }
      async function saveRawKeep(value) {
        var days = value === undefined ? (rawKeepMode === 'now' ? -1 : rawKeepMode === 'forever' ? 0 : parseInt(rawKeepDraft, 10)) : value
        if (!Number.isInteger(days) || (days !== -1 && days < 0) || (rawKeepMode === 'days' && value === undefined && days < 1)) { showError(t('raw_keep_invalid')); return }
        setRawKeepBusy(true); clearToast()
        try {
          var payload = await post({ op: 'set-raw-keep-days', rawKeepDays: days })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          var saved = payload.settings && Number.isFinite(payload.settings.rawKeepDays) ? payload.settings.rawKeepDays : days
          var cleaned = payload.cleaned && payload.cleaned.counts ? payload.cleaned.counts.softDeleted : 0
          setRawKeepDays(saved); setRawKeepMode(saved === -1 ? 'now' : saved === 0 ? 'forever' : 'days'); setRawKeepDraft(String(saved > 0 ? saved : rawKeepDraft))
          showToast(cleaned > 0 ? t('raw_keep_cleaned', { 0: cleaned }) : t('settings_saved'))
          bumpRaws()
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
        finally { setRawKeepBusy(false) }
      }
      function chooseRawKeep(mode) {
        if (mode === 'now') {
          setConfirmState({ title: t('raw_keep_now'), text: t('raw_keep_now_confirm'), label: t('raw_keep_now_action'), danger: true, onConfirm: function () { setRawKeepMode('now'); void saveRawKeep(-1) } })
        } else {
          setRawKeepMode(mode)
          if (mode === 'days' && rawKeepDays <= 0) void saveRawKeep(Number(rawKeepDraft) >= 1 ? Number(rawKeepDraft) : 7)
          else if (mode === 'forever' && rawKeepDays !== 0) void saveRawKeep(0)
        }
      }
      async function exportJson() {
        clearToast()
        try {
          var saved = await saveWithPickerOrDownload({
            suggestedName: 'dsh-memora-' + fileStamp(false) + '.json',
            description: t('export_json'),
            mime: 'application/json',
            ext: '.json',
            getBlob: async function () {
              var payload = await post({ op: 'export-json' })
              if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return null }
              return new Blob([JSON.stringify(payload.export, null, 2)], { type: 'application/json' })
            },
          })
          if (saved) showToast(t('export_done'))
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
      }
      async function exportMarkdown() {
        clearToast()
        try {
          var saved = await saveWithPickerOrDownload({
            suggestedName: 'dsh-memora-export.md',
            description: t('export_md'),
            mime: 'text/markdown',
            ext: '.md',
            getBlob: async function () {
              var payload = await post({ op: 'export-markdown' })
              if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return null }
              return new Blob([String(payload.markdown || '')], { type: 'text/markdown;charset=utf-8' })
            },
          })
          if (saved) showToast(t('export_markdown_done'))
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
      }
      async function exportBackup() {
        clearToast()
        try {
          var saved = await saveWithPickerOrDownload({
            suggestedName: 'mind-' + fileStamp(true) + '.db',
            description: t('mind_export_backup'),
            mime: 'application/octet-stream',
            ext: '.db',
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
          if (saved) showToast(t('backup_done'))
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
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
        setConfirmState({
          title: t('mind_import_title'),
          text: t('mind_import_confirm'),
          label: t('mind_import_btn'),
          danger: true,
          onConfirm: function () { void runImport(parsed) },
        })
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
          showToast(t('mind_import_done', { 0: count }))
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
        finally { setImportBusy(false) }
      }
      function renderPage() {
        var m = (data && data.muse) || {}
        var dataDir = m.dataDir || '~/.dsh/mind'
        var broken = settingsBroken()
        var daysValid = /^\d+$/.test(String(rawKeepDraft || '').trim()) && Number(rawKeepDraft) >= 1 && Number(rawKeepDraft) <= 3650
        var trashValid = /^\d+$/.test(String(trashDraft || '').trim()) && Number(trashDraft) >= 0 && Number(trashDraft) <= 3650

        return h('div', { className: 'soul-wb-settings' },
          h('div', { className: 'soul-wb-settings-inner' },
            h('header', { className: 'soul-wb-set-header' },
              h('h1', { className: 'soul-wb-set-heading' }, t('muse_tab_settings')),
              h('p', { className: 'soul-wb-set-sub' }, t('mind_set_page_desc'))),
            broken ? h('div', { className: 'soul-errbox', role: 'alert' }, settingsError && settingsError.message ? settingsError.message : t('settings_broken_hint')) : null,
            h('section', { className: 'soul-wb-sec' },
              h('h2', { className: 'soul-wb-sec-title' }, t('mind_set_core_title')),
              h('div', { className: 'soul-wb-set-row' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('enable_memory')),
                  h('div', { className: 'soul-wb-set-desc' }, t('mind_set_enable_desc'))),
                h('button', {
                  type: 'button',
                  role: 'switch',
                  'aria-checked': enabled ? 'true' : 'false',
                  className: 'soul-switch' + (enabled ? ' on' : ''),
                  disabled: broken,
                  onClick: function () { if (!broken) void toggleEnabled() },
                })),
              h('div', { className: 'soul-wb-set-row' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('mind_set_proactive_label')),
                  h('div', { className: 'soul-wb-set-desc' }, t('mind_set_proactive_desc'))),
                h('button', {
                  type: 'button',
                  role: 'switch',
                  'aria-checked': proactiveRecall ? 'true' : 'false',
                  className: 'soul-switch' + (proactiveRecall ? ' on' : ''),
                  disabled: broken,
                  onClick: function () { if (!broken) void toggleProactiveRecall() },
                })),
              h('div', { className: 'soul-wb-set-row wrap' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('mind_set_dir_title')),
                  h('div', { className: 'soul-wb-set-desc' }, t('mind_set_dir_desc'))),
                h('code', { className: 'soul-wb-code-val', title: dataDir }, dataDir)),
              h('div', { className: 'soul-wb-set-row' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('mind_set_secret_title')),
                  h('div', { className: 'soul-wb-set-desc' }, t('mind_set_secret_desc'))),
                h('span', { className: 'soul-wb-status-ok' },
                  h('span', { className: 'soul-wb-status-dot', 'aria-hidden': 'true' }),
                  t('mind_set_always_on')))),
            h('section', { className: 'soul-wb-sec' },
              h('h2', { className: 'soul-wb-sec-title' }, t('mind_set_maint_title')),
              h('div', { className: 'soul-wb-set-row' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('mind_set_consolidate_label')),
                  h('div', { className: 'soul-wb-set-desc' }, t('mind_set_consolidate_desc'))),
                h('button', { type: 'button', className: 'soul-btn small', onClick: function () { void openConsolidateModal(false) } }, iconSpark(), t('mind_set_consolidate_btn'))),
              h('div', { className: 'soul-wb-set-row wrap' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('mind_set_engine_label')),
                  h('div', { className: 'soul-wb-engine-line' },
                    t('mind_set_engine_summary', {
                      0: Number((data && data.engine && data.engine.raws) || (data && data.stats && data.stats.raws) || 0),
                      1: Number((data && data.engine && data.engine.chunks) || 0),
                      2: Number((data && data.engine && data.engine.topics) || 0),
                      3: Number((data && data.engine && data.engine.activeFacts) || 0),
                      4: Number((data && data.engine && data.engine.nodes) || 0),
                      5: Number((data && data.engine && data.engine.edges) || 0),
                    }))))),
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
                    })()))),
            h('section', { className: 'soul-wb-sec' },
              h('h2', { className: 'soul-wb-sec-title' }, t('mind_set_raw_title')),
              h('div', { className: 'soul-wb-set-row' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('raw_slim_label')),
                  h('div', { className: 'soul-wb-set-desc' }, t('raw_slim_desc'))),
                h('button', {
                  type: 'button',
                  role: 'switch',
                  'aria-checked': rawSlim ? 'true' : 'false',
                  className: 'soul-switch' + (rawSlim ? ' on' : ''),
                  disabled: broken,
                  onClick: function () { if (!broken) void toggleRawSlim() },
                })),
              h('div', { className: 'soul-wb-set-row wrap' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('raw_keep_label')),
                  h('div', { className: 'soul-wb-set-desc' }, t('raw_keep_desc'))),
                h('div', { className: 'soul-wb-set-ctrl' },
                  h(SegmentedControl, {
                    compact: true,
                    ariaLabel: t('raw_keep_label'),
                    value: rawKeepMode,
                    disabled: broken || rawKeepBusy,
                    items: [
                      { value: 'days', label: t('raw_keep_days_opt') },
                      { value: 'forever', label: t('raw_keep_forever') },
                      { value: 'now', label: t('raw_keep_none') },
                    ],
                    onChange: chooseRawKeep,
                  }),
                  rawKeepMode === 'days'
                    ? h('div', { className: 'soul-wb-inline-input' },
                        h('input', {
                          type: 'number',
                          min: 1,
                          max: 3650,
                          className: 'soul-wb-num',
                          value: rawKeepDraft,
                          disabled: broken || rawKeepBusy,
                          onChange: function (e) { setRawKeepDraft(e.target.value) },
                        }),
                        h('button', {
                          type: 'button',
                          className: 'soul-btn small',
                          disabled: broken || rawKeepBusy || !daysValid || Number(rawKeepDraft) === rawKeepDays,
                          onClick: function () { void saveRawKeep(Number(rawKeepDraft)) },
                        }, t('save')))
                    : null)),
              h('div', { className: 'soul-wb-set-row wrap' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('trash_days_label')),
                  h('div', { className: 'soul-wb-set-desc' }, t('trash_days_desc'))),
                h('div', { className: 'soul-wb-set-ctrl' },
                  h('input', {
                    type: 'number',
                    min: 0,
                    max: 3650,
                    className: 'soul-wb-num',
                    value: trashDraft,
                    disabled: broken || trashBusy,
                    onChange: function (e) { setTrashDraft(e.target.value) },
                  }),
                  h('button', {
                    type: 'button',
                    className: 'soul-btn small',
                    disabled: broken || trashBusy || !trashValid || Number(trashDraft) === trashDays,
                    onClick: function () { void saveTrashDays() },
                  }, t('save')),
                  h('button', {
                    type: 'button',
                    className: 'soul-btn small danger',
                    disabled: trashBusy,
                    onClick: function () {
                      setConfirmState({
                        title: t('trash_clear_btn'),
                        text: t('trash_confirm_text'),
                        label: t('trash_clear_btn'),
                        danger: true,
                        onConfirm: function () { void purgeTrash() },
                      })
                    },
                  }, t('purge_trash'))))),
            h('section', { className: 'soul-wb-sec' },
              h('h2', { className: 'soul-wb-sec-title' }, t('mind_set_export_title')),
              h('div', { className: 'soul-wb-set-row' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('export_md')),
                  h('div', { className: 'soul-wb-set-desc' }, t('mind_export_md_desc'))),
                h('button', { type: 'button', className: 'soul-btn small', onClick: function () { void exportMarkdown() } }, t('mind_export_btn'))),
              h('div', { className: 'soul-wb-set-row' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('export_json')),
                  h('div', { className: 'soul-wb-set-desc' }, t('mind_export_json_desc'))),
                h('button', { type: 'button', className: 'soul-btn small', onClick: function () { void exportJson() } }, t('mind_export_btn'))),
              h('div', { className: 'soul-wb-set-row' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('mind_export_backup')),
                  h('div', { className: 'soul-wb-set-desc' }, t('mind_export_backup_desc'))),
                h('button', { type: 'button', className: 'soul-btn small', onClick: function () { void exportBackup() } }, t('mind_backup_btn'))),
              h('div', { className: 'soul-wb-set-row' },
                h('div', { className: 'soul-wb-set-copy' },
                  h('div', { className: 'soul-wb-set-name' }, t('mind_import_json')),
                  h('div', { className: 'soul-wb-set-desc' }, t('mind_import_json_desc'))),
                h('button', { type: 'button', className: 'soul-btn small', disabled: importBusy, onClick: openImportPicker }, t('mind_import_btn')),
                h('input', {
                  type: 'file',
                  accept: 'application/json,.json',
                  style: { display: 'none' },
                  'aria-hidden': 'true',
                  ref: function (el) { importInputRef.current = el },
                  onChange: function (event) { void readImportFile(event) },
                })))))
      }
      var overlays = []
      return h('div', { style: hidden ? { display: 'none' } : { display: 'contents' } }, renderPage(), overlays)
    }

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
      var docEpoch = props.docEpoch
      // Navigation intents from other views (workbench target, command palette).
      useEffect(function () {
        if (!intent) return
        var mine = (typeof intent.factQuery === 'string' && intent.factQuery !== '') || intent.newFact === true
        if (!mine) return
        if (typeof intent.factQuery === 'string' && intent.factQuery !== '') setTlQuery(intent.factQuery)
        if (intent.newFact) setNewFactState({ open: true, scopeKind: 'person', subject: '', predicate: '', object: '', pinned: false, busy: false, error: '' })
        onIntentConsumed(intent.seq)
      }, [intent && intent.seq])
      var tlSeq = useRef(0)
      var tlDetailSeq = useRef(0)
      var [timeline, setTimeline] = useState({ rows: [], total: 0, counts: { active: 0, superseded: 0, all: 0 }, loading: false, error: '' })
      var [tlQuery, setTlQuery] = useState('')
      var [tlStatus, setTlStatus] = useState('active')
      var [tlScope, setTlScope] = useState('all')
      var [tlPage, setTlPage] = useState(RAW_PAGE_SIZE)
      var [tlSelectedId, setTlSelectedId] = useState(null)
      var [tlDetail, setTlDetail] = useState({ loading: false, history: [], entities: [], neighbors: [], sourceRaws: [] })
      var [tlBusy, setTlBusy] = useState(false)
      var [newFactState, setNewFactState] = useState({ open: false, scopeKind: 'person', subject: '', predicate: '', object: '', pinned: false, busy: false, error: '' })
      var factDialogRef = useRef(null)
      var factOpener = useRef(null)
      var factWasOpen = useRef(false)
      useEffect(function () {
        if (newFactState.open) {
          if (!factWasOpen.current) {
            factWasOpen.current = true
            factOpener.current = typeof document !== 'undefined' ? document.activeElement : null
          }
          focusFirstIn(factDialogRef.current, '#soul-fact-subject')
        } else if (factWasOpen.current) {
          factWasOpen.current = false
          var opener = factOpener.current
          factOpener.current = null
          restoreFocusTo(opener)
        }
      }, [newFactState.open])
      async function loadTimeline(silent) {
        var reqId = tlSeq.current + 1
        tlSeq.current = reqId
        if (!silent) setTimeline(function (prev) { return Object.assign({}, prev, { loading: true, error: '' }) })
        try {
          var params = ['view=timeline', 'status=' + encodeURIComponent(tlStatus), 'scope=' + encodeURIComponent(tlScope), 'limit=' + tlPage]
          if (tlQuery.trim() !== '') params.push('q=' + encodeURIComponent(tlQuery.trim()))
          if (cwd) params.push('cwd=' + encodeURIComponent(cwd))
          var res = await fetch(API + '?' + params.join('&'))
          var payload = await res.json()
          if (tlSeq.current !== reqId) return
          if (!payload || payload.ok !== true) {
            setTimeline(function (prev) { return Object.assign({}, prev, { loading: false, error: errorTextOf(payload, t) }) })
            return
          }
          setTimeline({
            rows: payload.rows || [],
            total: payload.total || 0,
            counts: payload.counts || { active: 0, superseded: 0, all: 0 },
            loading: false,
            error: '',
          })
        } catch (error) {
          if (tlSeq.current !== reqId) return
          setTimeline(function (prev) { return Object.assign({}, prev, { loading: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }
      async function loadFactDetail(row) {
        if (!row) {
          setTlDetail({ loading: false, history: [], entities: [], neighbors: [], sourceRaws: [] })
          return
        }
        var reqId = tlDetailSeq.current + 1
        tlDetailSeq.current = reqId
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
            setTlDetail({ loading: false, history: [row], entities: [], neighbors: [], sourceRaws: [] })
            return
          }
          setTlDetail({
            loading: false,
            history: payload.history || [row],
            entities: payload.entities || [],
            neighbors: payload.neighbors || [],
            sourceRaws: payload.sourceRaws || [],
          })
        } catch {
          if (tlDetailSeq.current !== reqId) return
          setTlDetail({ loading: false, history: [row], entities: [], neighbors: [], sourceRaws: [] })
        }
      }
      useEffect(function () {
        if (!active) return
        void loadTimeline(false)
      }, [active, tlStatus, tlScope, tlPage, docEpoch])
      var tlQuerySettled = useRef(false)
      useEffect(function () {
        if (!tlQuerySettled.current) { tlQuerySettled.current = true; return undefined }
        if (!active) return undefined
        var timer = setTimeout(function () { void loadTimeline(true) }, 250)
        return function () { clearTimeout(timer) }
      }, [tlQuery])
      var tlRows = Array.isArray(timeline.rows) ? timeline.rows : []
      var tlSelectedRow = tlSelectedId !== null ? tlRows.find(function (r) { return r && r.id === tlSelectedId }) || tlRows[0] || null : tlRows[0] || null
      var tlSelectedKey = tlSelectedRow ? (tlSelectedRow.id + ':' + tlSelectedRow.object + ':' + (tlSelectedRow.pinned ? '1' : '0')) : ''
      useEffect(function () {
        if (!active) return
        void loadFactDetail(tlSelectedRow)
      }, [active, tlSelectedKey])
      async function submitNewFact() {
        if (newFactState.busy) return
        setNewFactState(function (prev) { return Object.assign({}, prev, { busy: true, error: '' }) })
        clearToast()
        var activeWs = data && data.muse && data.muse.workspaceMemory
        try {
          var payload = await post({
            op: 'fact-upsert',
            scopeKind: newFactState.scopeKind,
            scopeKey: newFactState.scopeKind === 'project' && activeWs ? activeWs.scopeKey : '',
            subject: newFactState.subject.trim(),
            predicate: newFactState.predicate.trim(),
            object: newFactState.object.trim(),
            pinned: newFactState.pinned === true,
          })
          if (!payload || payload.ok !== true) {
            setNewFactState(function (prev) { return Object.assign({}, prev, { busy: false, error: errorTextOf(payload, t) }) })
            return
          }
          setNewFactState({ open: false, scopeKind: 'person', subject: '', predicate: '', object: '', pinned: false, busy: false, error: '' })
          if (payload.result && payload.result.id) setTlSelectedId(payload.result.id)
          showToast(payload.result && payload.result.supersededId ? t('mind_tl_updated') : t('mind_tl_saved'))
          await loadTimeline(true)
        } catch (error) {
          setNewFactState(function (prev) { return Object.assign({}, prev, { busy: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }
      async function reviseFact(row, nextObj) {
        if (!row || tlBusy) return
        setTlBusy(true); clearToast()
        try {
          var payload = await post({
            op: 'fact-upsert',
            scopeKind: row.scopeKind,
            scopeKey: row.scopeKey,
            subject: row.subject,
            predicate: row.predicate,
            object: nextObj,
            pinned: row.pinned === true,
          })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          if (payload.result && payload.result.id) setTlSelectedId(payload.result.id)
          showToast(t('mind_tl_updated'))
          await loadTimeline(true)
        } catch (error) {
          showError(t('action_failed', { 0: String(error && error.message || error) }))
        } finally { setTlBusy(false) }
      }
      async function togglePinFact(row) {
        if (!row || tlBusy) return
        setTlBusy(true); clearToast()
        try {
          var payload = await post({ op: 'fact-pin', id: row.id, pinned: !row.pinned })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          showToast(t('settings_saved'))
          await loadTimeline(true)
          await loadFactDetail(Object.assign({}, row, { pinned: !row.pinned }))
        } catch (error) {
          showError(t('action_failed', { 0: String(error && error.message || error) }))
        } finally { setTlBusy(false) }
      }
      function renderPage() {
        var hasActiveWs = Boolean(data && data.muse && data.muse.workspaceMemory && data.muse.workspaceMemory.scopeKey)
        return h(TimelineWorkspace, {
          t: t,
          timeline: timeline,
          query: tlQuery,
          statusFilter: tlStatus,
          scopeFilter: tlScope,
          hasActiveWorkspace: hasActiveWs,
          selectedRow: tlSelectedRow,
          detail: tlDetail,
          busy: tlBusy,
          onQueryChange: function (v) { setTlQuery(v); setTlPage(RAW_PAGE_SIZE) },
          onStatusChange: function (v) { setTlStatus(v); setTlSelectedId(null); setTlPage(RAW_PAGE_SIZE) },
          onScopeChange: function (v) { setTlScope(v); setTlSelectedId(null); setTlPage(RAW_PAGE_SIZE) },
          onSelect: function (row) { setTlSelectedId(row.id) },
          onLoadMore: function () { setTlPage(tlPage + RAW_PAGE_SIZE) },
          onOpenNewFact: function () { setNewFactState({ open: true, scopeKind: hasActiveWs && tlScope === 'workspace' ? 'project' : 'person', subject: '', predicate: '', object: '', pinned: false, busy: false, error: '' }) },
          onTogglePin: function (row) { void togglePinFact(row) },
          onRevise: function (row, nextObj) { void reviseFact(row, nextObj) },
          onSearchEntity: function (name) { setTlQuery(name); setTlStatus('all'); setTlPage(RAW_PAGE_SIZE) },
          onJumpRaw: function (raw) { onJumpRaw(raw) },
        })
      }
      var overlays = []
      if (newFactState.open) {
        overlays.push(h(NewFactModalView, {
          key: 'new-fact',
          state: newFactState,
          dialogRef: factDialogRef,
          hasActiveWorkspace: Boolean(data && data.muse && data.muse.workspaceMemory && data.muse.workspaceMemory.scopeKey),
          t: t,
          onClose: function () { setNewFactState(function (prev) { return Object.assign({}, prev, { open: false }) }) },
          onChange: function (patch) { setNewFactState(function (prev) { return Object.assign({}, prev, patch) }) },
          onSubmit: function () { void submitNewFact() },
        }))
      }
      return h('div', { style: hidden ? { display: 'none' } : { display: 'contents' } }, renderPage(), overlays)
    }

    /** Engineering digests: their own list, reader and fetch, under the shared page chrome. */
    function DigestsView(props) {
      var active = props.active === true
      var hidden = props.hidden === true
      var t = props.t
      var cwd = props.cwd
      var nowMs = props.nowMs
      var query = props.query
      var head = props.head
      var rawPage = props.rawPage
      var rawDays = props.rawDays
      var onLoadMore = props.onLoadMore
      var onPickEntity = props.onPickEntity
      var digestsSeq = useRef(0)
      var [digests, setDigests] = useState({ rows: [], total: 0, loading: false, error: '' })
      var [digestSelectedId, setDigestSelectedId] = useState(null)

      async function loadDigests(silent) {
        var reqId = digestsSeq.current + 1
        digestsSeq.current = reqId
        if (!silent) setDigests(function (prev) { return Object.assign({}, prev, { loading: true, error: '' }) })
        try {
          var params = ['view=digests', 'limit=' + rawPage]
          if (query.trim() !== '') params.push('q=' + encodeURIComponent(query.trim()))
          if (rawDays > 0) params.push('days=' + rawDays)
          if (cwd) params.push('cwd=' + encodeURIComponent(cwd))
          var res = await fetch(API + '?' + params.join('&'))
          var payload = await res.json()
          if (digestsSeq.current !== reqId) return
          if (!payload || payload.ok !== true) {
            setDigests(function (prev) { return Object.assign({}, prev, { loading: false, error: errorTextOf(payload, t) }) })
            return
          }
          setDigests({ rows: payload.rows || [], total: payload.total || 0, loading: false, error: '' })
        } catch (error) {
          if (digestsSeq.current !== reqId) return
          setDigests(function (prev) { return Object.assign({}, prev, { loading: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }

      useEffect(function () {
        if (!active) return
        void loadDigests(false)
      }, [active, rawPage, rawDays])
      var querySettled = useRef(false)
      useEffect(function () {
        if (!querySettled.current) { querySettled.current = true; return undefined }
        if (!active) return undefined
        var timer = setTimeout(function () { void loadDigests(true) }, 250)
        return function () { clearTimeout(timer) }
      }, [query])

      function renderPage() {
        var rows = Array.isArray(digests.rows) ? digests.rows : []
        var total = digests.total || 0
        var isLoading = digests.loading
        var canLoadMore = rows.length < total
        var moreLabel = t('raw_load_more', { 0: Math.max(0, total - rows.length) })
        var sel = digestSelectedId !== null ? rows.find(function (r) { return r && r.id === digestSelectedId }) || rows[0] || null : rows[0] || null

        function onQuotesKeyDown(e) {
          if (!e || rows.length === 0) return
          var curIdx = sel ? rows.findIndex(function (r) { return r && r.id === sel.id }) : -1
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            var next = rows[Math.min(rows.length - 1, curIdx + 1)]
            if (next) setDigestSelectedId(next.id)
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            var prev = rows[Math.max(0, curIdx - 1)]
            if (prev) setDigestSelectedId(prev.id)
          }
        }

        var leftPane = h('aside', { className: 'soul-raws-pane', 'aria-label': t('muse_tab_raws') },
          head,
          h(VirtualList, {
            items: rows,
            rowHeight: 78,
            className: 'soul-raws-scroll',
            loading: isLoading,
            loadingLabel: t('loading'),
            onKeyDown: onQuotesKeyDown,
            empty: h('div', { className: 'soul-raws-empty' }, query ? t('no_match') : t('mind_digest_empty')),
            renderItem: function (r) {
              var activeItem = sel !== null && sel.id === r.id
              return h('button', { key: r.id, type: 'button', className: 'soul-raws-item' + (activeItem ? ' active' : ''), 'aria-current': activeItem ? 'true' : undefined, onClick: function () { setDigestSelectedId(r.id) } },
                h('div', { className: 'soul-raws-item-top' },
                  h('span', { className: 'soul-raws-role user' }, t('mind_raw_filter_digests')),
                  h('span', { className: 'soul-raws-time' }, formatRelative(r.ts, nowMs(), t))),
                h('div', { className: 'soul-raws-snippet' }, highlightText(r.summary, query)))
            },
            footer: canLoadMore
              ? h('button', { type: 'button', className: 'soul-raws-more', onClick: function () { onLoadMore() } }, moreLabel)
              : null,
          }))

        var readerHeader = null
        var readerContent = null
        if (sel !== null) {
          var ents = Array.isArray(sel.entities) ? sel.entities : []
          readerHeader = h('div', { className: 'soul-raws-reader-head' },
            h('div', { className: 'soul-raws-reader-meta' },
              h('span', { className: 'soul-raws-speaker user' }, t('mind_raw_filter_digests')),
              h('span', { className: 'soul-raws-meta-sep', 'aria-hidden': 'true' }, '·'),
              h('span', { className: 'soul-raws-reader-date' }, formatFullDate(sel.ts)),
              h('span', { className: 'soul-raws-reader-rel' }, formatRelative(sel.ts, nowMs(), t))))
          readerContent = h('div', { className: 'soul-raws-reader-body' },
            h('article', { className: 'soul-raws-article' },
              h('div', { className: 'soul-raws-fulltext' }, highlightText(sel.summary, query)),
              ents.length > 0
                ? h('section', { className: 'soul-tl-sec' },
                    h('h3', { className: 'soul-tl-sec-title' }, t('mind_digest_entities')),
                    h('div', { className: 'soul-digest-ents' },
                      ents.map(function (ent) {
                        return h('button', { key: ent, type: 'button', className: 'soul-ent-btn', title: t('mind_digest_search_entity'), onClick: function () { onPickEntity(ent) } }, ent)
                      })))
                : null))
        } else {
          readerContent = h('div', { className: 'soul-raws-empty-reader' }, t('mind_digest_empty_pick'))
        }

        return h('div', { className: 'soul-raws-split' },
          leftPane,
          h('section', { className: 'soul-raws-reader', 'aria-label': t('raw_detail_title') }, readerHeader, null, readerContent))
      }
      return h('div', { style: hidden ? { display: 'none' } : { display: 'contents' } }, renderPage())
    }

    function RawsView(props) {
      var active = props.active === true
      var hidden = props.hidden === true
      var t = props.t
      var cwd = props.cwd
      var post = props.post
      var showToast = props.showToast
      var showError = props.showError
      var clearToast = props.clearToast
      var intent = props.intent
      var onIntentConsumed = props.onIntentConsumed
      var rawsEpoch = props.rawsEpoch
      var trashDays = props.trashDays
      var trashDraft = props.trashDraft
      var setTrashDraft = props.setTrashDraft
      var trashBusy = props.trashBusy
      var trashConfirm = props.trashConfirm
      var setTrashConfirm = props.setTrashConfirm
      var saveTrashDays = props.saveTrashDays
      var purgeTrash = props.purgeTrash
      var nowMs = props.nowMs
      var settingsBroken = props.settingsBroken
      // Navigation intents from other views (workbench target, timeline jump).
      useEffect(function () {
        if (!intent || !intent.rawId) return
        setRawRole('all')
        if (intent.clearQuery) setQuery('')
        setRawSelectedId(intent.rawId)
        onIntentConsumed(intent.seq)
      }, [intent && intent.seq])
      var [query, setQuery] = useState('')
      var rawsSeq = useRef(0)
      var [raws, setRaws] = useState({ rows: [], total: 0, hasMore: false, approximateTotal: false, counts: { user: 0, all: 0, deleted: 0 }, loading: false, error: '' })
      var [rawRole, setRawRole] = useState('user')
      var [rawDays, setRawDays] = useState(0)
      var [rawPage, setRawPage] = useState(RAW_PAGE_SIZE)
      var [rawConfirm, setRawConfirm] = useState(null)
      var [rawBusy, setRawBusy] = useState(false)
      var [rawSelectedId, setRawSelectedId] = useState(null)
      async function loadRaws(silent) {
        var request = rawsSeq.current + 1
        rawsSeq.current = request
        if (!silent) setRaws(function (prev) { return Object.assign({}, prev, { loading: true, error: '' }) })
        try {
          var params = ['raws=1', 'role=' + encodeURIComponent(rawRole), 'limit=' + rawPage]
          if (query.trim() !== '') params.push('q=' + encodeURIComponent(query.trim()))
          if (rawDays > 0 && rawRole !== 'deleted') params.push('days=' + rawDays)
          var response = await fetch(API + '?' + params.join('&'))
          var payload = await response.json()
          if (rawsSeq.current !== request) return
          if (!payload || payload.ok !== true) {
            setRaws(function (prev) { return Object.assign({}, prev, { loading: false, error: errorTextOf(payload, t) }) })
            return
          }
          setRaws({
            rows: payload.raws || [],
            total: payload.total || 0,
            hasMore: payload.hasMore === true,
            approximateTotal: payload.approximateTotal === true,
            counts: payload.counts || { user: 0, all: 0, deleted: 0 },
            loading: false,
            error: '',
          })
        } catch (error) {
          if (rawsSeq.current !== request) return
          setRaws(function (prev) { return Object.assign({}, prev, { loading: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }
      useEffect(function () {
        if (!active || rawRole === 'digests') return
        void loadRaws(false)
      }, [active, rawRole, rawDays, rawPage, rawsEpoch])

      var querySettled = useRef(false)
      useEffect(function () {
        if (!querySettled.current) { querySettled.current = true; return undefined }
        if (!active || rawRole === 'digests') return undefined
        var timer = setTimeout(function () { void loadRaws(true) }, 250)
        return function () { clearTimeout(timer) }
      }, [query])
      function askDeleteRaw(entry) { clearToast(); setRawConfirm({ entry: entry, busy: false }) }
      async function confirmDeleteRaw() {
        if (rawConfirm === null) return
        var entry = rawConfirm.entry
        setRawConfirm(function (prev) { return prev === null ? null : Object.assign({}, prev, { busy: true }) })
        try {
          var payload = await post({ op: 'forget-raw', id: entry.id })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); setRawConfirm(null); return }
          setRawConfirm(null)
          var handle = payload.undo && typeof payload.undo.handle === 'string' ? payload.undo.handle : ''
          if (handle === '') showToast(t('raw_delete_plain'))
          else showToast(t('raw_delete_ok'), { undo: { handle: handle } })
          await loadRaws(true)
        } catch (error) {
          showError(t('action_failed', { 0: String(error && error.message || error) }))
          setRawConfirm(null)
        }
      }
      async function restoreRaw(id) {
        clearToast()
        try {
          var payload = await post({ op: 'restore-raw', id: id })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          showToast(t('raw_restored'))
          await loadRaws(true)
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
      }
      async function runCleanup() {
        if (rawBusy) return
        setRawBusy(true); clearToast()
        try {
          var payload = await post({ op: 'cleanup-raws' })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); setRawBusy(false); return }
          showToast(t('raw_cleanup_done', { 0: payload.removed || 0 }))
          await loadRaws(true)
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
        finally { setRawBusy(false) }
      }
      function matchKindLabel(kind) {
        if (kind === 'hybrid') return t('mind_raw_match_hybrid')
        if (kind === 'semantic') return t('mind_raw_match_semantic')
        if (kind === 'graph') return t('mind_raw_match_graph')
        if (kind === 'keyword') return t('mind_raw_match_keyword')
        return ''
      }
      function renderPage() {
        var counts = raws.counts || { user: 0, all: 0, deleted: 0 }
        var role = rawRole
        var isTrash = role === 'deleted'
        var head = h('div', { className: 'soul-raws-head' },
            h('label', { className: 'soul-raws-search' },
              iconSearch(),
              h('input', {
                type: 'text',
                id: 'soul-raw-search',
                value: query,
                placeholder: t('raw_search_placeholder'),
                'aria-label': t('raw_search_placeholder'),
                onChange: function (e) { setQuery(e.target.value); setRawPage(RAW_PAGE_SIZE) },
              }),
              query ? h('button', {
                type: 'button',
                className: 'soul-raws-clear',
                title: t('mind_raw_search_clear'),
                'aria-label': t('mind_raw_search_clear'),
                onClick: function () { setQuery(''); setRawPage(RAW_PAGE_SIZE) },
              }, '×') : null),
            h('div', { className: 'soul-raws-bar' },
              h(SegmentedControl, {
                compact: true,
                ariaLabel: t('muse_tab_raws'),
                value: role,
                items: [
                  { value: 'user', label: t('mind_raw_filter_user'), count: counts.user || 0 },
                  { value: 'all', label: t('mind_raw_filter_all'), count: counts.all || 0 },
                  { value: 'digests', label: t('mind_raw_filter_digests') },
                  { value: 'deleted', label: t('mind_raw_filter_trash'), count: counts.deleted || 0 },
                ],
                onChange: function (val) { setRawConfirm(null); setTrashConfirm(false); setRawSelectedId(null); setRawRole(val) },
              }),
              isTrash
                ? h('button', { type: 'button', className: 'soul-raws-action-btn danger', disabled: trashBusy || counts.deleted === 0, onClick: function () { setTrashConfirm(true) } }, t('purge_trash'))
                : h('button', { type: 'button', className: 'soul-raws-action-btn', onClick: function () { void runCleanup() } }, t('raw_cleanup'))),
            !isTrash
              ? h('div', { className: 'soul-raws-days', role: 'group' },
                  [
                    { value: 0, label: t('mind_raw_days_all') },
                    { value: 7, label: t('mind_raw_days_7') },
                    { value: 30, label: t('mind_raw_days_30') },
                  ].map(function (dw) {
                    var active = rawDays === dw.value
                    return h('button', {
                      key: 'd-' + dw.value,
                      type: 'button',
                      'aria-pressed': active ? 'true' : 'false',
                      className: 'soul-raws-day-btn' + (active ? ' active' : ''),
                      onClick: function () { setRawDays(dw.value); setRawPage(RAW_PAGE_SIZE) },
                    }, dw.label)
                  }))
        : null)
        if (role === 'digests') {
          return h(DigestsView, {
            t: t,
            cwd: cwd,
            nowMs: nowMs,
            head: head,
            query: query,
            active: active,
            rawPage: rawPage,
            rawDays: rawDays,
            onLoadMore: function () { setRawPage(rawPage + RAW_PAGE_SIZE) },
            onPickEntity: function (ent) { setRawRole('all'); setQuery(ent); setRawPage(RAW_PAGE_SIZE) },
          })
        }
        var rows = Array.isArray(raws.rows) ? raws.rows : []
        var total = raws.total || 0
        var isLoading = raws.loading
        // An approximate total (hybrid semantic page) only tells whether more rows
        // exist, so the footer must not show a bogus remaining count.
        var canLoadMore = Boolean(raws.hasMore || rows.length < total)
        var moreLabel = raws.approximateTotal
          ? t('raw_load_more_approx')
          : t('raw_load_more', { 0: Math.max(0, total - rows.length) })
        var sel = rawSelectedId !== null ? rows.find(function (r) { return r && r.id === rawSelectedId }) || rows[0] || null : rows[0] || null
        var trashValid = /^\d+$/.test(String(trashDraft || '').trim()) && Number(trashDraft) >= 0 && Number(trashDraft) <= 3650

        function onQuotesKeyDown(e) {
          if (!e || rows.length === 0) return
          var curIdx = sel ? rows.findIndex(function (r) { return r && r.id === sel.id }) : -1
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            var next = rows[Math.min(rows.length - 1, curIdx + 1)]
            if (next) { setRawConfirm(null); setRawSelectedId(next.id) }
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            var prev = rows[Math.max(0, curIdx - 1)]
            if (prev) { setRawConfirm(null); setRawSelectedId(prev.id) }
          }
        }

        var leftPane = h('aside', { className: 'soul-raws-pane', 'aria-label': t('muse_tab_raws') },
          head,
          h(VirtualList, {
            items: rows,
            rowHeight: 78,
            className: 'soul-raws-scroll',
            loading: isLoading,
            loadingLabel: t('loading'),
            onKeyDown: onQuotesKeyDown,
            empty: h('div', { className: 'soul-raws-empty' }, query ? t('no_match') : (isTrash ? t('raw_deleted_empty') : t('mind_raw_empty'))),
            renderItem: function (r) {
              var active = sel !== null && sel.id === r.id
              return h('button', {
                key: r.id,
                type: 'button',
                className: 'soul-raws-item' + (active ? ' active' : ''),
                'aria-current': active ? 'true' : undefined,
                onClick: function () { setRawConfirm(null); setRawSelectedId(r.id) },
              },
                h('div', { className: 'soul-raws-item-top' },
                  h('span', { className: 'soul-raws-role' + (r.role === 'user' ? ' user' : '') }, r.role === 'user' ? t('mind_role_user') : t('mind_role_assistant')),
                  h('span', { className: 'soul-raws-time' }, formatRelative(r.ts, nowMs(), t))),
                h('div', { className: 'soul-raws-snippet' }, highlightText(r.text, query)))
            },
            footer: canLoadMore
              ? h('button', { type: 'button', className: 'soul-raws-more', onClick: function () { setRawPage(rawPage + RAW_PAGE_SIZE) } }, moreLabel)
              : null,
          }))

        var readerHeader = null
        var readerBanner = null
        var readerContent = null

        if (isTrash && trashConfirm) {
          readerBanner = h('div', { className: 'soul-raws-confirm' },
            h('span', { className: 'soul-raws-confirm-copy' }, t('trash_confirm_text')),
            h('div', { className: 'soul-raws-confirm-acts' },
              h('button', { type: 'button', className: 'soul-btn small', onClick: function () { setTrashConfirm(false) } }, t('cancel')),
              h('button', { type: 'button', className: 'soul-btn small danger', disabled: trashBusy, onClick: function () { void purgeTrash() } }, t('trash_clear_btn'))))
        } else if (rawConfirm !== null) {
          var citedCount = (rawConfirm.entry && rawConfirm.entry.citingTexts) ? rawConfirm.entry.citingTexts.length : 0
          readerBanner = h('div', { className: 'soul-raws-confirm' },
            h('span', { className: 'soul-raws-confirm-copy' }, citedCount > 0 ? t('raw_delete_confirm_cited', { 0: citedCount }) : t('raw_delete_confirm_none')),
            h('div', { className: 'soul-raws-confirm-acts' },
              h('button', { type: 'button', className: 'soul-btn small', onClick: function () { setRawConfirm(null) } }, t('cancel')),
              h('button', { type: 'button', className: 'soul-btn small danger', disabled: rawConfirm.busy, onClick: function () { void confirmDeleteRaw() } }, rawConfirm.busy ? t('loading') : t('raw_delete'))))
        }

        if (sel !== null) {
          var isDeletedRow = Boolean(sel.deletedAt || isTrash)
          var matchLbl = matchKindLabel(sel.matchKind)
          readerHeader = h('div', { className: 'soul-raws-reader-head' },
            h('div', { className: 'soul-raws-reader-meta' },
              h('span', { className: 'soul-raws-speaker' + (sel.role === 'user' ? ' user' : '') }, sel.role === 'user' ? t('mind_role_user') : t('mind_role_assistant')),
              h('span', { className: 'soul-raws-meta-sep', 'aria-hidden': 'true' }, '·'),
              h('span', { className: 'soul-raws-reader-date' }, formatFullDate(sel.ts)),
              h('span', { className: 'soul-raws-reader-rel' }, formatRelative(sel.ts, nowMs(), t))),
            h('div', { className: 'soul-raws-reader-acts' },
              isTrash
                ? h('div', { className: 'soul-raws-trash-inline' },
                    h('span', { className: 'soul-raws-trash-lbl' }, t('trash_keep_label')),
                    h('input', { type: 'number', min: 0, max: 3650, className: 'soul-wb-num', value: trashDraft, disabled: settingsBroken() || trashBusy, onChange: function (e) { setTrashDraft(e.target.value) } }),
                    h('button', { type: 'button', className: 'soul-btn small', disabled: settingsBroken() || trashBusy || !trashValid || Number(trashDraft) === trashDays, onClick: function () { void saveTrashDays() } }, t('save')))
                : null,
              isDeletedRow
                ? h('button', { type: 'button', className: 'soul-btn small primary', onClick: function () { void restoreRaw(sel.id) } }, t('raw_restore'))
                : h('button', { type: 'button', className: 'soul-raws-del-btn', onClick: function () { askDeleteRaw(sel) } }, iconTrash(), t('raw_delete'))))

          readerContent = h('div', { className: 'soul-raws-reader-body' },
            h('article', { className: 'soul-raws-article' },
              h('div', { className: 'soul-raws-fulltext' }, highlightText(sel.text, query)),
              h('dl', { className: 'soul-raws-dl' },
                h('div', { className: 'soul-raws-dl-row' }, h('dt', null, t('mind_raw_meta_time')), h('dd', null, formatFullDate(sel.ts))),
                h('div', { className: 'soul-raws-dl-row' }, h('dt', null, t('mind_raw_meta_status')), h('dd', null, isDeletedRow ? t('mind_raw_status_deleted') : t('mind_raw_status_archived'))),
                matchLbl ? h('div', { className: 'soul-raws-dl-row' }, h('dt', null, t('mind_raw_meta_match')), h('dd', null, matchLbl)) : null)))
        } else {
          readerContent = h('div', { className: 'soul-raws-empty-reader' }, isTrash ? t('raw_deleted_empty') : t('mind_raw_empty_pick'))
        }

        return h('div', { className: 'soul-raws-split' },
          leftPane,
          h('section', { className: 'soul-raws-reader', 'aria-label': t('raw_detail_title') }, readerHeader, readerBanner, readerContent))
      }
      var overlays = []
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
            loadedTopicKeys.current[museFile] = true
            museBases.current[museFile] = content
            var next = Object.assign({}, museDraftsRef.current)
            next[museFile] = content
            museDraftsRef.current = next
            setMuseDrafts(next)
          })
          .catch(function (err) {
            if (topicSeq.current !== reqId) return
            setTopicLoadingKey('')
            setMuseError(t('action_failed', { 0: String(err && err.message || err) }))
          })
      }, [museFile, cwd])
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
          if (payload.muse) {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
          }
          setNewTopicState({ open: false, scope: 'global', scopeKey: '', workspaceName: '', name: '', content: '', busy: false, error: '' })
          setMuseFile(key)
          setMuseMode('edit')
          showToast(t('mind_topic_created', { 0: savedSlug }))
        } catch (error) {
          setNewTopicState(function (prev) { return Object.assign({}, prev, { busy: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }
      async function saveMuseDoc(fileKey) {
        if (museSaving) return
        var key = fileKey || museFile
        var content = typeof museDraftsRef.current[key] === 'string' ? museDraftsRef.current[key] : ''
        setMuseSaving(true); setMuseError(''); clearToast()
        try {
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
          var payload = await post(body)
          if (!payload || payload.ok !== true) {
            var msg = errorTextOf(payload, t)
            setMuseError(msg); showError(msg); return
          }
          museBases.current[key] = content
          if (topicInfo) loadedTopicKeys.current[key] = true
          if (payload.muse) {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
          }
          showToast(t('muse_saved'))
        } catch (error) {
          var errMsg = t('action_failed', { 0: String(error && error.message || error) })
          setMuseError(errMsg); showError(errMsg)
        } finally { setMuseSaving(false) }
      }
      async function deleteMuseWorkspace(ws) {
        if (museSaving || !ws || !ws.scopeKey) return
        var key = 'ws:' + ws.scopeKey
        setMuseSaving(true); setMuseError(''); clearToast()
        try {
          var payload = await post({ op: 'muse-delete', scopeKey: ws.scopeKey })
          if (!payload || payload.ok !== true) { var msg = errorTextOf(payload, t); setMuseError(msg); showError(msg); return }
          var nextDrafts = Object.assign({}, museDraftsRef.current)
          delete nextDrafts[key]
          museDraftsRef.current = nextDrafts
          setMuseDrafts(nextDrafts)
          delete museBases.current[key]
          if (payload.muse) {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
            var stillThere = Array.isArray(payload.muse.workspaces) && payload.muse.workspaces.some(function (w) { return w && w.scopeKey === ws.scopeKey })
            if (!stillThere && museFile === key) setMuseFile('identity')
          } else if (museFile === key) { setMuseFile('identity') }
          showToast(t('mind_ws_deleted'))
        } catch (error) {
          var errMsg = t('action_failed', { 0: String(error && error.message || error) })
          setMuseError(errMsg); showError(errMsg)
        } finally { setMuseSaving(false) }
      }
      async function deleteTopicShard(topicInfo) {
        if (museSaving || !topicInfo) return
        var key = topicInfo.scope === 'workspace' ? ('topic:ws:' + topicInfo.scopeKey + ':' + topicInfo.topic) : ('topic:global:' + topicInfo.topic)
        var fallbackKey = topicInfo.scope === 'workspace' ? ('ws:' + topicInfo.scopeKey) : 'global-memory'
        setMuseSaving(true); setMuseError(''); clearToast()
        try {
          var payload = await post({ op: 'topic-delete', scope: topicInfo.scope, scopeKey: topicInfo.scopeKey, topic: topicInfo.topic })
          if (!payload || payload.ok !== true) { var msg = errorTextOf(payload, t); setMuseError(msg); showError(msg); return }
          var nextDrafts = Object.assign({}, museDraftsRef.current)
          delete nextDrafts[key]
          museDraftsRef.current = nextDrafts
          setMuseDrafts(nextDrafts)
          delete museBases.current[key]
          delete loadedTopicKeys.current[key]
          if (payload.muse) {
            setData(function (prev) { return prev ? Object.assign({}, prev, { muse: payload.muse }) : prev })
            notifyMindSync({ muse: payload.muse, enabled: enabled })
          }
          if (museFile === key) setMuseFile(fallbackKey)
          showToast(t('mind_topic_deleted'))
        } catch (error) {
          var errMsg = t('action_failed', { 0: String(error && error.message || error) })
          setMuseError(errMsg); showError(errMsg)
        } finally { setMuseSaving(false) }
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

        var metaByFile = {
          identity: {
            title: 'IDENTITY.md',
            sub: displayName,
            path: m.identity && m.identity.path ? m.identity.path : '~/.dsh/mind/IDENTITY.md',
            aboutLead: t('mind_about_lead'),
            aboutBody: t('muse_about_identity').replace(/^关于此文件：|^About this file:\s*/, ''),
            updatedAt: m.identity ? m.identity.updatedAt : null,
            budget: null,
            readonly: false,
          },
          soul: {
            title: 'SOUL.md',
            sub: t('muse_card_soul'),
            path: m.soul && m.soul.path ? m.soul.path : '~/.dsh/mind/SOUL.md',
            aboutLead: t('mind_about_lead'),
            aboutBody: t('muse_about_soul').replace(/^关于此文件：|^About this file:\s*/, ''),
            updatedAt: m.soul ? m.soul.updatedAt : null,
            budget: null,
            readonly: false,
          },
          'global-memory': {
            title: 'MEMORY.md',
            sub: t('muse_card_global'),
            path: m.globalMemory && m.globalMemory.path ? m.globalMemory.path : '~/.dsh/mind/MEMORY.md',
            aboutLead: t('mind_about_lead'),
            aboutBody: t('muse_about_global_memory').replace(/^关于此文件：|^About this file:\s*/, ''),
            updatedAt: m.globalMemory ? m.globalMemory.updatedAt : null,
            budget: budgets.globalMemory || 3000,
            readonly: false,
            topicScope: 'global',
          },
        }
        globalTopics.forEach(function (tp) {
          if (!tp || !tp.topic) return
          metaByFile['topic:global:' + tp.topic] = {
            title: tp.topic + '.md',
            sub: t('mind_topics_label'),
            path: tp.path || ('~/.dsh/mind/topics/' + tp.topic + '.md'),
            aboutLead: t('mind_about_lead'),
            aboutBody: t('mind_about_topic').replace(/^关于此文件：|^About this file:\s*/, ''),
            updatedAt: tp.updatedAt || null,
            budget: null,
            readonly: false,
            parentKey: 'global-memory',
            topicInfo: { scope: 'global', scopeKey: '', topic: tp.topic },
            topicScope: 'global',
          }
        })
        wsList.forEach(function (w) {
          if (!w || !w.scopeKey) return
          metaByFile['ws:' + w.scopeKey] = {
            title: (w.workspaceName || w.scopeKey) + ' / MEMORY.md',
            sub: w.exists ? '' : t('mind_ws_uncreated'),
            path: w.path || ('~/.dsh/mind/workspaces/' + w.scopeKey + '/MEMORY.md'),
            aboutLead: t('mind_about_lead'),
            aboutBody: t('muse_about_ws_memory').replace(/^关于此文件：|^About this file:\s*/, ''),
            updatedAt: w.updatedAt || null,
            budget: budgets.workspaceMemory || 2000,
            readonly: false,
            ws: w,
            topicScope: 'workspace',
            topicScopeKey: w.scopeKey,
          }
          var wTopics = Array.isArray(w.topics) ? w.topics : []
          wTopics.forEach(function (tp) {
            if (!tp || !tp.topic) return
            metaByFile['topic:ws:' + w.scopeKey + ':' + tp.topic] = {
              title: (w.workspaceName || w.scopeKey) + ' / ' + tp.topic + '.md',
              sub: t('mind_topics_label'),
              path: tp.path || ('~/.dsh/mind/workspaces/' + w.scopeKey + '/topics/' + tp.topic + '.md'),
              aboutLead: t('mind_about_lead'),
              aboutBody: t('mind_about_topic').replace(/^关于此文件：|^About this file:\s*/, ''),
              updatedAt: tp.updatedAt || null,
              budget: null,
              readonly: false,
              parentKey: 'ws:' + w.scopeKey,
              topicInfo: { scope: 'workspace', scopeKey: w.scopeKey, topic: tp.topic },
              topicScope: 'workspace',
              topicScopeKey: w.scopeKey,
            }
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
            metaByFile[activeKey] = {
              title: parsedT.topic + '.md',
              sub: t('mind_topics_label'),
              path: parsedT.scope === 'workspace'
                ? ('~/.dsh/mind/workspaces/' + parsedT.scopeKey + '/topics/' + parsedT.topic + '.md')
                : ('~/.dsh/mind/topics/' + parsedT.topic + '.md'),
              aboutLead: t('mind_about_lead'),
              aboutBody: t('mind_about_topic').replace(/^关于此文件：|^About this file:\s*/, ''),
              updatedAt: null,
              budget: null,
              readonly: false,
              parentKey: parsedT.scope === 'workspace' ? ('ws:' + parsedT.scopeKey) : 'global-memory',
              topicInfo: parsedT,
              topicScope: parsedT.scope,
              topicScopeKey: parsedT.scopeKey,
            }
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
      useEffect(function () {
        if (newTopicState.open) {
          if (!topicWasOpen.current) {
            topicWasOpen.current = true
            topicOpener.current = typeof document !== 'undefined' ? document.activeElement : null
          }
          focusFirstIn(topicDialogRef.current, '#soul-new-topic-name')
        } else if (topicWasOpen.current) {
          topicWasOpen.current = false
          var opener = topicOpener.current
          topicOpener.current = null
          restoreFocusTo(opener)
        }
      }, [newTopicState.open])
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
      if (typeof cwd === 'string' && cwd !== '') sharedMindCwd = cwd

      var [phase, setPhase] = useState('loading')
      var [errorText, setErrorText] = useState('')
      var [data, setData] = useState(null)
      var [enabled, setEnabled] = useState(true)
      var [settingsError, setSettingsError] = useState(null)
      var [status, setStatus] = useState(null)
      var [route, setRoute] = useState('memory')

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
      var cmdkDialogRef = useRef(null)
      var cmdkOpener = useRef(null)
      var cmdkWasOpen = useRef(false)

      // Settings state
      var settingsTruth = useRef({ enabled: true, proactiveRecall: true, rawSlim: true })
      var [trashDays, setTrashDays] = useState(30)
      var [trashDraft, setTrashDraft] = useState('30')
      var [trashBusy, setTrashBusy] = useState(false)
      var [trashConfirm, setTrashConfirm] = useState(false)


      // Consolidate modal state
      var [consState, setConsState] = useState({ open: false, allWorkspaces: false, scopeKey: '', loading: false, applying: false, report: null, error: '' })
      var consDialogRef = useRef(null)
      var consOpener = useRef(null)
      var consWasOpen = useRef(false)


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

      useEffect(function () {
        if (consState.open) {
          if (!consWasOpen.current) {
            consWasOpen.current = true
            consOpener.current = typeof document !== 'undefined' ? document.activeElement : null
          }
          focusFirstIn(consDialogRef.current)
        } else if (consWasOpen.current) {
          consWasOpen.current = false
          var opener = consOpener.current
          consOpener.current = null
          restoreFocusTo(opener)
        }
      }, [consState.open])



      useEffect(function () {
        if (cmdkOpen) {
          if (!cmdkWasOpen.current) {
            cmdkWasOpen.current = true
            cmdkOpener.current = typeof document !== 'undefined' ? document.activeElement : null
          }
          focusFirstIn(cmdkDialogRef.current, '#soul-cmdk-input')
        } else if (cmdkWasOpen.current) {
          cmdkWasOpen.current = false
          var opener = cmdkOpener.current
          cmdkOpener.current = null
          restoreFocusTo(opener)
        }
      }, [cmdkOpen])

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

      function settingsBroken() { return settingsError !== null && settingsError !== undefined }
      function nowMs() { return Date.now() }

      async function load(silent) {
        var request = loadSeq.current + 1
        loadSeq.current = request
        if (!silent) setPhase('loading')
        try {
          var qs = []
          if (typeof cwd === 'string' && cwd !== '') qs.push('cwd=' + encodeURIComponent(cwd))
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
          settingsTruth.current.proactiveRecall = settings.proactiveRecall !== false
          settingsTruth.current.rawSlim = settings.rawSlim !== false
          var days = Number.isInteger(settings.trashDays) && settings.trashDays >= 0 ? settings.trashDays : 30
          setTrashDays(days)
          setTrashDraft(String(days))
          setStatus(payload.status || null)
          setPhase('ready')
        } catch (error) {
          if (loadSeq.current !== request) return
          setErrorText(t('error_body'))
          setPhase('error')
        }
      }

      useEffect(function () { void load(false) }, [cwd])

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
          undo !== null ? h('button', { type: 'button', onClick: function () { void undoForgetHandle(undo) } }, t('undo')) : null,
          h('button', { className: 'soul-toast-close', type: 'button', title: t('toast_close'), 'aria-label': t('toast_close'), onClick: function () { toastHover.current = false; toastFocus.current = false; clearToast() } }, iconClose()))
      }

      // ---- Consolidation (Dry-Run -> Apply) ----
      async function openConsolidateModal(allWorkspaces, scopeKey) {
        var all = allWorkspaces === true
        var sk = typeof scopeKey === 'string' ? scopeKey.trim() : ''
        setConsState({ open: true, allWorkspaces: all, scopeKey: sk, loading: true, applying: false, report: null, error: '' })
        try {
          var req = { op: 'consolidate', dryRun: true, allWorkspaces: all }
          if (!all && sk) req.scopeKey = sk
          var payload = await post(req)
          if (!payload || payload.ok !== true) {
            setConsState(function (prev) { return Object.assign({}, prev, { loading: false, error: errorTextOf(payload, t) }) })
            return
          }
          setConsState(function (prev) { return Object.assign({}, prev, { loading: false, report: payload.report || null, error: '' }) })
        } catch (error) {
          setConsState(function (prev) { return Object.assign({}, prev, { loading: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }

      async function confirmConsolidate() {
        setConsState(function (prev) { return Object.assign({}, prev, { applying: true, error: '' }) })
        clearToast()
        try {
          var req = { op: 'consolidate', dryRun: false, allWorkspaces: consState.allWorkspaces }
          if (!consState.allWorkspaces && consState.scopeKey) req.scopeKey = consState.scopeKey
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
          setConsState({ open: false, allWorkspaces: false, scopeKey: '', loading: false, applying: false, report: null, error: '' })
          var rep = payload.report || {}
          var d = Number(rep.deduplicated) || 0
          var s = Array.isArray(rep.shardedTopics) ? rep.shardedTopics.length : 0
          var f = Number(rep.factsSynced) || 0
          showToast(d > 0 || s > 0 || f > 0 ? t('mind_consolidate_done', { 0: d, 1: s, 2: f }) : t('mind_consolidate_noop'))
        } catch (error) {
          setConsState(function (prev) { return Object.assign({}, prev, { applying: false, error: t('action_failed', { 0: String(error && error.message || error) }) }) })
        }
      }

      // ---- New Topic Modal ----


      // ---- Settings actions ----
      async function toggleEnabled() {
        var next = !enabled
        setEnabled(next)
        try {
          var payload = await post({ op: 'set-enabled', enabled: next })
          if (!payload || payload.ok !== true) { setEnabled(settingsTruth.current.enabled); showError(errorTextOf(payload, t)); return }
          settingsTruth.current.enabled = next
          notifyMindSync({ enabled: next })
        } catch (error) { setEnabled(settingsTruth.current.enabled); showError(t('action_failed', { 0: String(error && error.message || error) })) }
      }





      async function saveTrashDays() {
        var n = parseInt(trashDraft, 10)
        if (!isFinite(n) || n < 0) n = 0
        try {
          var payload = await post({ op: 'set-trash-days', trashDays: n })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); return }
          var saved = payload.settings && Number.isInteger(payload.settings.trashDays) ? payload.settings.trashDays : n
          setTrashDays(saved); setTrashDraft(String(saved))
          showToast(t('trash_days_saved', { 0: saved }))
          bumpRaws()
        } catch (error) { showError(t('action_failed', { 0: String(error && error.message || error) })) }
      }

      async function purgeTrash() {
        setTrashBusy(true)
        try {
          var payload = await post({ op: 'purge-trash' })
          if (!payload || payload.ok !== true) { showError(errorTextOf(payload, t)); setTrashBusy(false); return }
          setTrashConfirm(false); setTrashBusy(false)
          showToast(t('trash_cleared', { 0: payload.purged || 0 }))
          bumpRaws()
        } catch (error) { setTrashBusy(false); showError(t('action_failed', { 0: String(error && error.message || error) })) }
      }

      // ---- Raw actions ----

      // ---- Exports & Import ----

      // ---- Document & Topic saves / deletes ----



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
        list.push({ id: 'act-new-fact', group: actGrp, label: t('mind_tl_new_btn'), sub: t('muse_tab_timeline'), keywords: 'fact timeline 记录 事实 时间线', run: function () { navigate({ route: 'timeline', newFact: true }) } })
        var m = data && data.muse
        if (m) {
          list.push({ id: 'doc-id', group: docGrp, label: 'IDENTITY.md', sub: t('mind_doc_identity_sub'), keywords: 'identity 人设 身份', run: function () { navigate({ route: 'memory', docKey: 'identity' }) } })
          list.push({ id: 'doc-soul', group: docGrp, label: 'SOUL.md', sub: t('muse_card_soul'), keywords: 'soul 原则 风格', run: function () { navigate({ route: 'memory', docKey: 'soul' }) } })
          list.push({ id: 'doc-gm', group: docGrp, label: 'MEMORY.md', sub: t('muse_card_global'), keywords: 'memory global 全体 记忆', run: function () { navigate({ route: 'memory', docKey: 'global-memory' }) } })
          ;(Array.isArray(m.globalTopics) ? m.globalTopics : []).forEach(function (tp) {
            list.push({ id: 'tp-g-' + tp.topic, group: docGrp, label: tp.topic, sub: t('mind_topic_scope_global'), keywords: 'topic 专题 ' + tp.topic, run: function () { navigate({ route: 'memory', docKey: 'topic:global:' + tp.topic }) } })
          })
          ;(Array.isArray(m.workspaces) ? m.workspaces : []).forEach(function (w) {
            var wName = w.workspaceName || w.scopeKey
            list.push({ id: 'doc-ws-' + w.scopeKey, group: docGrp, label: wName + ' / MEMORY.md', sub: t('mind_group_workspaces'), keywords: 'workspace project ' + wName, run: function () { navigate({ route: 'memory', docKey: 'ws:' + w.scopeKey }) } })
            ;(Array.isArray(w.topics) ? w.topics : []).forEach(function (tp) {
              list.push({ id: 'tp-w-' + w.scopeKey + '-' + tp.topic, group: docGrp, label: wName + ' / ' + tp.topic, sub: t('mind_topics_label'), keywords: 'topic ' + wName + ' ' + tp.topic, run: function () { navigate({ route: 'memory', docKey: 'topic:ws:' + w.scopeKey + ':' + tp.topic }) } })
            })
          })
        }
        list.push({ id: 'nav-docs', group: navGrp, label: t('muse_tab_docs'), sub: '', keywords: 'docs 文档', run: function () { setRoute('memory') } })
        list.push({ id: 'nav-tl', group: navGrp, label: t('muse_tab_timeline'), sub: '', keywords: 'timeline facts 时间线 事实', run: function () { setRoute('timeline') } })
        list.push({ id: 'nav-raws', group: navGrp, label: t('muse_tab_raws'), sub: '', keywords: 'quotes raw digests 原话 摘要', run: function () { setRoute('raws') } })
        list.push({ id: 'nav-set', group: navGrp, label: t('muse_tab_settings'), sub: '', keywords: 'settings 设置', run: function () { setRoute('settings') } })
        return list
      }, [data && data.muse, t])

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
      function bumpRaws() { setRawsEpoch(function (n) { return n + 1 }) }
      function bumpDocs() { setDocEpoch(function (n) { return n + 1 }) }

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
          toggleEnabled: toggleEnabled,
          settingsTruth: settingsTruth,
          intent: intent,
          rawsEpoch: rawsEpoch,
          docEpoch: docEpoch,
          bumpRaws: bumpRaws,
          bumpDocs: bumpDocs,
          trashDays: trashDays,
          trashDraft: trashDraft,
          setTrashDraft: setTrashDraft,
          trashBusy: trashBusy,
          trashConfirm: trashConfirm,
          setTrashConfirm: setTrashConfirm,
          saveTrashDays: saveTrashDays,
          purgeTrash: purgeTrash,
          nowMs: nowMs,
          onJumpRaw: function (raw) { navigate({ route: 'raws', rawId: raw.id, clearQuery: true }) },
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
      if (confirmState !== null) {
        overlays.push(h(ConfirmModalView, { key: 'confirm', confirmState: confirmState, confirmDialogRef: confirmDialogRef, onClose: closeConfirm, t: t }))
      }
      if (consState.open) {
        overlays.push(h(ConsolidateModalView, {
          key: 'consolidate',
          state: consState,
          dialogRef: consDialogRef,
          t: t,
          onClose: function () { setConsState(function (prev) { return Object.assign({}, prev, { open: false }) }) },
          onScopeChange: function (all) { void openConsolidateModal(all, consState.scopeKey) },
          onConfirm: function () { void confirmConsolidate() },
        }))
      }
      if (cmdkOpen) {
        overlays.push(h(CommandPaletteModal, {
          key: 'cmdk',
          open: cmdkOpen,
          dialogRef: cmdkDialogRef,
          items: cmdkItems,
          t: t,
          onClose: function () { setCmdkOpen(false) },
        }))
      }
      if (toast !== null) overlays.push(renderToast())

      return h('div', { className: 'soul-root' },
        h('header', { className: 'soul-wb-topbar' },
          h('nav', { className: 'soul-wb-tabs', role: 'tablist' },
            h('button', { type: 'button', role: 'tab', 'aria-selected': route === 'memory' ? 'true' : 'false', className: 'soul-wb-tab' + (route === 'memory' ? ' active' : ''), onClick: function () { setRoute('memory') } }, t('muse_tab_docs')),
            h('button', { type: 'button', role: 'tab', 'aria-selected': route === 'timeline' ? 'true' : 'false', className: 'soul-wb-tab' + (route === 'timeline' ? ' active' : ''), onClick: function () { setRoute('timeline') } }, t('muse_tab_timeline')),
            h('button', { type: 'button', role: 'tab', 'aria-selected': route === 'raws' ? 'true' : 'false', className: 'soul-wb-tab' + (route === 'raws' ? ' active' : ''), onClick: function () { setRoute('raws') } }, t('muse_tab_raws')),
            h('button', { type: 'button', role: 'tab', 'aria-selected': route === 'settings' ? 'true' : 'false', className: 'soul-wb-tab' + (route === 'settings' ? ' active' : ''), onClick: function () { setRoute('settings') } }, t('muse_tab_settings'))),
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
      var [noteTarget, setNoteTarget] = useState('global')
      var [noteBusy, setNoteBusy] = useState(false)
      var [inspError, setInspError] = useState('')
      var [revertBusyId, setRevertBusyId] = useState(null)
      var lastFetchAtRef = useRef(0)
      var tabVisible = !(p.tab && p.tab.visible === false)

      async function fetchInspector(force) {
        var now = Date.now()
        if (!force && lastFetchAtRef.current > 0 && now - lastFetchAtRef.current < 3000) return
        lastFetchAtRef.current = now
        setLoading(true)
        try {
          var params = ['view=inspector']
          var targetCwd = propCwd || sharedMindCwd
          if (targetCwd) params.push('cwd=' + encodeURIComponent(targetCwd))
          if (sessionId) params.push('sessionId=' + encodeURIComponent(sessionId))
          var res = await fetch(API + '?' + params.join('&'), { credentials: 'same-origin' })
          var json = await res.json()
          if (json && json.ok) {
            if (json.muse) setMuse(json.muse)
            if (typeof json.enabled === 'boolean') setMemEnabled(json.enabled)
          }
        } catch {} finally { setLoading(false) }
      }

      useEffect(function () { if (tabVisible) void fetchInspector(true) }, [tabVisible, sessionId, propCwd])
      useEffect(function () {
        if (!tabVisible) return
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
        var onFocus = function () { void fetchInspector(false) }
        window.addEventListener('focus', onFocus)
        return function () { window.removeEventListener('focus', onFocus) }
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

      async function toggleEnabledInline() {
        var next = !memEnabled
        setMemEnabled(next)
        try {
          var res = await fetch(API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'set-enabled', enabled: next }),
          })
          var json = await res.json()
          if (!json || !json.ok) { setMemEnabled(!next); return }
          notifyMindSync({ enabled: next })
        } catch { setMemEnabled(!next) }
      }

      function shortTime(ts) {
        if (!ts) return ''
        var d = new Date(ts)
        return String(d.getMonth() + 1).padStart(2, '0') + '.' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
      }

      async function postMindOp(payload) {
        var res = await fetch(API, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
        return res.json()
      }

      async function submitQuickNote() {
        var text = noteText.trim()
        if (text === '' || noteBusy) return
        setNoteBusy(true); setInspError('')
        try {
          var json = await postMindOp({ op: 'quick-note', target: quickTarget, text: text, cwd: propCwd || sharedMindCwd })
          if (!json || json.ok !== true) { setInspError(errorTextOf(json, t)); return }
          setNoteText('')
          if (json.muse) setMuse(json.muse)
          notifyMindSync({ muse: json.muse, enabled: memEnabled })
          if (!json.muse) void fetchInspector(true)
        } catch (error) {
          setInspError(t('action_failed', { 0: String((error && error.message) || error) }))
        } finally { setNoteBusy(false) }
      }

      async function revertActivity(id) {
        if (revertBusyId !== null) return
        setRevertBusyId(id); setInspError('')
        try {
          var json = await postMindOp({ op: 'revert-activity', id: id })
          if (!json || json.ok !== true) { setInspError(errorTextOf(json, t)); return }
          if (json.muse) setMuse(json.muse)
          notifyMindSync({ muse: json.muse, enabled: memEnabled })
          setOpenActId(null)
        } catch (error) {
          setInspError(t('action_failed', { 0: String((error && error.message) || error) }))
        } finally { setRevertBusyId(null) }
      }

      var m = muse || {}
      var card = (m.identity && m.identity.card) || {}
      var ws = m.workspaceMemory || null
      var budgets = m.budgets || { globalMemory: 3000, workspaceMemory: 2000 }
      var activity = Array.isArray(m.activity) ? m.activity : []
      var quickTarget = ws && noteTarget === 'workspace' ? 'workspace' : 'global'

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

      var pencilIcon = h('svg', { viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z' }))
      var chevIcon = h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: 'M6 4l4 4-4 4' }))
      var openIcon = h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: 'M5 11L11 5M6.5 5H11v4.5' }))
      var refreshIcon = h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3' }))
      var actWriteIcon = h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: 'M2.5 13.5h11M11 2.5l2.5 2.5L6 12.5 3 13l.5-3z' }))
      var actSearchIcon = h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: 'M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.5 10.5L14 14' }))
      var actGuardIcon = h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: 'M8 1.5l5.5 2v4.2c0 3-2.3 5.4-5.5 6.3-3.2-.9-5.5-3.3-5.5-6.3V3.5zM8 5.5v3M8 10.6v.1' }))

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
          nodes.push(actField(
            t('mind_act_cons_summary'),
            t('mind_consolidate_done', {
              0: Number(detail.deduplicated) || 0,
              1: Array.isArray(detail.shardedTopics) ? detail.shardedTopics.length : 0,
              2: Number(detail.factsSynced) || 0,
            }),
          ))
          if (Array.isArray(detail.shardedTopics) && detail.shardedTopics.length > 0) {
            nodes.push(h('div', { key: 'cons-shards', className: 'soul-insp-act-field' },
              h('span', { className: 'soul-insp-act-label' }, t('mind_act_cons_shards')),
              h('div', { className: 'soul-insp-topics-row' },
                detail.shardedTopics.map(function (slug) {
                  return h('button', {
                    key: 'cs-' + slug,
                    type: 'button',
                    className: 'soul-insp-topic-btn',
                    onClick: function () { openWorkbenchDoc('topic:global:' + slug, 'preview') },
                  }, '#' + slug)
                }))))
          }
        } else if (item.kind === 'fact_write') {
          nodes.push(actField(t('mind_act_fact_value'), String(detail.subject || '') + ' · ' + String(detail.predicate || '') + '：' + String(detail.object || '')))
        } else if (item.kind === 'doc_delete') {
          nodes.push(actField(t('mind_act_delete_target'), String(detail.topic || detail.scopeKey || item.target || '—')))
        } else if (item.kind === 'import') {
          nodes.push(actField(t('mind_act_import_summary'), String(item.subtitle || '')))
        } else if (mode === 'replace') {
          nodes.push(actField(t('mind_act_before'), String(detail.oldText || '')))
          nodes.push(actField(t('mind_act_after'), String(detail.newText || '')))
        } else if (mode === 'append') {
          if (typeof detail.section === 'string' && detail.section !== '') nodes.push(actField(t('mind_act_section'), detail.section))
          nodes.push(actField(t('mind_act_appended'), String(detail.appendText || '')))
        } else if (item.kind === 'doc_write' || item.kind === 'topic_write') {
          nodes.push(actField(t('mind_act_chars'), String(detail.prevCharCount || 0) + ' → ' + String(detail.charCount || 0) + ' ' + t('muse_chars')))
          if (detail.truncatedInPrompt === true) nodes.push(h('div', { className: 'soul-insp-act-note' }, t('mind_act_truncated')))
        }
        var revertable = item.reverted !== true && (item.kind === 'quick_note' || ((item.kind === 'doc_write' || item.kind === 'topic_write') && (mode === 'replace' || mode === 'append')))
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
      globalTopics.forEach(function (tp) { if (tp && tp.topic) activeTopics.push({ key: 'topic:global:' + tp.topic, label: tp.topic }) })
      wsTopics.forEach(function (tp) { if (tp && tp.topic && ws && ws.scopeKey) activeTopics.push({ key: 'topic:ws:' + ws.scopeKey + ':' + tp.topic, label: tp.topic }) })
      var budgetNeedsTidy = docs.some(function (d) {
        if (d.disabled || d.budget === null) return false
        return Array.from(d.content).length >= Math.round(d.budget * 0.85)
      })

      return h('div', { className: 'soul-insp-root' },
        h('header', { className: 'soul-insp-head' },
          h('div', { className: 'soul-insp-head-left' },
            h('button', { type: 'button', role: 'switch', 'aria-checked': memEnabled ? 'true' : 'false', className: 'soul-muse-status-pill' + (memEnabled ? ' on' : ' paused'), onClick: function () { void toggleEnabledInline() } },
              h('span', { className: 'soul-muse-status-dot', 'aria-hidden': 'true' }),
              memEnabled ? t('muse_status_on') : t('muse_status_off')),
            h('span', { className: 'soul-insp-ws-chip', title: ws && ws.workspaceName ? ws.workspaceName : t('mind_scope_global_session') }, ws && ws.workspaceName ? ws.workspaceName : t('mind_scope_global_session'))),
          h('div', { className: 'soul-insp-head-right' },
            budgetNeedsTidy
              ? h('button', { type: 'button', className: 'soul-insp-tidy-btn', title: t('mind_consolidate_title'), onClick: function () { openWorkbenchTarget({ route: 'memory', openConsolidate: true }) } }, iconSpark(), t('mind_insp_tidy_btn'))
              : null,
            h('button', { type: 'button', className: 'soul-insp-icon-btn', title: t('mind_refresh'), 'aria-label': t('mind_refresh'), onClick: function () { void fetchInspector(true) } }, refreshIcon),
            h('button', { type: 'button', className: 'soul-insp-wb-btn', onClick: function () { openWorkbenchDoc(null, 'preview') } }, t('mind_open_workbench'), openIcon))),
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
                                  renderMuseMarkdownPreview(doc.content, { t: t }),
                                  h('div', { className: 'soul-insp-preview-foot' },
                                    h('button', { type: 'button', className: 'soul-insp-link', onClick: function () { openWorkbenchDoc(doc.targetKey, 'edit') } }, t('mind_edit_in_workbench') + ' →')))
                              : null)
                        }),
                        activeTopics.length > 0
                          ? h('div', { className: 'soul-insp-topics-block' },
                              h('span', { className: 'soul-insp-topics-lbl' }, t('mind_insp_topics_title') + ' (' + activeTopics.length + ')'),
                              h('div', { className: 'soul-insp-topics-row' },
                                activeTopics.map(function (tp) {
                                  return h('button', {
                                    key: tp.key,
                                    type: 'button',
                                    className: 'soul-insp-topic-btn',
                                    onClick: function () { openWorkbenchDoc(tp.key, 'preview') },
                                  }, '#' + tp.label)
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
                                item.subtitle ? h('span', { className: 'soul-insp-act-sub' }, String(item.subtitle)) : null),
                              item.reverted === true ? h('span', { className: 'soul-insp-act-tag' }, t('mind_act_reverted')) : null,
                              h('span', { className: 'soul-insp-act-time' }, shortTime(item.ts))),
                            open ? h('div', { className: 'soul-insp-act-body' }, renderActivityBody(item)) : null)
                        }))),
              ]),
        h('div', { className: 'soul-insp-quick' },
          inspError ? h('div', { className: 'soul-insp-quick-err', role: 'alert' }, inspError) : null,
          h('div', { className: 'soul-insp-quick-row' },
            h('input', {
              type: 'text',
              className: 'soul-insp-quick-input',
              value: noteText,
              placeholder: t('mind_quick_placeholder'),
              'aria-label': t('mind_quick_placeholder'),
              onChange: function (event) { setNoteText((event && event.target && event.target.value) || '') },
              onKeyDown: function (event) {
                if (!event || event.key !== 'Enter') return
                var native = event.nativeEvent || event
                if (native.isComposing === true || event.isComposing === true) return
                if (typeof event.preventDefault === 'function') event.preventDefault()
                void submitQuickNote()
              },
            }),
            h('div', { className: 'soul-insp-quick-bar' },
              h('div', { className: 'soul-insp-quick-seg' },
                h('button', { type: 'button', className: quickTarget === 'workspace' ? 'active' : '', disabled: !ws, onClick: function () { setNoteTarget('workspace') } }, t('mind_quick_target_ws')),
                h('button', { type: 'button', className: quickTarget === 'global' ? 'active' : '', onClick: function () { setNoteTarget('global') } }, t('mind_quick_target_global'))),
              h('button', { type: 'button', className: 'soul-insp-quick-send', disabled: noteBusy || noteText.trim() === '', onClick: function () { void submitQuickNote() } }, noteBusy ? t('mind_quick_sending') : t('mind_quick_send'))))))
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
