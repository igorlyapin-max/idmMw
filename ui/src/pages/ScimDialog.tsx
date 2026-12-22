import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Eye, EyeOff, KeyRound, X } from 'lucide-react';
import {
  ApiError,
  scimAccess,
  type ScimSettings,
  type TargetSystem,
} from '../api/client';

type ScimDraft = Partial<Pick<ScimSettings, 'enabled' | 'readOnly' | 'allowed'>>;

function CopyField({
  label,
  value,
  secret = false,
}: {
  label: string;
  value: string;
  secret?: boolean;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (!revealed) return;
    const timeout = window.setTimeout(() => setRevealed(false), 15000);
    return () => window.clearTimeout(timeout);
  }, [revealed]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState('copied');
    } catch {
      setState('failed');
    }
  }
  return (
    <div>
      <div className="scim-field">
        <label>
          {label}
          {secret ? (
            <input
              className="mono"
              readOnly
              value={value}
              autoComplete="off"
              type={revealed ? 'text' : 'password'}
              onFocus={(event) => event.target.select()}
            />
          ) : (
            <output className="mono">{value}</output>
          )}
        </label>
        {secret && (
          <button
            className="button"
            aria-label={revealed ? 'Hide password' : 'Show password'}
            title={revealed ? 'Hide password' : 'Show password for 15 seconds'}
            onClick={() => setRevealed(!revealed)}
          >
            {revealed ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        )}
        <button
          className="button"
          onClick={copy}
          aria-label={'Copy ' + label}
          title={'Copy ' + label}
        >
          {state === 'copied' ? <Check size={16} /> : <Copy size={16} />}
        </button>
      </div>
      {state === 'failed' && <span role="alert">Clipboard unavailable</span>}
    </div>
  );
}

export function ScimDialog({
  target,
  canWrite,
  close,
}: {
  target: TargetSystem;
  canWrite: boolean;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [current, setCurrent] = useState<ScimSettings>();
  const [draft, setDraft] = useState<ScimDraft>({});
  const settings = current && { ...current, ...draft };
  const dirty = current && settings && (
    current.enabled !== settings.enabled ||
    current.readOnly !== settings.readOnly ||
    (!settings.readOnly && (
      current.allowed.length !== settings.allowed.length ||
      settings.allowed.some((op) => !current.allowed.includes(op))
    ))
  );
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    let active = true;
    scimAccess(target.id)
      .get()
      .then((data) => {
        if (active) setCurrent(data);
      })
      .catch((err: Error) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
      node.close();
    };
  }, [target.id]);

  function change(update: ScimDraft) {
    setSaved(false);
    setDraft({ ...draft, ...update });
  }

  async function selectScope(scope: string) {
    if (
      (dirty || password) &&
      !window.confirm('Switch server group? Unsaved changes and any password shown once will be lost.')
    ) return;
    setBusy(true);
    setError('');
    try {
      setCurrent(await scimAccess(target.id, scope).get());
      setPassword('');
      setSaved(false);
      setDraft({});
    } catch {
      setError('Cannot load directory');
    } finally {
      setBusy(false);
    }
  }
  async function submit(action: 'save' | 'rotate' | 'reconcile') {
    if (!current || !settings || busy || !canWrite) return;
    if (action === 'reconcile' && dirty) return;
    if (
      action === 'rotate' &&
      settings.hasKey &&
      !window.confirm(
        'Replace the SCIM password now? Existing credentials will stop working.',
      )
    )
      return;
    setError('');
    setSaved(false);
    setBusy(true);
    const api = scimAccess(target.id, settings.scope);
    try {
      if (action === 'reconcile') {
        if (
          !settings.pending ||
          !window.confirm(
            settings.pending.startsWith('linux:uid-review:')
              ? 'Remove old UID-only SCIM links after verification? Linux accounts are not deleted. Resync these users in IDM.'
              : 'Confirm that the operation was checked in the target system. Resume SCIM writes?',
          )
        ) return;
        setCurrent(await api.reconcile(settings.pending));
        setDraft({});
      } else if (action === 'rotate') {
        setPassword('');
        const { password, revision, directoryRevision } = await api.rotate(current);
        setCurrent({ ...current, hasKey: true, revision, directoryRevision });
        setPassword(password);
      } else {
        setCurrent(await api.save(settings));
        setDraft({});
        setSaved(true);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setPassword('');
        setDraft({});
        setCurrent(undefined);
        try {
          setCurrent(await api.get());
          setError(
            'SCIM settings changed. Latest settings reloaded. Review and reapply your changes.',
          );
        } catch {
          setError(
            'SCIM settings changed. Reload failed. Reopen this dialog to try again.',
          );
        }
      } else {
        setError(err instanceof Error ? err.message : 'SCIM update failed');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      className="modal-panel scim-dialog"
      ref={dialog}
      aria-labelledby="scim-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="section-title-row">
        <h2 id="scim-title">SCIM v2: {target.name}</h2>
        <button
          className="button"
          onClick={close}
          disabled={busy}
          title="Close"
          aria-label="Close"
        >
          <X size={16} />
        </button>
      </div>
      {!settings && !error && <span>Loading...</span>}
      {settings && (
        <>
          {!target.enabled && <span role="status">Target system disabled</span>}
          {settings.fleet && (
            <label>
              Server Group
              <select
                value={settings.scope}
                disabled={busy}
                onChange={(event) => void selectScope(event.target.value)}
              >
                <option value="">Select Server Group</option>
                {settings.scopes.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.code}
                    {s.enabled ? '' : ' (disabled)'}
                  </option>
                ))}
              </select>
            </label>
          )}
          {settings.blocked && <span role="status">{settings.blocked}</span>}
          {settings.pending && (
            <div role="alert">
              {settings.pending.startsWith('linux:uid-review:') ? (
                <p>Directory paused. Verify Linux accounts before removing UID-only SCIM links. Resync affected users in IDM after confirmation.</p>
              ) : (
                <p>Writes paused: {settings.pending}</p>
              )}
              {canWrite && (
                <button
                  className="button"
                  disabled={busy || dirty}
                  onClick={() => void submit('reconcile')}
                >
                  Confirm reconciliation
                </button>
              )}
              {dirty && <p>Save or undo changes before reconciliation.</p>}
            </div>
          )}
          {(!settings.blocked || settings.hasKey) && (
            <>
              {settings.baseUrl ? (
                <CopyField label="Base URL" value={settings.baseUrl} />
              ) : (
                <span role="alert">
                  SCIM requires admin authentication and SCIM_PUBLIC_ORIGIN.
                </span>
              )}
              <CopyField label="User" value={settings.username} />
              {password && (
                <CopyField
                  label="Password (shown once)"
                  value={password}
                  secret
                />
              )}
              {canWrite && (
                <div>
                  <button
                    className="button"
                    disabled={busy || !!settings.blocked || !settings.baseUrl}
                    onClick={() => void submit('rotate')}
                  >
                    <KeyRound size={14} />{' '}
                    {settings.hasKey ? 'Rotate password' : 'Generate password'}
                  </button>
                </div>
              )}
              <div className="scim-options">
                <label>
                  <input
                    type="checkbox"
                    checked={settings.enabled}
                    disabled={
                      !canWrite ||
                      busy ||
                      (!settings.enabled &&
                        (!settings.hasKey || !settings.baseUrl))
                    }
                    onChange={(e) => change({ enabled: e.target.checked })}
                  />
                  SCIM enabled
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={settings.readOnly}
                    disabled={!canWrite || busy || !settings.writable}
                    onChange={(e) => change({ readOnly: e.target.checked })}
                  />
                  Read only
                </label>
              </div>
            </>
          )}
          {!settings.blocked && (
            <fieldset className="scim-rights">
              <legend>Directory access</legend>
              <div>Read: {settings.groups ? 'Users, Groups' : 'Users'}</div>
              {settings.capabilities.map(
                ({ operation, available, reason, status }) => (
                  <label key={operation} title={reason || operation}>
                    <input
                      type="checkbox"
                      checked={
                        !settings.readOnly &&
                        settings.allowed.includes(operation)
                      }
                      disabled={
                        !available || !canWrite || busy || settings.readOnly
                      }
                      onChange={(e) => {
                        change({
                          allowed: e.target.checked
                            ? [...settings.allowed, operation]
                            : settings.allowed.filter((o) => o !== operation),
                        });
                      }}
                    />
                    <span>{operation}</span>
                    <small>
                      {reason ||
                        (operation.endsWith('.delete')
                          ? 'Physical deletion'
                          : operation === 'user.resetPassword'
                            ? 'Request reset by email'
                            : status === 'extension'
                              ? 'Database extension'
                              : '')}
                    </small>
                  </label>
                ),
              )}
            </fieldset>
          )}
        </>
      )}
      {error && <span role="alert">{error}</span>}
      {canWrite && settings && (
        <div className="actions">
          {saved && <span role="status">Saved</span>}
          <button
            className="button primary"
            disabled={
              busy ||
              !settings.hasKey ||
              (!settings.readOnly && !settings.allowed.length)
            }
            onClick={() => void submit('save')}
          >
            Save
          </button>
        </div>
      )}
    </dialog>
  );
}
