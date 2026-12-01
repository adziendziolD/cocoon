import { describe, expect, it } from 'vitest';
import { designDoc } from './designDoc';

const MERMAID = 'https://cocoon.example/assets/mermaid.min-abc123.js';
const csp = (doc: string) => /^<!doctype html><meta http-equiv="Content-Security-Policy" content="([^"]+)"><meta name="referrer" content="no-referrer">/.exec(doc)?.[1];

describe('designDoc', () => {
  it('puts a CSP without network access first and lets a mockup run its inline scripts', () => {
    const doc = designDoc('html', '<!doctype html><script>go()</script>', MERMAID);
    expect(csp(doc)).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'; script-src 'unsafe-inline'");
    expect(doc.endsWith('<!doctype html><script>go()</script>')).toBe(true);
  });

  it('renders Markdown with raw HTML as text and only the nonce bootstrap and mermaid as scripts', () => {
    const doc = designDoc('markdown', '# Design\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(2)>\n\n```mermaid\ngraph TD; A-->B\n```', MERMAID);
    const nonce = /'nonce-([0-9a-f]{32})'/.exec(csp(doc)!)?.[1];
    expect(csp(doc)).toContain(`script-src 'nonce-${nonce}' ${MERMAID}`);
    expect(csp(doc)!.split('script-src')[1]).not.toContain('unsafe-inline');
    expect(doc).toContain('<h1>Design</h1>');
    expect(doc).toContain('&#60;script&#62;alert(1)&#60;/script&#62;');
    expect(doc).not.toContain('<img');
    expect(doc).toContain(`<script src="${MERMAID}"></script><script nonce="${nonce}">`);
    expect(doc.match(/<script/g)).toHaveLength(2);
    // Options without a selector make mermaid.run render nothing (checked in Chrome).
    expect(doc).toContain("mermaid.run({ querySelector: 'pre.mermaid', suppressErrors: true })");
    // A new nonce every render.
    expect(designDoc('markdown', '```mermaid\ngraph TD\n```', MERMAID)).not.toContain(nonce);
  });

  it('makes links open nothing in the frame (no popups allowed), whatever their target', () => {
    const doc = designDoc('markdown', '[x](data:text/html,<script>alert(1)</script>) <https://evil.example>', MERMAID);
    expect(doc.match(/<a /g)).toHaveLength(2);
    expect(doc.match(/<a target="_blank" href=/g)).toHaveLength(2);
  });

  it('loads no script for Markdown without diagrams and survives what marked cannot parse', () => {
    expect(designDoc('markdown', '- [x] done', MERMAID)).not.toContain('<script');
    const deep = designDoc('markdown', '>'.repeat(50_000), MERMAID);
    expect(csp(deep)).toBeDefined();
    // marked overflows the stack here: the text is shown as it is.
    expect(deep).toContain('<pre>&#62;&#62;&#62;');
    expect(deep).not.toContain('<script');
    // Too large to parse on the page's thread: shown as text too.
    expect(designDoc('markdown', `# Big\n${'a'.repeat(1_000_000)}`, MERMAID)).toContain('<pre># Big\naaa');
  });
});
