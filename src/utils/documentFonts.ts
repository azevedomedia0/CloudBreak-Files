export const SYSTEM_FONTS = [
  { family: 'Georgia', stack: 'Georgia, "Iowan Old Style", Palatino, serif' },
  { family: 'Arial', stack: 'Arial, Helvetica, sans-serif' },
  { family: 'Times New Roman', stack: '"Times New Roman", Times, serif' },
  { family: 'Courier New', stack: '"Courier New", Courier, monospace' },
  { family: 'system-ui', stack: 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif' },
] as const;

/** Fonts shipped with the app (see `src/fonts.ts` and `components/document-editor/editorFonts.ts`). */
export const BUNDLED_FONT_FAMILIES: readonly string[] = [
  'Inter',
  'JetBrains Mono',
  'Lora',
  'Merriweather',
  'Newsreader',
  'Open Sans',
  'Playfair Display',
  'Plus Jakarta Sans',
  'Roboto',
  'Source Serif 4',
];

export const DEFAULT_DOC_FONT = 'Georgia';

export function fontStackFor(family: string): string {
  const system = SYSTEM_FONTS.find(item => item.family.toLowerCase() === family.toLowerCase());
  if (system) return system.stack;
  const quoted = /[^a-zA-Z0-9-]/.test(family) ? `"${family}"` : family;
  return `${quoted}, sans-serif`;
}

export function normalizeFontFamily(value: string): string {
  const primary = value.replace(/['"]/g, '').split(',')[0]?.trim() ?? '';
  if (!primary) return DEFAULT_DOC_FONT;

  const system = SYSTEM_FONTS.find(item => item.family.toLowerCase() === primary.toLowerCase());
  if (system) return system.family;

  const bundled = BUNDLED_FONT_FAMILIES.find(name => name.toLowerCase() === primary.toLowerCase());
  return bundled ?? primary;
}

export function filterBundledFonts(query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...BUNDLED_FONT_FAMILIES];
  return BUNDLED_FONT_FAMILIES.filter(family => family.toLowerCase().includes(needle));
}
