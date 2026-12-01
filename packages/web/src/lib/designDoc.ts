import { Marked, Renderer } from 'marked';

export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Raw HTML in agent Markdown stays visible text: no <script>, meta refresh or hidden <!-- --> instruction gets through.
// Links open in a new window, which the frame may not do: agent Markdown cannot navigate the frame to a page of its choice.
const markdown = new Marked({
  async: false,
  renderer: {
    html: ({ text }) => escapeHtml(text),
    link(token) {
      return Renderer.prototype.link.call(this, token).replace(/^<a /, '<a target="_blank" ');
    },
  },
});

// Larger Markdown is shown as text: marked runs on the page's main thread.
const MAX_MARKDOWN = 1_000_000;

// Everything but scripts: no network at all, only inline styles and data: URIs.
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'";

const CSS = `:root{color-scheme:light dark;font:14px/1.6 system-ui,sans-serif}body{margin:16px}
pre{overflow:auto;padding:8px 12px;border-radius:6px;background:#8881}code{font:12px/1.5 ui-monospace,monospace}
table{border-collapse:collapse}th,td{border:1px solid #8885;padding:4px 8px}img{max-width:100%}pre.mermaid{background:none}`;

const MERMAID_BOOT = `if (window.mermaid) {
  for (const code of document.querySelectorAll('code.language-mermaid')) {
    const pre = document.createElement('pre');
    pre.className = 'mermaid';
    pre.textContent = code.textContent;
    code.parentElement.replaceWith(pre);
  }
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'default' });
  mermaid.run({ querySelector: 'pre.mermaid', suppressErrors: true });
}`;

/**
 * The srcdoc of a DesignFrame; its CSP comes first. A mockup (html) runs its own inline scripts. Markdown is rendered here
 * and only the bootstrap with this render's nonce and mermaid (`mermaidUrl`, absolute: path-only sources do not match in the
 * frame's opaque origin) may run.
 */
export function designDoc(kind: 'html' | 'markdown', text: string, mermaidUrl: string): string {
  const head = (scripts: string) =>
    `<!doctype html><meta http-equiv="Content-Security-Policy" content="${POLICY}; script-src ${scripts}"><meta name="referrer" content="no-referrer">`;
  if (kind === 'html') return head("'unsafe-inline'") + text;
  let body = `<pre>${escapeHtml(text)}</pre>`;
  try {
    if (text.length <= MAX_MARKDOWN) body = markdown.parse(text) as string;
  } catch {
    // marked throws on very deep nesting: the text stays as it is.
  }
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  const mermaid = body.includes('class="language-mermaid"') ? `<script src="${escapeHtml(mermaidUrl)}"></script><script nonce="${nonce}">${MERMAID_BOOT}</script>` : '';
  return `${head(`'nonce-${nonce}' ${mermaidUrl}`)}<style>${CSS}</style>${body}${mermaid}`;
}
