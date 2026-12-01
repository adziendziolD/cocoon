import { useMemo } from 'react';
import type { AttachmentType } from '@cocoon/protocol';
import { Info } from 'lucide-react';
import mermaidUrl from 'mermaid/dist/mermaid.min.js?url';
import { useT } from '../../i18n';
import { base64ToText } from '../../lib/base64';
import { cn } from '../../lib/cn';
import { designDoc } from '../../lib/designDoc';

/** A file to show (a task attachment or a design of the planning agent): an image as a URL, a mockup or Markdown as text. */
export type ViewFile = { name: string } & ({ kind: 'image'; url: string } | { kind: 'html' | 'markdown'; text: string });

/** The ViewFile of a file's content: base64, or text where it is UTF-8 (as files.read gives it). */
export function viewFile(name: string, type: AttachmentType, content: string, encoding: 'utf8' | 'base64'): ViewFile {
  if (type.startsWith('image/')) return { name, kind: 'image', url: encoding === 'base64' ? `data:${type};base64,${content}` : `data:${type};charset=utf-8,${encodeURIComponent(content)}` };
  return { name, kind: type === 'text/html' ? 'html' : 'markdown', text: encoding === 'base64' ? base64ToText(content) : content };
}

/**
 * Agent-made HTML or Markdown in a sandboxed frame. No allow-same-origin: its scripts cannot reach this page or the token
 * in localStorage. No popups, forms, modals or top navigation. A CSP added to the UI later is inherited by srcdoc frames
 * and must keep allowing their inline scripts and the mermaid asset.
 */
export function DesignFrame({ kind, text, title, className }: { kind: 'html' | 'markdown'; text: string; title: string; className?: string }) {
  const doc = useMemo(() => designDoc(kind, text, new URL(mermaidUrl, location.href).href), [kind, text]);
  return <iframe sandbox="allow-scripts" srcDoc={doc} title={title} className={cn('block w-full rounded-lg border border-line', className)} />;
}

/** Images as <img> (an SVG there runs no script and loads nothing), mockups and Markdown in a DesignFrame. */
export function FileView({ file, className }: { file: ViewFile; className?: string }) {
  const t = useT();
  if (file.kind === 'image') return <img src={file.url} alt={file.name} className="mx-auto max-h-[80vh] max-w-full rounded-lg object-contain" />;
  return (
    <div className="space-y-1.5">
      {file.kind === 'html' && (
        <p className="flex items-start gap-1.5 text-xs text-fg-subtle">
          <Info className="mt-px size-3 shrink-0" /> {t('taskFiles.mockupHint')}
        </p>
      )}
      <DesignFrame kind={file.kind} text={file.text} title={file.name} className={className} />
    </div>
  );
}
