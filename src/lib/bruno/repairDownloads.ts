import type { BrunoInputFile } from './collection'
import { applyBrunoEdit, type BrunoEdit, type BrunoRepairPlan } from './evidence'

export interface BrunoDownloads {
  changed: Array<{ path: string; text: string }>
  failed: Array<{ edit: BrunoEdit; reason: string }>
}

const sameEdit = (a: BrunoEdit, b: BrunoEdit) => a.file === b.file && a.line === b.line && a.key === b.key && a.variable === b.variable

/**
 * Applies the selected edits to the text of each file. Every edit is verified by `applyBrunoEdit` against the text it is
 * given, so an edit whose line no longer matches fails with its reason and leaves the file as it was. A file is returned as
 * changed only when at least one of its edits applied. Edits keep the line count, so later edits in the same file stay valid.
 */
export function buildBrunoDownloads(
  files: readonly BrunoInputFile[],
  plan: BrunoRepairPlan,
  selected: readonly BrunoEdit[]
): BrunoDownloads {
  const texts = new Map(files.map((file) => [file.path, file.text]))
  const applied = new Map<string, BrunoEdit[]>()
  const failures = new Map<string, Array<{ edit: BrunoEdit; reason: string }>>()
  const fail = (edit: BrunoEdit, reason: string) => failures.set(edit.file, [...(failures.get(edit.file) ?? []), { edit, reason }])
  for (const edit of selected) {
    if (!plan.safe.some((planned) => sameEdit(planned, edit))) {
      fail(edit, 'This edit is not part of the repair plan.')
      continue
    }
    const text = texts.get(edit.file)
    if (text === undefined) {
      fail(edit, 'The file is no longer loaded.')
      continue
    }
    const result = applyBrunoEdit(text, edit)
    if (!result.ok) {
      fail(edit, result.reason ?? 'The edit could not be verified.')
      continue
    }
    texts.set(edit.file, result.text)
    applied.set(edit.file, [...(applied.get(edit.file) ?? []), edit])
  }
  // All or nothing per file: one failed edit leaves the whole file unchanged and says so for its other edits.
  const failed: BrunoDownloads['failed'] = []
  for (const [file, list] of failures) {
    failed.push(...list)
    for (const edit of applied.get(file) ?? [])
      failed.push({ edit, reason: 'Another edit in this file failed, so the file was left unchanged.' })
  }
  const changed = files
    .filter((file) => applied.has(file.path) && !failures.has(file.path))
    .map((file) => ({ path: file.path, text: texts.get(file.path) as string }))
  return { changed, failed }
}

const baseNameOf = (path: string) => path.split('/').pop() || path

/** Download names by path: the base name, or the whole path with `__` for slashes when two changed files share a base name. */
export function downloadNames(paths: readonly string[]): Map<string, string> {
  const counts = new Map<string, number>()
  for (const path of paths) counts.set(baseNameOf(path), (counts.get(baseNameOf(path)) ?? 0) + 1)
  return new Map(paths.map((path) => [path, (counts.get(baseNameOf(path)) ?? 0) > 1 ? path.split('/').join('__') : baseNameOf(path)]))
}
