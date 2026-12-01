import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { MethodResult } from '@cocoon/protocol';
import { ExternalLink, Loader2, LogIn } from 'lucide-react';
import { qk } from '../api/keys';
import { describeError, rpc } from '../api/rpc';
import { useT } from '../i18n';
import { Button } from './Button';
import { CodeBlock } from './CodeBlock';
import { Dialog } from './Dialog';
import { Callout } from './HelpText';
import { useToast } from './Toast';

/** "Sign in with ChatGPT" for Codex: a device code the user enters at OpenAI; cocoond finishes the sign-in and stores it. */
export function CodexLoginButton({ variant = 'primary', size = 'md' }: { variant?: 'primary' | 'secondary'; size?: 'sm' | 'md' }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} size={size} icon={<LogIn className="size-3.5" />} onClick={() => setOpen(true)}>
        {t('codexLogin.button')}
      </Button>
      {open && <CodexLoginDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function CodexLoginDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const [attempt, setAttempt] = useState(0);
  const [started, setStarted] = useState<MethodResult<'codex_login.start'>>();
  const [status, setStatus] = useState<MethodResult<'codex_login.status'>>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    setStarted(undefined);
    setStatus(undefined);
    setError(undefined);
    rpc('codex_login.start').then(
      (s) => cancelled || (setStarted(s), setStatus({ status: 'pending' })),
      (err) => cancelled || setError(describeError(err)),
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  // Polls while the dialog is open and the sign-in pending; the cleanup stops it on close and on any other status.
  // A failed poll shows its error (e.g. session expired) until the next one succeeds.
  const pending = !!started && status?.status === 'pending';
  useEffect(() => {
    if (!pending || !started) return;
    const timer = setInterval(() => {
      rpc('codex_login.status', { loginId: started.loginId }).then(
        (s) => (setError(undefined), setStatus(s)),
        (err) => setError(describeError(err)),
      );
    }, 3000);
    return () => clearInterval(timer);
  }, [pending, started]);

  useEffect(() => {
    if (status?.status !== 'done') return;
    void qc.invalidateQueries({ queryKey: qk.secrets });
    void qc.invalidateQueries({ queryKey: qk.setup });
    toast.success(t('codexLogin.done'));
    onClose();
  }, [status?.status, qc, toast, t, onClose]);

  const problem = error ?? (status?.status === 'expired' ? t('codexLogin.expired') : status?.status === 'failed' ? (status.message ?? t('codexLogin.failed')) : undefined);

  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={t('codexLogin.title')}
      footer={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          {problem && (
            <Button variant="primary" onClick={() => setAttempt((a) => a + 1)}>
              {t('common.retry')}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4 text-sm text-fg-muted">
        {problem ? (
          <Callout tone="warning">{problem}</Callout>
        ) : !started ? (
          <p className="flex items-center gap-2">
            <Loader2 className="size-4 animate-spin" /> {t('codexLogin.starting')}
          </p>
        ) : (
          <>
            <ol className="list-decimal space-y-3 pl-5">
              <li>
                {t('codexLogin.step1')}{' '}
                <a href={started.verificationUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-accent hover:underline">
                  {started.verificationUrl.replace(/^https:\/\//, '')} <ExternalLink className="size-3.5" />
                </a>
              </li>
              <li className="space-y-2">
                <div>{t('codexLogin.step2')}</div>
                <CodeBlock code={started.userCode} />
              </li>
            </ol>
            <p className="flex items-center gap-2">
              <Loader2 className="size-4 animate-spin" /> {t('codexLogin.waiting')}
            </p>
          </>
        )}
        <p className="text-xs text-fg-subtle">{t('codexLogin.hint')}</p>
      </div>
    </Dialog>
  );
}
