/** Direction overrides and isolates can make a name read as something else, so documents for people do not carry them. */
export const stripBidi = (text: string): string => text.replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
