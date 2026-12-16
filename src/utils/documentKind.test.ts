import { describe, expect, it } from 'vitest';
import {
  classifyUploadCategory,
  countWords,
  editorHtmlToPlainText,
  fileExtension,
  plainTextToEditorHtml,
} from './documentKind';

describe('fileExtension', () => {
  it('returns the lower-cased extension', () => {
    expect(fileExtension('Report.PDF')).toBe('pdf');
    expect(fileExtension('archive.tar.gz')).toBe('gz');
  });

  it('ignores directories in the path, both separators', () => {
    expect(fileExtension('/a.b/c/readme')).toBe('');
    expect(fileExtension('C:\\docs.v2\\notes.txt')).toBe('txt');
  });

  it('treats a dotfile name as its own extension key', () => {
    expect(fileExtension('.gitignore')).toBe('gitignore');
  });
});

describe('classifyUploadCategory', () => {
  it('classifies by mime type', () => {
    expect(classifyUploadCategory('x', 'video/mp4')).toBe('video');
    expect(classifyUploadCategory('x', 'image/png')).toBe('photo');
    expect(classifyUploadCategory('x', 'audio/mpeg')).toBe('audio');
  });

  it('falls back to the extension when the mime type is empty', () => {
    expect(classifyUploadCategory('clip.mov', '')).toBe('video');
    expect(classifyUploadCategory('shot.jpg', '')).toBe('photo');
    expect(classifyUploadCategory('bundle.zip', '')).toBe('archive');
  });

  it('opens SVG in the text editor instead of the photo viewer', () => {
    expect(classifyUploadCategory('logo.svg', 'image/svg+xml')).toBe('document');
  });

  it('defaults to document', () => {
    expect(classifyUploadCategory('notes.txt', 'text/plain')).toBe('document');
  });
});

describe('plain text <-> editor HTML', () => {
  it('escapes markup so file text can never become HTML', () => {
    const html = plainTextToEditorHtml('<script>alert(1)</script> & "q"');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp;');
  });

  it('round-trips text including blank lines', () => {
    for (const text of ['hello', 'a\nb\nc', 'a\n\nb', '<b>&</b>', "it's \"quoted\""]) {
      expect(editorHtmlToPlainText(plainTextToEditorHtml(text))).toBe(text);
    }
  });

  it('normalises CRLF line endings', () => {
    expect(editorHtmlToPlainText(plainTextToEditorHtml('a\r\nb'))).toBe('a\nb');
  });
});

describe('countWords', () => {
  it('counts whitespace-separated words', () => {
    expect(countWords('one two  three\nfour')).toBe(4);
    expect(countWords('')).toBe(0);
  });
});
