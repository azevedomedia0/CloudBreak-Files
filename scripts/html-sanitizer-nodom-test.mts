/**
 * Without a DOM the sanitizer must fail closed: markup comes back as escaped text, never as HTML.
 * Run: npx tsx scripts/html-sanitizer-nodom-test.mts
 */
import { sanitizeHtml, isHtmlSanitizerAvailable } from '../src/utils/htmlSanitizer.ts';
import { sanitizeHtmlForEditor } from '../src/utils/contentSafety.ts';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

assert(typeof window === 'undefined', 'this test must run without a DOM');
assert(!isHtmlSanitizerAvailable(), 'sanitizer should report unavailable without a DOM');

for (const input of [
  '<script>alert(1)</script>',
  `<a href="java\tscript:alert(1)">x</a>`,
  '<img src=x onerror=alert(1)>',
]) {
  for (const out of [sanitizeHtml(input), sanitizeHtmlForEditor(input)]) {
    assert(!out.html.includes('<'), `markup survived without a DOM: ${out.html}`);
    assert(out.hardened, 'should report hardened');
  }
}
assert(sanitizeHtml('').html === '', 'empty input stays empty');

console.log('html-sanitizer-nodom-test: ok');
