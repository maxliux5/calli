import { useEffect, useState } from 'react';
import {
  isDefaultDelegateRoot,
  readDispatchDefaults,
  resolveDefaultDelegate,
  type DispatchDefaultsSettings,
} from '../../../daemon/src/dispatch-defaults';
import type { Api, Thread } from '../api';

export interface PersistentDelegateTarget {
  api: Api;
  thread: Thread;
}

/** Loads and updates one root conversation's persistent default-delegate override. */
export function useThreadDefaultDelegate(target: PersistentDelegateTarget | undefined, onError: (message: string) => void) {
  const api = target?.api;
  const thread = target?.thread;
  const threadId = thread?.id;
  const supported = Boolean(api && !api.demo && thread && isDefaultDelegateRoot(thread) && !thread.coordination);
  const [settings, setSettings] = useState<DispatchDefaultsSettings | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setSettings(null);
    if (!api || !threadId || !supported) return;
    void api.dispatchSettings()
      .then((next) => { if (alive) setSettings(readDispatchDefaults(next)); })
      .catch((error) => {
        if (alive) onError(error instanceof Error ? error.message : String(error));
      });
    return () => { alive = false; };
  }, [api, threadId, supported]);

  const active = Boolean(settings && threadId && resolveDefaultDelegate(settings, threadId));
  const overridden = Boolean(settings && threadId && Object.hasOwn(settings.threadDelegateOverrides, threadId));
  const setActive = async (enabled: boolean | null) => {
    if (!api || !threadId || !settings || busy) return;
    const previous = settings;
    const overrides = { ...settings.threadDelegateOverrides };
    if (enabled === null) delete overrides[threadId];
    else overrides[threadId] = enabled;
    const next: DispatchDefaultsSettings = { ...settings, threadDelegateOverrides: overrides };
    setSettings(next);
    setBusy(true);
    try {
      setSettings(readDispatchDefaults(await api.patchDispatchSettings({ threadDefaultDelegate: { threadId, enabled } })));
    } catch (error) {
      setSettings(previous);
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return { supported, loaded: settings !== null, active, overridden, busy, setActive };
}
