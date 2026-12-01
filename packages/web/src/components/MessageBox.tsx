import { useState } from 'react';
import { Info, MessageSquare, Send } from 'lucide-react';
import { rpc } from '../api/rpc';
import { useAction } from '../api/useAction';
import { useT } from '../i18n';
import { cn } from '../lib/cn';
import { Button } from './Button';
import { Card, CardBody, CardHeader } from './Card';
import { Checkbox, Textarea } from './Field';

/** Sends text to an agent (agent.send_input: unlike typing into its terminal, this counts as a new turn for the status). */
export function MessageBox({ agentId }: { agentId: string }) {
  const t = useT();
  const [text, setText] = useState('');
  const [submit, setSubmit] = useState(true);
  const send = useAction((v: { text: string; submit: boolean }) => rpc('agent.send_input', { agentId, ...v }), {
    success: t('agentDetail.msg.sent'),
    error: t('agentDetail.msg.failed'),
    onSuccess: () => setText(''),
  });
  const go = () => text.trim() && send.mutate({ text, submit });
  return (
    <Card>
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            <MessageSquare className="size-4 text-fg-muted" /> {t('agentDetail.msg.title')}
          </span>
        }
      />
      <CardBody className="space-y-3">
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={4}
          placeholder={t('agentDetail.msg.placeholder')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              go();
            }
          }}
        />
        <div className="flex items-center justify-between gap-2">
          <Checkbox checked={submit} onChange={setSubmit} label={t('agentDetail.msg.pressEnter')} />
          <Button variant="primary" size="sm" icon={<Send className="size-3.5" />} disabled={!text.trim()} loading={send.isPending} onClick={go}>
            {t('agentDetail.msg.send')}
          </Button>
        </div>
        <p className={cn('flex items-start gap-1.5 text-xs text-fg-subtle')}>
          <Info className="mt-px size-3 shrink-0" /> {t('agentDetail.msg.hint')}
        </p>
      </CardBody>
    </Card>
  );
}
