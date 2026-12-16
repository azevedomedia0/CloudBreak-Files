/**
 * XSS corpus for the allowlist HTML sanitizer (src/utils/htmlSanitizer.ts) and the contentSafety wrappers.
 * Run: npx tsx scripts/html-sanitizer-test.mts
 */
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  DOMParser: dom.window.DOMParser,
});

const { sanitizeHtml, filterInlineStyle, isSafeUrl } = await import('../src/utils/htmlSanitizer.ts');
const { prepareDocumentBodyForOpen, sanitizeHtmlForEditor } = await import('../src/utils/contentSafety.ts');

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const FORBIDDEN_ELEMENTS = [
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'meta', 'base',
  'form', 'input', 'button', 'textarea', 'select', 'style', 'svg', 'math', 'template', 'noscript',
  'audio', 'video', 'source', 'image', 'use', 'foreignobject', 'animate', 'set',
];

/** Parse sanitizer output again and fail on anything that could execute or load active content. */
function assertInert(label: string, output: string) {
  const doc = new dom.window.DOMParser().parseFromString(`<body>${output}</body>`, 'text/html');
  for (const el of Array.from(doc.querySelectorAll('*'))) {
    const tag = el.localName.toLowerCase();
    assert(!FORBIDDEN_ELEMENTS.includes(tag), `${label}: forbidden <${tag}> survived: ${output}`);
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      assert(!name.startsWith('on'), `${label}: event handler ${attr.name} survived: ${output}`);
      assert(name !== 'srcdoc' && name !== 'formaction' && name !== 'action', `${label}: ${name} survived: ${output}`);
      assert(name !== 'xlink:href' && name !== 'background' && name !== 'ping', `${label}: ${name} survived: ${output}`);
      const value = attr.value.replace(/[\u0000-\u0020]/g, '').toLowerCase();
      if (name === 'href' || name === 'src') {
        assert(
          !/^(javascript|vbscript|livescript|mocha):/.test(value),
          `${label}: script URL survived in ${name}: ${output}`,
        );
        assert(!/^data:(?!image\/(png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,)/.test(value), `${label}: unsafe data: URL in ${name}: ${output}`);
      }
      if (name === 'style') {
        assert(
          !/url\(|expression|javascript|@import|behavior|binding|\\|position\s*:/i.test(attr.value),
          `${label}: dangerous style survived: ${attr.value}`,
        );
      }
    }
  }
}

const TAB = '\t';
const NL = '\n';
const CR = '\r';

const corpus: Record<string, string> = {
  'plain script': '<script>alert(1)</script>',
  'script with src': '<script src="https://evil.example/x.js"></script>',
  'script in case mix': '<ScRiPt>alert(1)</sCrIpT>',
  'nested script split': '<scr<script>ipt>alert(1)</scr</script>ipt>',
  'img onerror': '<img src=x onerror=alert(1)>',
  'img onerror quoted': '<img src="x" onerror="alert(1)">',
  'img onerror backtick': '<img src=x onerror=`alert(1)`>',
  'img onload slash': '<img/src=x/onerror=alert(1)>',
  'body onload': '<body onload=alert(1)>hi</body>',
  'div onmouseover': '<div onmouseover="alert(1)">hover</div>',
  'details ontoggle': '<details open ontoggle=alert(1)>x</details>',
  'a href javascript': '<a href="javascript:alert(1)">x</a>',
  'a href javascript upper': '<a href="JaVaScRiPt:alert(1)">x</a>',
  'a href javascript tab': `<a href="java${TAB}script:alert(1)">x</a>`,
  'a href javascript newline': `<a href="java${NL}script:alert(1)">x</a>`,
  'a href javascript cr': `<a href="java${CR}script:alert(1)">x</a>`,
  'a href javascript mixed whitespace': `<a href="ja${TAB}va${NL}scr${CR}ipt:alert(1)">x</a>`,
  'a href leading space': '<a href="  javascript:alert(1)">x</a>',
  'a href leading control chars': '<a href="\u0001\u0002javascript:alert(1)">x</a>',
  'a href entity colon': '<a href="javascript&colon;alert(1)">x</a>',
  'a href entity tab': '<a href="java&Tab;script:alert(1)">x</a>',
  'a href entity newline': '<a href="java&NewLine;script:alert(1)">x</a>',
  'a href numeric entities': '<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)">x</a>',
  'a href hex entities': '<a href="&#x6A;&#x61;&#x76;&#x61;&#x73;&#x63;&#x72;&#x69;&#x70;&#x74;&#x3A;alert(1)">x</a>',
  'a href entity no semicolon': '<a href="&#106&#97&#118&#97&#115&#99&#114&#105&#112&#116&#58alert(1)">x</a>',
  'a href zero width': '<a href="java\u200bscript:alert(1)">x</a>',
  'a href soft hyphen': '<a href="java\u00adscript:alert(1)">x</a>',
  'a href vbscript': '<a href="vbscript:msgbox(1)">x</a>',
  'a href data html': '<a href="data:text/html,<script>alert(1)</script>">x</a>',
  'a href data html base64': '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>',
  'a href file': '<a href="file:///etc/passwd">x</a>',
  'a href blob': '<a href="blob:https://x/1">x</a>',
  'img src javascript': '<img src="javascript:alert(1)">',
  'img src data svg': '<img src="data:image/svg+xml,<svg onload=alert(1)>">',
  'img src data svg base64': '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+">',
  'img src data html': '<img src="data:text/html,<script>alert(1)</script>">',
  'iframe': '<iframe src="https://evil.example"></iframe>',
  'iframe srcdoc': '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  'iframe javascript': '<iframe src="javascript:alert(1)"></iframe>',
  'object': '<object data="javascript:alert(1)"></object>',
  'embed': '<embed src="javascript:alert(1)">',
  'applet': '<applet code="x"></applet>',
  'meta refresh': '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">',
  'link stylesheet': '<link rel="stylesheet" href="https://evil.example/x.css">',
  'base href': '<base href="https://evil.example/"><a href="x">x</a>',
  'form action': '<form action="https://evil.example"><input name=a><button>go</button></form>',
  'form javascript action': '<form action="javascript:alert(1)"><input type=submit></form>',
  'button formaction': '<form><button formaction="javascript:alert(1)">x</button></form>',
  'input autofocus onfocus': '<input autofocus onfocus=alert(1)>',
  'textarea': '<textarea autofocus onfocus=alert(1)></textarea>',
  'select': '<select autofocus onfocus=alert(1)><option>1</option></select>',
  'svg onload': '<svg onload=alert(1)></svg>',
  'svg script': '<svg><script>alert(1)</script></svg>',
  'svg a xlink': '<svg><a xlink:href="javascript:alert(1)"><text>x</text></a></svg>',
  'svg animate': '<svg><animate onbegin=alert(1) attributeName=x dur=1s></svg>',
  'svg set href': '<svg><set attributeName="href" to="javascript:alert(1)"/><a><text>x</text></a></svg>',
  'svg use': '<svg><use href="data:image/svg+xml,<svg id=x xmlns=http://www.w3.org/2000/svg><script>alert(1)</script></svg>#x"/></svg>',
  'svg foreignObject': '<svg><foreignObject><iframe src="javascript:alert(1)"></iframe></foreignObject></svg>',
  'svg style': '<svg><style>*{background:url(javascript:alert(1))}</style></svg>',
  'svg image': '<svg><image href="x" onerror="alert(1)"/></svg>',
  'math href': '<math href="javascript:alert(1)">x</math>',
  'math maction': '<math><maction actiontype="statusline#http://evil" xlink:href="javascript:alert(1)">x</maction></math>',
  'math mglyph mutation': '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
  'svg mutation': '<svg></p><style><a id="</style><img src=1 onerror=alert(1)>">',
  'noscript mutation': '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  'template': '<template><script>alert(1)</script></template>',
  'style tag': '<style>@import "https://evil.example/x.css"; body{background:url(https://evil.example/t)}</style><p>x</p>',
  'style tag expression': '<style>p{width:expression(alert(1))}</style><p>x</p>',
  'style attr url': '<p style="background:url(https://evil.example/t)">x</p>',
  'style attr url javascript': '<p style="background:url(javascript:alert(1))">x</p>',
  'style attr url quoted': '<p style="background-image: url(\'https://evil.example/t\')">x</p>',
  'style attr expression': '<p style="width:expression(alert(1))">x</p>',
  'style attr behavior': '<p style="behavior:url(x.htc)">x</p>',
  'style attr moz-binding': '<p style="-moz-binding:url(x.xml#a)">x</p>',
  'style attr import': '<p style="@import url(x)">x</p>',
  'style attr css escape': '<p style="background:\\75rl(https://evil.example)">x</p>',
  'style attr comment trick': '<p style="color:red;/*;*/background:ur/**/l(https://evil.example)">x</p>',
  'style attr fixed overlay': '<p style="position:fixed;top:0;left:0;width:100vw;height:100vh;background:red">x</p>',
  'style attr z-index': '<p style="position:absolute;z-index:99999">x</p>',
  'style attr entity': '<p style="background:&#x75;rl(https://evil.example)">x</p>',
  'class overlay': '<div class="fixed inset-0 z-50 bg-black">x</div>',
  'id clobber': '<img id="attributes" name="cookie" src="x">',
  'meta charset': '<meta charset="utf-7">+ADw-script+AD4-alert(1)+ADw-/script+AD4-',
  'comment script': '<!--><script>alert(1)</script>-->',
  'cdata script': '<![CDATA[<script>alert(1)</script>]]>',
  'xml processing': '<?xml version="1.0"?><script>alert(1)</script>',
  'unclosed tags': '<a href="javascript:alert(1)"><b><i>x',
  'attribute no quotes': '<a href=javascript:alert(1)>x</a>',
  'attribute backtick': '<a href=`javascript:alert(1)`>x</a>',
  'bgsound / background': '<table background="javascript:alert(1)"><tr><td>x</td></tr></table>',
  'ping attribute': '<a href="https://ok.example" ping="https://evil.example">x</a>',
  'target blank opener': '<a href="https://ok.example" target="_blank">x</a>',
  'srcset': '<img srcset="javascript:alert(1) 1x" src="x">',
  'picture source': '<picture><source srcset="x" onerror=alert(1)><img src=x></picture>',
  'video poster': '<video poster="javascript:alert(1)" src="x" onerror="alert(1)"></video>',
  'audio onerror': '<audio src=x onerror=alert(1)></audio>',
  'marquee': '<marquee onstart=alert(1)>x</marquee>',
  'isindex/keygen': '<isindex type=image src=1 onerror=alert(1)>',
  'xss in title attr': '<p title="x" onclick="alert(1)" style="color:red">x</p>',
  'null byte': '<scr\u0000ipt>alert(1)</scr\u0000ipt>',
  'overlong utf8 like': '<a href="jav&#x09;ascript:alert(1)">x</a>',
  'data attr': '<p data-x="1" data-evil="<script>">x</p>',
  'dom clobber form': '<form id="x"><input name="attributes"></form>',
  'contenteditable': '<div contenteditable="true">x</div>',
};

for (const [label, input] of Object.entries(corpus)) {
  const first = sanitizeHtml(input);
  assertInert(label, first.html);
  const second = sanitizeHtml(first.html);
  assertInert(`${label} (second pass)`, second.html);
  assert(second.html === first.html, `${label}: sanitizer is not idempotent: ${first.html} -> ${second.html}`);
  const viaEditor = sanitizeHtmlForEditor(input);
  assertInert(`${label} (editor)`, viaEditor.html);
  const prepared = prepareDocumentBodyForOpen(input, { treatAsHtml: true });
  assertInert(`${label} (open)`, prepared.body);
}

// Attacks must be reported as hardened so the UI can flag them.
for (const label of [
  'plain script', 'img onerror', 'a href javascript tab', 'iframe', 'svg onload', 'style attr url', 'a href data html',
]) {
  assert(sanitizeHtml(corpus[label]).hardened, `${label}: should report hardened`);
}

// The exact bypass from the audit: tab / newline inside the scheme.
{
  const out = sanitizeHtml(`<a href="java${TAB}script:alert(1)">x</a>`).html;
  assert(!/script:/i.test(out.replace(/\s/g, '')), `tab bypass survived: ${out}`);
  assert(out.includes('>x</a>'), 'link text should be kept');
}

// Legitimate document markup survives.
{
  const good = [
    '<h1>Title</h1>',
    '<p>Hello <strong>bold</strong>, <em>italic</em>, <u>underline</u>, <s>gone</s>, <mark>marked</mark>.</p>',
    '<ul><li>one</li><li>two</li></ul><ol><li>a</li></ol>',
    '<blockquote>quote</blockquote><pre><code>let x = 1 &lt; 2;</code></pre><hr>',
    '<table><thead><tr><th>A</th></tr></thead><tbody><tr><td colspan="1">1</td></tr></tbody></table>',
    '<p style="color: red; text-align: center; font-size: 18px">styled</p>',
    '<span style="background-color: rgb(255, 255, 0)">hl</span>',
    '<font face="Georgia" size="4" color="#ff0000">font</font>',
    '<a href="https://example.com/a?b=1#c">link</a>',
    '<a href="mailto:me@example.com">mail</a>',
    '<a href="#section">in page</a>',
    '<a href="relative/path.html">rel</a>',
    '<img src="https://example.com/a.png" alt="a" width="10" height="10">',
    '<img src="data:image/png;base64,iVBORw0KGgo=" alt="pixel" style="max-width: 100%; height: auto; border-radius: 4px">',
    '<p>Tom &amp; Jerry &lt;3</p>',
  ];
  for (const html of good) {
    const out = sanitizeHtml(html);
    assert(!out.hardened, `benign markup flagged as hardened: ${html} -> ${out.html}`);
    const text = (h: string) => new dom.window.DOMParser().parseFromString(h, 'text/html').body.textContent;
    assert(text(out.html) === text(html), `text changed: ${html} -> ${out.html}`);
  }
  const styled = sanitizeHtml('<p style="color: red; text-align: center">x</p>').html;
  assert(/color: red/.test(styled) && /text-align: center/.test(styled), `style dropped: ${styled}`);
  const link = sanitizeHtml('<a href="https://example.com" target="_blank">x</a>').html;
  assert(/rel="noopener noreferrer nofollow"/.test(link), `links need rel: ${link}`);
  assert(!/target=/.test(link), `target should be dropped: ${link}`);
}

// Style filter unit checks.
assert(filterInlineStyle('color: red; background: url(x)') === 'color: red', 'url() declaration must be dropped');
assert(filterInlineStyle('position: fixed') === null, 'position must be dropped');
assert(filterInlineStyle('color: red\\; x') === null, 'escapes must be dropped');
assert(filterInlineStyle('FONT-SIZE: 12px') === 'font-size: 12px', 'property names are normalised');

// URL checks.
assert(isSafeUrl('https://a.example/x', 'a'), 'https should be safe');
assert(isSafeUrl('mailto:a@b.c', 'a'), 'mailto should be safe');
assert(isSafeUrl('#x', 'a'), 'fragment should be safe');
assert(isSafeUrl('docs/readme.html', 'a'), 'relative should be safe');
assert(!isSafeUrl('javascript:alert(1)', 'a'), 'javascript must be unsafe');
assert(!isSafeUrl(` ${TAB}java${NL}script:alert(1)`, 'a'), 'obfuscated javascript must be unsafe');
assert(!isSafeUrl('data:text/html,x', 'a'), 'data html must be unsafe');
assert(!isSafeUrl('data:image/png;base64,AAAA', 'a'), 'data: only for images');
assert(isSafeUrl('data:image/png;base64,AAAA', 'img'), 'data image on img is fine');
assert(!isSafeUrl('data:image/svg+xml;base64,AAAA', 'img'), 'svg data is unsafe');

// Output is stable for the open flow too: no script, risk raised and flagged.
{
  const prepared = prepareDocumentBodyForOpen('<p>Hi</p><img src=x onerror=alert(1)>', { treatAsHtml: true });
  assert(prepared.report.htmlHardened, 'open flow should report hardened');
  assert(prepared.report.flags.includes('html-active-content-stripped'), 'open flow should flag stripped content');
}

console.log(`html-sanitizer-test: ok (${Object.keys(corpus).length} vectors)`);
