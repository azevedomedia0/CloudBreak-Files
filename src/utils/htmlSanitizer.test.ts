// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { filterInlineStyle, isSafeUrl, sanitizeHtml } from './htmlSanitizer';
import { prepareDocumentBodyForOpen } from './contentSafety';

const vectors: Record<string, string> = {
  script: '<script>alert(1)</script>',
  'img onerror': '<img src=x onerror=alert(1)>',
  'javascript tab': '<a href="java\tscript:alert(1)">x</a>',
  'javascript newline': '<a href="java\nscript:alert(1)">x</a>',
  'javascript entity tab': '<a href="java&Tab;script:alert(1)">x</a>',
  'javascript numeric entities': '<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)">x</a>',
  'javascript zero width': '<a href="java\u200bscript:alert(1)">x</a>',
  'data html': '<a href="data:text/html,<script>alert(1)</script>">x</a>',
  'img data svg': '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+">',
  'svg onload': '<svg onload=alert(1)></svg>',
  'svg script': '<svg><script>alert(1)</script></svg>',
  'math mutation': '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
  iframe: '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  form: '<form action="javascript:alert(1)"><button formaction="javascript:alert(1)">x</button></form>',
  'style tag': '<style>@import "https://evil.example/x.css"</style><p>x</p>',
  'style url': '<p style="background:url(https://evil.example/t)">x</p>',
  'style expression': '<p style="width:expression(alert(1))">x</p>',
  'style overlay': '<p style="position:fixed;top:0;left:0;width:100vw;height:100vh">x</p>',
  'class overlay': '<div class="fixed inset-0 z-50">x</div>',
};

function assertInert(output: string) {
  const doc = new DOMParser().parseFromString(`<body>${output}</body>`, 'text/html');
  for (const el of Array.from(doc.querySelectorAll('*'))) {
    expect(['script', 'iframe', 'svg', 'math', 'style', 'form', 'button', 'object', 'embed', 'link', 'meta']).not.toContain(
      el.localName,
    );
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      expect(name.startsWith('on')).toBe(false);
      expect(['class', 'id', 'srcdoc', 'formaction', 'action']).not.toContain(name);
      const value = attr.value.replace(/[\u0000-\u0020]/g, '').toLowerCase();
      if (name === 'href' || name === 'src') expect(value).not.toMatch(/^(javascript|vbscript|data:text)/);
      if (name === 'style') expect(attr.value).not.toMatch(/url\(|expression|position|@import/i);
    }
  }
}

describe('sanitizeHtml (allowlist)', () => {
  for (const [label, input] of Object.entries(vectors)) {
    it(`neutralises ${label}`, () => {
      const first = sanitizeHtml(input);
      assertInert(first.html);
      expect(sanitizeHtml(first.html).html).toBe(first.html);
      assertInert(prepareDocumentBodyForOpen(input, { treatAsHtml: true }).body);
    });
  }

  it('reports attacks as hardened', () => {
    for (const label of ['script', 'img onerror', 'javascript tab', 'iframe', 'svg onload', 'style url']) {
      expect(sanitizeHtml(vectors[label]).hardened).toBe(true);
    }
  });

  it('keeps ordinary document markup', () => {
    const good = [
      '<h1>Title</h1>',
      '<p>Hello <strong>bold</strong> and <em>italic</em></p>',
      '<ul><li>one</li></ul>',
      '<table><tbody><tr><td>1</td></tr></tbody></table>',
      '<p style="color: red; text-align: center">styled</p>',
      '<a href="https://example.com/a">link</a>'.replace('>link', ' rel="noopener noreferrer nofollow">link'),
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="pixel">',
    ];
    for (const html of good) {
      const out = sanitizeHtml(html);
      expect(out.hardened).toBe(false);
      expect(out.html).toBe(html);
    }
  });

  it('adds rel to links and drops target', () => {
    const out = sanitizeHtml('<a href="https://example.com" target="_blank">x</a>').html;
    expect(out).toContain('rel="noopener noreferrer nofollow"');
    expect(out).not.toContain('target=');
  });
});

describe('url and style helpers', () => {
  it('filters obfuscated schemes', () => {
    expect(isSafeUrl('https://a.example/x', 'a')).toBe(true);
    expect(isSafeUrl('#x', 'a')).toBe(true);
    expect(isSafeUrl('javascript:alert(1)', 'a')).toBe(false);
    expect(isSafeUrl(' \tjava\nscript:alert(1)', 'a')).toBe(false);
    expect(isSafeUrl('data:image/png;base64,AAAA', 'a')).toBe(false);
    expect(isSafeUrl('data:image/png;base64,AAAA', 'img')).toBe(true);
    expect(isSafeUrl('data:image/svg+xml;base64,AAAA', 'img')).toBe(false);
  });

  it('keeps only allowlisted safe style declarations', () => {
    expect(filterInlineStyle('color: red; background: url(x)')).toBe('color: red');
    expect(filterInlineStyle('position: fixed')).toBeNull();
    expect(filterInlineStyle('FONT-SIZE: 12px')).toBe('font-size: 12px');
  });
});
