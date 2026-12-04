// js-yaml 4 ships no type declarations. Only what PostScope uses is declared.
declare module 'js-yaml' {
  export interface LoadOptions {
    schema?: unknown
    json?: boolean
    filename?: string
  }
  export const CORE_SCHEMA: unknown
  export class YAMLException extends Error {
    reason: string
    mark?: { line: number; column: number }
  }
  export function load(input: string, options?: LoadOptions): unknown
}
