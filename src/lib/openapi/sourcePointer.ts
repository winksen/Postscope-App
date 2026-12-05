/**
 * Finds the line and column of a JSON pointer inside the original JSON or YAML text, so a reviewer can open the exact
 * location a contract finding refers to. YAML is read line by line (block mappings and sequences, quoted keys, comments);
 * flow style collections are located at the line that holds them, which is the nearest true position. Positions are 1-based.
 */
export interface SourceLocation {
  line: number
  column: number
}

const unescapePointer = (part: string) => part.replace(/~1/g, '/').replace(/~0/g, '~')
export const splitPointer = (pointer: string): string[] =>
  pointer === '' || pointer === '/' ? [] : pointer.slice(1).split('/').map(unescapePointer)

function offsetToLocation(text: string, offset: number): SourceLocation {
  let line = 1
  let last = -1
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1
      last = i
    }
  }
  return { line, column: offset - last }
}

// ---------------------------------------------------------------- JSON

function locateJson(text: string, parts: string[]): SourceLocation | null {
  let index = 0
  const skip = () => {
    while (index < text.length && /\s/.test(text[index])) index += 1
  }
  const readString = (): string => {
    const start = index
    index += 1
    while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1
    index += 1
    try {
      return JSON.parse(text.slice(start, index)) as string
    } catch {
      return text.slice(start + 1, index - 1)
    }
  }
  const skipValue = (): void => {
    skip()
    const char = text[index]
    if (char === '"') {
      readString()
    } else if (char === '{' || char === '[') {
      const close = char === '{' ? '}' : ']'
      index += 1
      skip()
      if (text[index] === close) {
        index += 1
        return
      }
      for (;;) {
        skip()
        if (char === '{') {
          readString()
          skip()
          index += 1
        }
        skipValue()
        skip()
        if (text[index] === ',') {
          index += 1
          continue
        }
        index += 1
        return
      }
    } else {
      while (index < text.length && !/[,\]}\s]/.test(text[index])) index += 1
    }
  }
  const find = (depth: number): number | null => {
    skip()
    if (depth === parts.length) return index
    const char = text[index]
    const want = parts[depth]
    if (char === '{') {
      index += 1
      for (;;) {
        skip()
        if (text[index] === '}' || index >= text.length) return null
        const key = readString()
        skip()
        index += 1
        if (key === want) return find(depth + 1)
        skipValue()
        skip()
        if (text[index] === ',') index += 1
      }
    }
    if (char === '[') {
      index += 1
      let position = 0
      for (;;) {
        skip()
        if (text[index] === ']' || index >= text.length) return null
        if (String(position) === want) return find(depth + 1)
        skipValue()
        position += 1
        skip()
        if (text[index] === ',') index += 1
      }
    }
    return null
  }
  const offset = find(0)
  return offset === null ? null : offsetToLocation(text, offset)
}

// ---------------------------------------------------------------- YAML

interface Frame {
  kind: 'map' | 'seq'
  indent: number
  path: string[]
  /** Next index when this frame is a sequence. */
  next: number
}

function keyOf(raw: string): { key: string; rest: string; width: number } | null {
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(?:\s|$)/.exec(raw)
  if (quoted) {
    const text = quoted[1]
    const key = text[0] === '"' ? (JSON.parse(text) as string) : text.slice(1, -1).replace(/''/g, "'")
    return { key, rest: raw.slice(quoted[0].length), width: quoted[0].length }
  }
  const plain = /^([^\s#'"?:[\]{},&*!|>%@`-][^#]*?|-[^\s#][^#]*?)\s*:(?:\s|$)/.exec(raw)
  if (plain) return { key: plain[1].trim(), rest: raw.slice(plain[0].length), width: plain[0].length }
  return null
}

function locateYaml(text: string, parts: string[]): SourceLocation | null {
  if (parts.length === 0) return { line: 1, column: 1 }
  const same = (path: string[]) => path.length === parts.length && path.every((part, i) => part === parts[i])
  const lines = text.split(/\r?\n/)
  const stack: Frame[] = []
  /** The last key that has no inline value: the container on the next deeper line belongs to it. */
  let pending: { path: string[]; indent: number } | null = null
  let blockScalarIndent = -1
  for (let n = 0; n < lines.length; n += 1) {
    const line = lines[n]
    const trimmed = line.trimStart()
    if (!trimmed || trimmed.startsWith('#') || /^(---|\.\.\.)/.test(line)) continue
    let indent = line.length - trimmed.length
    if (blockScalarIndent >= 0) {
      if (indent > blockScalarIndent) continue
      blockScalarIndent = -1
    }
    let content = trimmed
    while (stack.length && stack[stack.length - 1].indent > indent) stack.pop()
    const isDash = content === '-' || content.startsWith('- ')
    if (stack.length && stack[stack.length - 1].kind === 'seq' && stack[stack.length - 1].indent === indent && !isDash) stack.pop()
    for (;;) {
      if (content === '-' || content.startsWith('- ')) {
        let frame = stack[stack.length - 1]
        if (!frame || frame.kind !== 'seq' || frame.indent !== indent) {
          const base = pending && pending.indent <= indent ? pending.path : frame ? frame.path : []
          frame = { kind: 'seq', indent, path: base, next: 0 }
          stack.push(frame)
        }
        pending = null
        const itemPath = [...frame.path, String(frame.next)]
        frame.next += 1
        if (same(itemPath)) return { line: n + 1, column: indent + 1 }
        const after = content.slice(1)
        const gap = after.length - after.trimStart().length
        content = after.trimStart()
        indent += 1 + gap
        if (!content) {
          pending = { path: itemPath, indent: indent - 1 }
          break
        }
        stack.push({ kind: 'map', indent, path: itemPath, next: 0 })
        continue
      }
      const entry = keyOf(content)
      if (!entry) break
      let frame = stack[stack.length - 1]
      if (!frame || frame.kind !== 'map' || frame.indent !== indent) {
        frame = { kind: 'map', indent, path: pending && pending.indent < indent ? pending.path : frame ? frame.path : [], next: 0 }
        stack.push(frame)
      }
      pending = null
      const path = [...frame.path, entry.key]
      if (same(path)) return { line: n + 1, column: indent + 1 }
      const value = entry.rest.trim()
      if (value === '' || value.startsWith('#')) pending = { path, indent }
      else if (/^[|>]/.test(value)) blockScalarIndent = indent
      else if (
        parts.length > path.length &&
        path.every((part, i) => part === parts[i]) &&
        (value.startsWith('{') || value.startsWith('['))
      ) {
        // The target is inside a flow collection on this line: the line is the nearest position.
        return { line: n + 1, column: indent + entry.width + 1 }
      }
      break
    }
  }
  return null
}

export function locatePointer(text: string, pointer: string, format: 'json' | 'yaml'): SourceLocation | null {
  const parts = splitPointer(pointer)
  return format === 'json' ? locateJson(text, parts) : locateYaml(text, parts)
}
