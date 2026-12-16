/**
 * Allowlist HTML sanitizer for document content (opened from files, pasted, inserted, saved).
 *
 * Built on DOMPurify with a closed tag and attribute list. Anything not listed is dropped, so new
 * browser features and parser quirks (tab/newline inside `javascript:`, entity-encoded schemes,
 * mutation XSS) fall on the safe side. Inline `style` values are filtered property by property.
 */
import DOMPurify from 'dompurify';

/** Elements the document editor can produce or display. No script, embed, form, SVG or MathML. */
export const ALLOWED_TAGS = [
  'a', 'abbr', 'b', 'bdi', 'bdo', 'blockquote', 'br', 'caption', 'cite', 'code', 'col', 'colgroup',
  'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'font',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark', 'ol', 'p',
  'pre', 'q', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub', 'summary', 'sup',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul', 'var', 'wbr',
];

export const ALLOWED_ATTR = [
  'href', 'src', 'alt', 'title', 'width', 'height', 'colspan', 'rowspan', 'headers', 'scope',
  'align', 'valign', 'dir', 'lang', 'start', 'type', 'reversed', 'span',
  'color', 'face', 'size', 'cite', 'datetime', 'open', 'style', 'rel',
];

/** URL schemes allowed in `href` / `src`. `data:` is only reachable for `<img src>` (see hook). */
const SAFE_URI = /^(?:(?:https?|mailto|tel):|[^:/?#]*(?:[/?#]|$))/i;
const SAFE_IMG_DATA = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/=]+$/i;

const ALLOWED_STYLE_PROPERTIES = new Set([
  'background-color', 'color', 'font-family', 'font-size', 'font-style', 'font-weight',
  'font-variant', 'letter-spacing', 'line-height', 'text-align', 'text-decoration',
  'text-decoration-line', 'text-decoration-color', 'text-decoration-style', 'text-indent',
  'text-transform', 'vertical-align', 'white-space', 'word-spacing', 'word-break',
  'overflow-wrap', 'list-style-type', 'list-style-position', 'direction',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-color',
  'border-style', 'border-width', 'border-collapse', 'border-spacing', 'border-radius',
  'width', 'height', 'max-width', 'min-width', 'max-height', 'min-height',
  'text-shadow', 'caption-side', 'table-layout', 'float', 'clear',
]);

/** A value is rejected if it could load a resource, run script, or hide behind an escape. */
const UNSAFE_STYLE_VALUE = /url\s*\(|image-set|expression\s*\(|javascript:|vbscript:|data:|@import|behaviou?r|-moz-binding|\\|\/\*|[<>{};]/i;

/** Returns the safe subset of an inline style declaration list, or `null` if nothing is left. */
export function filterInlineStyle(style: string): string | null {
  const kept: string[] = [];
  for (const raw of style.split(';')) {
    const colon = raw.indexOf(':');
    if (colon < 1) continue;
    const prop = raw.slice(0, colon).trim().toLowerCase();
    const value = raw.slice(colon + 1).trim();
    if (!value || !ALLOWED_STYLE_PROPERTIES.has(prop)) continue;
    if (UNSAFE_STYLE_VALUE.test(value)) continue;
    kept.push(`${prop}: ${value}`);
  }
  return kept.length ? kept.join('; ') : null;
}

function sameDeclarations(original: string, filtered: string): boolean {
  const norm = (v: string) => v.split(';').map(d => d.trim().toLowerCase().replace(/\s*:\s*/, ':')).filter(Boolean).join(';');
  return norm(original) === norm(filtered);
}

/** Strip characters browsers ignore inside a URL scheme, then test it against the allowlist. */
export function isSafeUrl(value: string, tag: string): boolean {
  // Browsers drop tabs, newlines and leading C0 controls / spaces before reading the scheme.
  const normalized = value.replace(/[\u0000-\u0020\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\ufeff]/g, '');
  if (!normalized) return true;
  if (/^data:/i.test(normalized)) return tag === 'img' && SAFE_IMG_DATA.test(normalized);
  return SAFE_URI.test(normalized);
}

let configured = false;
let styleRewritten = false;
function configure(): void {
  if (configured) return;
  configured = true;

  DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
    const name = data.attrName.toLowerCase();
    if (name === 'style') {
      const original = data.attrValue;
      const filtered = filterInlineStyle(original);
      if (filtered === null) data.keepAttr = false;
      else data.attrValue = filtered;
      if (filtered === null || !sameDeclarations(original, filtered)) styleRewritten = true;
      return;
    }
    if (name === 'href' || name === 'src' || name === 'cite') {
      if (!isSafeUrl(data.attrValue, node.nodeName.toLowerCase())) data.keepAttr = false;
      return;
    }
  });

  DOMPurify.addHook('afterSanitizeAttributes', node => {
    if (node.nodeName.toLowerCase() === 'a' && node.hasAttribute('href')) {
      node.setAttribute('rel', 'noopener noreferrer nofollow');
    }
  });
}

export function isHtmlSanitizerAvailable(): boolean {
  return DOMPurify.isSupported;
}

/**
 * Sanitize an HTML fragment. `hardened` is true when anything was removed or rewritten.
 * Without a DOM the HTML is returned as escaped text (fail closed), never as markup.
 */
export function sanitizeHtml(html: string): { html: string; hardened: boolean } {
  if (!html) return { html: '', hardened: false };
  if (!DOMPurify.isSupported) {
    return { html: escapeHtmlText(html), hardened: true };
  }
  configure();
  styleRewritten = false;
  const clean = DOMPurify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: true,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    FORBID_TAGS: ['style', 'script', 'svg', 'math', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'link', 'meta', 'base', 'template', 'noscript'],
    KEEP_CONTENT: true,
    RETURN_DOM_FRAGMENT: false,
    RETURN_TRUSTED_TYPE: false,
    SANITIZE_DOM: true,
    WHOLE_DOCUMENT: false,
  }) as string;
  // DOMPurify lists the parser's own <html>/<head>/<body> wrappers as removed; they are not content.
  const wrappers = new Set(['BODY', 'HTML', 'HEAD']);
  const removedContent = DOMPurify.removed.some(entry => {
    const el = (entry as { element?: { nodeName?: string } }).element;
    return !(el && el.nodeName && wrappers.has(el.nodeName.toUpperCase()));
  });
  // Active elements before <body> (a leading <script>, <meta>, ...) never reach DOMPurify's walk.
  const headActive = new DOMParser()
    .parseFromString(html, 'text/html')
    .head.querySelector('script, iframe, object, embed, link, meta, base, style, noscript, template') !== null;
  const hardened = removedContent || styleRewritten || headActive;
  return { html: clean, hardened };
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
