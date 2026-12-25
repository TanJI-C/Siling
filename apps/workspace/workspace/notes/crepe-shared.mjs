import { EditorView } from '@codemirror/view'
import { HighlightStyle, LanguageDescription, LanguageSupport, StreamLanguage, syntaxHighlighting } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { yaml } from '@codemirror/lang-yaml'
import { sql } from '@codemirror/lang-sql'
import { cpp } from '@codemirror/lang-cpp'
import { rust } from '@codemirror/lang-rust'
import { go } from '@codemirror/lang-go'
import { html } from '@codemirror/lang-html'
import { css as cssLang } from '@codemirror/lang-css'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { tags } from '@lezer/highlight'
import { CrepeBuilder } from '@milkdown/crepe/builder'
import { blockEdit } from '@milkdown/crepe/feature/block-edit'
import { codeMirror } from '@milkdown/crepe/feature/code-mirror'
import { cursor } from '@milkdown/crepe/feature/cursor'
import { imageBlock } from '@milkdown/crepe/feature/image-block'
import { latex } from '@milkdown/crepe/feature/latex'
import { linkTooltip } from '@milkdown/crepe/feature/link-tooltip'
import { listItem } from '@milkdown/crepe/feature/list-item'
import { placeholder as crepePlaceholder } from '@milkdown/crepe/feature/placeholder'
import { table } from '@milkdown/crepe/feature/table'
import { toolbar } from '@milkdown/crepe/feature/toolbar'
import {
  commandsCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  parserCtx,
  remarkStringifyOptionsCtx,
  serializerCtx,
} from '@milkdown/kit/core'
import { toggleLinkCommand } from '@milkdown/kit/component/link-tooltip'
import {
  blockquoteSchema,
  bulletListSchema,
  headingSchema,
  listItemSchema,
  orderedListSchema,
  toggleEmphasisCommand,
  toggleStrongCommand,
} from '@milkdown/kit/preset/commonmark'
import { goToNextTableCellCommand, goToPrevTableCellCommand } from '@milkdown/kit/preset/gfm'
import { Slice } from '@milkdown/kit/prose/model'
import { NodeSelection, Selection, TextSelection } from '@milkdown/kit/prose/state'
import { replaceAll } from '@milkdown/kit/utils'
import { crepeToMd, mdToCrepe } from './journal-crepe-md.mjs'

const crepeCodeBlockHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: 'var(--jr-code-keyword)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--jr-code-string)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--jr-code-number)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--jr-code-comment)', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--jr-code-fn)' },
  { tag: [tags.typeName, tags.className, tags.namespace], color: 'var(--jr-code-type)' },
  { tag: [tags.variableName, tags.propertyName], color: 'var(--crepe-color-on-background)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--crepe-color-on-surface-variant)' },
])

export const CREPE_CODE_BLOCK_THEME = [
  EditorView.theme({
    '&': {
      color: 'var(--crepe-color-on-background)',
      backgroundColor: 'var(--crepe-color-surface)',
    },
    '.cm-content': {
      caretColor: 'var(--siling-caret-color, var(--crepe-color-primary))',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftWidth: '2.2px',
      borderLeftColor: 'var(--siling-caret-color, var(--crepe-color-primary))',
      marginLeft: '-1px',
      borderRadius: '1px',
      boxShadow: '0 0 6px var(--siling-caret-glow, transparent)',
    },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
      backgroundColor: 'var(--siling-selection-bg, var(--crepe-color-selected))',
    },
    '.cm-selectionBackground': {
      backgroundColor: 'var(--siling-selection-bg-inactive, var(--crepe-color-selected))',
    },
    '.cm-content ::selection': {
      backgroundColor: 'var(--siling-selection-bg, var(--crepe-color-selected))',
      color: 'var(--siling-selection-text, inherit)',
    },
    '.cm-selectionMatch': {
      backgroundColor: 'var(--siling-selection-match-bg, color-mix(in srgb, var(--crepe-color-primary) 16%, transparent))',
      outline: '1px solid var(--siling-selection-match-border, color-mix(in srgb, var(--crepe-color-primary) 48%, transparent))',
      borderRadius: '2px',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--crepe-color-surface)',
      color: 'var(--crepe-color-outline)',
      border: 'none',
    },
    '.cm-activeLine': {
      backgroundColor: 'color-mix(in srgb, var(--crepe-color-hover) 55%, transparent)',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'transparent',
      color: 'var(--crepe-color-on-surface)',
    },
  }),
  syntaxHighlighting(crepeCodeBlockHighlight),
]

export const CREPE_CODE_LANGUAGES = [
  LanguageDescription.of({ name: 'Python', alias: ['py'], extensions: ['py'], support: python() }),
  LanguageDescription.of({ name: 'JavaScript', alias: ['js', 'mjs', 'cjs'], extensions: ['js', 'mjs'], support: javascript() }),
  LanguageDescription.of({ name: 'TypeScript', alias: ['ts'], extensions: ['ts'], support: javascript({ typescript: true }) }),
  LanguageDescription.of({ name: 'JSX', extensions: ['jsx'], support: javascript({ jsx: true }) }),
  LanguageDescription.of({ name: 'TSX', extensions: ['tsx'], support: javascript({ jsx: true, typescript: true }) }),
  LanguageDescription.of({ name: 'JSON', alias: ['json5'], extensions: ['json'], support: json() }),
  LanguageDescription.of({ name: 'YAML', alias: ['yml'], extensions: ['yaml', 'yml'], support: yaml() }),
  LanguageDescription.of({ name: 'Markdown', alias: ['md'], extensions: ['md'], support: markdown({ base: markdownLanguage }) }),
  LanguageDescription.of({ name: 'SQL', extensions: ['sql'], support: sql() }),
  LanguageDescription.of({ name: 'C++', alias: ['cpp', 'c', 'h', 'hpp', 'cuda', 'cu'], extensions: ['cpp', 'cc', 'c', 'h'], support: cpp() }),
  LanguageDescription.of({ name: 'Rust', alias: ['rs'], extensions: ['rs'], support: rust() }),
  LanguageDescription.of({ name: 'Go', alias: ['golang'], extensions: ['go'], support: go() }),
  LanguageDescription.of({ name: 'HTML', alias: ['xml'], extensions: ['html', 'htm'], support: html() }),
  LanguageDescription.of({ name: 'CSS', extensions: ['css'], support: cssLang() }),
  LanguageDescription.of({
    name: 'Shell',
    alias: ['bash', 'sh', 'zsh'],
    extensions: ['sh', 'bash', 'zsh'],
    support: new LanguageSupport(StreamLanguage.define(shell)),
  }),
  LanguageDescription.of({
    name: 'LaTeX',
    alias: ['tex', 'latex', 'math'],
    extensions: ['tex'],
    support: new LanguageSupport(StreamLanguage.define(stex)),
  }),
]

export const CREPE_OVERLAY_SELECTOR = [
  '.jr-quote-bubble',
  '.milkdown-slash-menu',
  '.milkdown-toolbar',
  '.milkdown-block-handle',
  '.milkdown-link-preview',
  '.milkdown-link-edit',
  '.milkdown-latex-inline-edit',
  '.milkdown-table-block .handle',
  '.milkdown-table-block .button-group',
  '.milkdown-code-block .tools',
  '.milkdown-image-block .operation',
  '.milkdown-image-block .image-resize-handle',
].join(', ')

export function serializeCrepeDoc(ctx, doc, lineBreak = '\n') {
  const raw = ctx.get(serializerCtx)(doc)
  return crepeToMd(raw, { lineBreak })
}

export function handleMultiCharPrefix(view, ctx, text) {
  if (!text || text.length <= 1 || text.includes('\n') || text.includes('\r')) return false
  const { state } = view
  if (!state.selection.empty) return false
  const { $from } = state.selection
  if ($from.depth !== 1 || $from.parent.type.name !== 'paragraph') return false
  if ($from.parentOffset !== 0 || $from.parent.content.size !== 0) return false

  const blockStart = $from.before(1)
  const blockEnd = $from.after(1)
  const schema = state.schema

  const headingMatch = /^(#{1,6})\s+([\s\S]+)$/.exec(text)
  if (headingMatch) {
    const level = headingMatch[1].length
    const content = headingMatch[2]
    const node = headingSchema.type(ctx).create({ level }, schema.text(content))
    const tr = state.tr.replaceWith(blockStart, blockEnd, node)
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, blockStart + 1 + content.length)).scrollIntoView())
    return true
  }

  const bulletMatch = /^([-+*])\s+([\s\S]+)$/.exec(text)
  if (bulletMatch) {
    const content = bulletMatch[2]
    const p = schema.nodes.paragraph.create(null, schema.text(content))
    const li = listItemSchema.type(ctx).create({ label: '•', listType: 'bullet', spread: false }, p)
    const ul = bulletListSchema.type(ctx).create({ spread: false }, li)
    const tr = state.tr.replaceWith(blockStart, blockEnd, ul)
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, blockStart + 3 + content.length)).scrollIntoView())
    return true
  }

  const orderedMatch = /^(\d+)\.\s+([\s\S]+)$/.exec(text)
  if (orderedMatch) {
    const order = Number(orderedMatch[1]) || 1
    const content = orderedMatch[2]
    const p = schema.nodes.paragraph.create(null, schema.text(content))
    const li = listItemSchema.type(ctx).create({ label: `${order}.`, listType: 'ordered', spread: false }, p)
    const ol = orderedListSchema.type(ctx).create({ order, spread: false }, li)
    const tr = state.tr.replaceWith(blockStart, blockEnd, ol)
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, blockStart + 3 + content.length)).scrollIntoView())
    return true
  }

  const quoteMatch = /^>\s+([\s\S]+)$/.exec(text)
  if (quoteMatch) {
    const content = quoteMatch[2]
    const p = schema.nodes.paragraph.create(null, schema.text(content))
    const bq = blockquoteSchema.type(ctx).create(null, p)
    const tr = state.tr.replaceWith(blockStart, blockEnd, bq)
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, blockStart + 2 + content.length)).scrollIntoView())
    return true
  }

  return false
}

export function formatCrepe(crepe, kind) {
  if (!crepe) return false
  crepe.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    const commands = ctx.get(commandsCtx)
    view.focus()
    if (kind === 'bold') {
      commands.call(toggleStrongCommand.key)
    } else if (kind === 'italic') {
      commands.call(toggleEmphasisCommand.key)
    } else if (kind === 'link') {
      const { from, to } = view.state.selection
      if (from === to) {
        const label = '链接文字'
        const tr = view.state.tr.insertText(label, from, to)
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, from, from + label.length)))
      }
      commands.call(toggleLinkCommand.key)
    }
  })
  return true
}

export function applyCrepeReplaceAll(crepe, markdownText, { addToHistory = true } = {}) {
  crepe.editor.action((ctx) => {
    const view = ctx.get(editorViewCtx)
    const parser = ctx.get(parserCtx)
    const doc = parser(mdToCrepe(markdownText))
    if (!doc) return
    if (!addToHistory) {
      replaceAll(mdToCrepe(markdownText), true)(ctx)
      return
    }
    const { state } = view
    const tr = state.tr.replace(0, state.doc.content.size, new Slice(doc.content, 0, 0))
    view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)).scrollIntoView())
    view.focus()
  })
}

export function handleCrepeSharedKeyDown(view, ctx, event, { onSave, onFormatLink } = {}) {
  if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's') {
    event.preventDefault()
    onSave?.()
    return true
  }
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    onFormatLink?.()
    return true
  }
  if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === 'Tab') {
    const active = view.dom.ownerDocument.activeElement
    if (active && active !== view.dom && active.closest('input, textarea, .cm-editor')) return false
    const { $from } = view.state.selection
    let inTable = false
    for (let d = $from.depth; d > 0; d--) {
      const name = $from.node(d).type.name
      if (name === 'table_cell' || name === 'table_header') {
        inTable = true
        break
      }
    }
    if (inTable) {
      const moved = ctx
        .get(commandsCtx)
        .call(event.shiftKey ? goToPrevTableCellCommand.key : goToNextTableCellCommand.key)
      if (moved) {
        event.preventDefault()
        return true
      }
    }
  }
  if (!event.metaKey && !event.ctrlKey && !event.altKey && (event.key === 'Home' || event.key === 'End')) {
    const active = view.dom.ownerDocument.activeElement
    if (active && active !== view.dom && active.closest('input, textarea, .cm-editor')) return false
    const { state } = view
    const { selection } = state
    if (selection instanceof NodeSelection && selection.node.isTextblock) {
      const start = selection.from + 1
      const end = selection.to - 1
      const nextSel = event.shiftKey
        ? event.key === 'End'
          ? TextSelection.create(state.doc, start, end)
          : TextSelection.create(state.doc, end, start)
        : TextSelection.create(state.doc, event.key === 'Home' ? start : end)
      view.dispatch(state.tr.setSelection(nextSel).scrollIntoView())
      event.preventDefault()
      return true
    }
    const { $head, anchor } = selection
    if ($head.parent.isTextblock) {
      const targetHead = event.key === 'Home' ? $head.start() : $head.end()
      const targetAnchor = event.shiftKey ? anchor : targetHead
      view.dispatch(
        state.tr.setSelection(TextSelection.create(state.doc, targetAnchor, targetHead)).scrollIntoView(),
      )
      event.preventDefault()
      return true
    }
  }
  return false
}

export function createSilingCrepeBuilder({
  root,
  defaultValue = '',
  placeholderText = '输入 / 插入块，或开始写 Markdown…',
  placeholderMode = 'block',
  ariaLabel = 'Markdown 正文',
  enableImageBlock = true,
  imageBlockOptions = {},
} = {}) {
  const builder = new CrepeBuilder({
    root,
    defaultValue: mdToCrepe(defaultValue || ''),
  })

  builder
    .addFeature(cursor)
    .addFeature(listItem)
    .addFeature(linkTooltip, {
      inputPlaceholder: '粘贴链接地址…',
    })

  if (enableImageBlock) {
    builder.addFeature(imageBlock, {
      blockCaptionPlaceholderText: '添加图片说明…',
      blockUploadPlaceholderText: '或粘贴图片链接…',
      blockConfirmButton: '确认',
      blockUploadButton: '上传图片',
      inlineUploadButton: '上传',
      inlineUploadPlaceholderText: '或粘贴图片链接…',
      ...imageBlockOptions,
    })
  }

  builder
    .addFeature(blockEdit, {
      textGroup: {
        label: '基础块',
        text: { label: '正文 Text' },
        h1: { label: '一级标题 H1' },
        h2: { label: '二级标题 H2' },
        h3: { label: '三级标题 H3' },
        h4: { label: '四级标题 H4' },
        h5: null,
        h6: null,
        quote: { label: '引用 Quote' },
        divider: { label: '分割线 Divider' },
      },
      listGroup: {
        label: '列表',
        bulletList: { label: '无序列表 Bullet' },
        orderedList: { label: '有序列表 Ordered' },
        taskList: { label: '待办清单 Task' },
      },
      advancedGroup: {
        label: '扩展块',
        image: enableImageBlock ? { label: '图片 Image' } : null,
        codeBlock: { label: '代码块 Code' },
        table: { label: '表格 Table' },
        math: { label: '公式块 Math' },
      },
    })
    .addFeature(toolbar, {
      boldLabel: '加粗',
      italicLabel: '斜体',
      strikethroughLabel: '删除线',
      codeLabel: '行内代码',
      latexLabel: '行内公式',
      linkLabel: '链接',
    })
    .addFeature(crepePlaceholder, {
      text: placeholderText,
      mode: placeholderMode,
    })
    .addFeature(table)
    .addFeature(codeMirror, {
      languages: CREPE_CODE_LANGUAGES,
      theme: CREPE_CODE_BLOCK_THEME,
      searchPlaceholder: '搜索语言…',
      copyText: '复制',
      noResultText: '无匹配语言',
    })
    .addFeature(latex, {
      katexOptions: {
        throwOnError: false,
        trust: false,
        maxSize: 20,
      },
    })

  builder.editor.config((ctx) => {
    ctx.update(remarkStringifyOptionsCtx, (prev) => ({
      ...prev,
      bullet: '-',
      emphasis: '*',
      strong: '*',
      fences: true,
      listItemIndent: 'one',
      rule: '-',
    }))
    ctx.update(editorViewOptionsCtx, (prev) => ({
      ...prev,
      attributes: (state) => {
        const existing =
          typeof prev.attributes === 'function' ? prev.attributes(state) : prev.attributes || {}
        return {
          ...existing,
          role: 'textbox',
          'aria-label': ariaLabel,
          spellcheck: 'false',
          autocapitalize: 'off',
        }
      },
    }))
  })

  return builder
}
