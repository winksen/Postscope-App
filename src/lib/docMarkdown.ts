/**
 * Reads the small part of Markdown that the documents shown on the landing page use: headings, paragraphs, lists and
 * fenced code. It returns data, not HTML, so nothing from a file is ever injected as markup.
 */
export type DocBlock =
  { type: 'paragraph'; text: string } | { type: 'code'; text: string } | { type: 'list'; ordered: boolean; items: string[] }

export interface ParsedDoc {
  title: string | null
  intro: DocBlock[]
  sections: { title: string; blocks: DocBlock[] }[]
}

const LIST_ITEM = /^(-|\d+\.)\s+(.*)$/

export function parseDoc(source: string): ParsedDoc {
  const doc: ParsedDoc = { title: null, intro: [], sections: [] }
  let blocks = doc.intro
  let open: DocBlock | null = null
  let code: string[] | null = null

  for (const line of source.split(/\r?\n/)) {
    if (line.startsWith('```')) {
      if (code) blocks.push({ type: 'code', text: code.join('\n') })
      code = code ? null : []
      open = null
      continue
    }
    if (code) {
      code.push(line)
      continue
    }

    const item = LIST_ITEM.exec(line)
    if (line.startsWith('# ')) {
      doc.title = line.slice(2).trim()
      open = null
    } else if (line.startsWith('## ')) {
      const section = { title: line.slice(3).trim(), blocks: [] }
      doc.sections.push(section)
      blocks = section.blocks
      open = null
    } else if (item) {
      const ordered = item[1] !== '-'
      if (open?.type !== 'list' || open.ordered !== ordered) {
        open = { type: 'list', ordered, items: [] }
        blocks.push(open)
      }
      open.items.push(item[2])
    } else if (!line.trim()) {
      open = null
    } else if (open?.type === 'paragraph') {
      open.text += ` ${line.trim()}`
    } else {
      open = { type: 'paragraph', text: line.trim() }
      blocks.push(open)
    }
  }

  return doc
}
