import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
  Zap,
} from 'lucide-react';
import type {
  ActiveAiStatus,
  AiProviderConfig,
  AiProviderType,
} from '../lib/types.ts';

interface SettingsViewProps {
  onActiveAiChange: (active: ActiveAiStatus) => void;
}

const PROVIDER_OPTIONS: {
  id: AiProviderType;
  label: string;
  modelHint: string;
  needsBaseUrl: boolean;
}[] = [
  {
    id: 'openai',
    label: 'OpenAI / ChatGPT',
    modelHint: 'e.g. gpt-4o, gpt-4.1-mini',
    needsBaseUrl: false,
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    modelHint: 'e.g. gemini-2.5-flash, gemini-2.5-pro',
    needsBaseUrl: false,
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    modelHint: 'e.g. claude-sonnet-4-20250514',
    needsBaseUrl: false,
  },
  {
    id: 'openai_compatible',
    label: 'OpenAI-Compatible (Custom URL)',
    modelHint: 'e.g. llama-3.3-70b-versatile, deepseek-chat',
    needsBaseUrl: true,
  },
];

export function SettingsView({ onActiveAiChange }: SettingsViewProps) {
  const [providers, setProviders] = useState<AiProviderConfig[]>([]);
  const [activeAi, setActiveAi] = useState<ActiveAiStatus>({
    configured: false,
    provider: null,
    label: null,
    model: null,
  });
  const [encryptionKeyConfigured, setEncryptionKeyConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Form state (API key stays transient in form memory only and is cleared on save)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [provider, setProvider] = useState<AiProviderType>('openai');
  const [label, setLabel] = useState('');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [isActive, setIsActive] = useState(true);
  const [saving, setSaving] = useState(false);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/ai-settings', { credentials: 'include' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to load AI settings.');
      setProviders(Array.isArray(data.providers) ? data.providers : []);
      const nextActive: ActiveAiStatus = data.active ?? {
        configured: false,
        provider: null,
        label: null,
        model: null,
      };
      setActiveAi(nextActive);
      setEncryptionKeyConfigured(Boolean(data.encryptionKeyConfigured));
      onActiveAiChange(nextActive);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load settings.');
    } finally {
      setLoading(false);
    }
  }, [onActiveAiChange]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const selectedMeta =
    PROVIDER_OPTIONS.find((p) => p.id === provider) ?? PROVIDER_OPTIONS[0];

  const resetForm = () => {
    setEditingId(null);
    setProvider('openai');
    setLabel('');
    setModel('');
    setBaseUrl('');
    setApiKey('');
    setIsActive(providers.length === 0);
  };

  const handleEdit = (cfg: AiProviderConfig) => {
    setEditingId(cfg.id);
    setProvider(cfg.provider);
    setLabel(cfg.label);
    setModel(cfg.model);
    setBaseUrl(cfg.baseUrl);
    setApiKey('');
    setIsActive(cfg.isActive);
    setNotice(null);
    setError(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (!model.trim()) {
      setError('Enter a model name.');
      return;
    }
    if (!editingId && !apiKey.trim()) {
      setError('Enter an API key to save this provider.');
      return;
    }
    if (provider === 'openai_compatible' && !baseUrl.trim()) {
      setError('Enter the API base URL for OpenAI-compatible providers.');
      return;
    }

    setSaving(true);
    try {
      const endpoint = editingId
        ? `/api/ai-settings/${encodeURIComponent(editingId)}`
        : '/api/ai-settings';
      const method = editingId ? 'PUT' : 'POST';
      const res = await fetch(endpoint, {
        method,
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          provider,
          label: label.trim() || selectedMeta.label,
          model: model.trim(),
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim() || undefined,
          isActive,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to save provider.');
      setApiKey('');
      setNotice(
        editingId
          ? 'Provider updated in server database.'
          : 'Provider saved and encrypted in server database.'
      );
      resetForm();
      await loadSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleActivate = async (id: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/ai-settings/${encodeURIComponent(id)}/activate`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not activate provider.');
      setNotice('Active AI provider updated.');
      await loadSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Activation failed.');
    }
  };

  const handleDelete = async (id: string, label: string, isActive: boolean) => {
    if (
      !window.confirm(
        `Delete the AI provider "${label}"? Its encrypted API key is removed from the server.${
          isActive ? '\n\nThis is the ACTIVE provider: AI features stop working until you activate another one.' : ''
        }`
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/ai-settings/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not delete provider.');
      if (editingId === id) resetForm();
      setNotice('Provider removed from server database.');
      await loadSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed.');
    }
  };

  const handleTest = async (id: string) => {
    setTestingId(id);
    setError(null);
    try {
      const res = await fetch(`/api/ai-settings/${encodeURIComponent(id)}/test`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json();
      if (!res.ok) {
        setTestResults((prev) => ({
          ...prev,
          [id]: { ok: false, message: data?.error || 'Connection test failed.' },
        }));
        return;
      }
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: true,
          message: `Connected (${data.latencyMs} ms)`,
        },
      }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: false,
          message: err instanceof Error ? err.message : 'Test request failed.',
        },
      }));
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 border-b border-line pb-6">
        <div>
          <h1 className="text-[clamp(2.4rem,6vw,5rem)]">
            AI Provider Settings
          </h1>
          <p className="mt-5 text-lg text-soft max-w-[58ch]">
            Choose any supported AI provider, enter the model name, and save your API key in the server database. Keys are encrypted at rest and never sent back to the browser.
          </p>
        </div>
        <div className="text-xs text-soft tabular-nums shrink-0">
          {activeAi.configured ? (
            <span>
              Active:{' '}
              <strong className="text-ink">
                {activeAi.label} ({activeAi.model})
              </strong>
            </span>
          ) : (
            <span>Active: Not configured</span>
          )}
        </div>
      </div>

      {!encryptionKeyConfigured && (
        <div className="p-4 bg-panel border border-warn rounded-xl text-xs text-warn flex items-start gap-2.5">
          <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-warn" aria-hidden="true" />
          <div>
            <strong>Server restart note:</strong> Add{' '}
            <code className="font-mono">CONFIG_ENCRYPTION_KEY</code> (16+ characters) to your{' '}
            <code className="font-mono">.env</code> or environment secrets so saved API keys stay decryptable after server restarts. Without it, a temporary in-memory encryption key is used for this session.
          </div>
        </div>
      )}

      {error && (
        <div className="p-3.5 bg-panel border border-bad rounded-2xl text-sm text-bad">
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3.5 bg-raise border border-edge rounded-lg text-sm text-ink">
          {notice}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Form */}
        <form
          onSubmit={(e) => {
            void handleSave(e);
          }}
          className="lg:col-span-5 space-y-5"
        >
          <fieldset className="space-y-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-2xl text-ink flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-act" aria-hidden="true" />
              {editingId ? 'Edit Provider' : 'Add AI Provider'}
            </h2>
            {editingId && (
              <button
                type="button"
                onClick={resetForm}
                className="text-xs text-soft hover:text-ink underline"
              >
                Cancel edit
              </button>
            )}
          </div>

          {!editingId && (
            <div className="rounded-lg border border-edge bg-raise p-3 space-y-1.5">
              <button
                type="button"
                onClick={() => {
                  setProvider('openai_compatible');
                  setLabel('Ollama (this machine)');
                  setBaseUrl('http://localhost:11434/v1');
                  setModel('llama3.1');
                  setApiKey('ollama');
                  setIsActive(true);
                  setError(null);
                  setNotice('Filled in for Ollama. Change the model to one you have pulled (ollama list), then Save and Test.');
                }}
                className="text-xs font-bold text-act hover:underline"
              >
                Use a local model with Ollama (nothing leaves this machine)
              </button>
              <p className="text-xs text-soft">
                Needs Ollama running (ollama serve) and <code className="font-mono">AI_ALLOWED_PRIVATE_HOSTS=localhost</code> in
                your <code className="font-mono">.env</code> (already set if you copied <code className="font-mono">.env.example</code>).
              </p>
            </div>
          )}

          <div>
            <label
              htmlFor="ai-provider"
              className="block text-sm font-bold text-ink mb-2"
            >
              Provider
            </label>
            <select
              id="ai-provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value as AiProviderType)}
              className="field text-base"
            >
              {PROVIDER_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="ai-label"
              className="block text-sm font-bold text-ink mb-2"
            >
              Display Name (optional)
            </label>
            <input
              id="ai-label"
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={selectedMeta.label}
              className="field text-base"
            />
          </div>

          <div>
            <label
              htmlFor="ai-model"
              className="block text-sm font-bold text-ink mb-2"
            >
              Model Name
            </label>
            <input
              id="ai-model"
              type="text"
              required
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={selectedMeta.modelHint}
              className="field text-base font-mono"
            />
          </div>

          {selectedMeta.needsBaseUrl && (
            <div>
              <label
                htmlFor="ai-base-url"
                className="block text-sm font-bold text-ink mb-2"
              >
                API Base URL
              </label>
              <input
                id="ai-base-url"
                type="url"
                required
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="field text-base font-mono"
              />
            </div>
          )}

          <div>
            <label
              htmlFor="ai-api-key"
              className="block text-sm font-bold text-ink mb-2"
            >
              API Key {editingId ? '(leave blank to keep existing key)' : ''}
            </label>
            <input
              id="ai-api-key"
              type="password"
              autoComplete="off"
              required={!editingId}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={editingId ? '••••••••' : 'Paste provider API key'}
              className="field text-base font-mono"
            />
            <p className="mt-1.5 text-xs text-soft">
              Stored encrypted in the backend SQLite database (<code className="font-mono">data/mergefalcon.db</code>). Never written to browser storage.
              {editingId && (
                <>
                  {' '}
                  <strong>Leave empty to keep the saved key.</strong> If you change the provider or base URL you must
                  re-enter the key (so a saved key can never be redirected to a new server).
                </>
              )}
            </p>
          </div>

          <label className="flex items-center gap-2 text-xs text-ink select-none">
            <input
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="rounded border-edge text-act "
            />
            Set as active provider for all AI workflows
          </label>

          <button
            type="submit"
            disabled={saving}
            className="btn w-full text-sm"
          >
            {saving ? (
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            ) : (
              <Plus className="w-4 h-4" aria-hidden="true" />
            )}
            {editingId ? 'Update in Database' : 'Save to Database'}
          </button>
          </fieldset>
        </form>

        {/* Saved providers list */}
        <div className="lg:col-span-7">
          <div className="pb-4 border-b-2 border-line flex items-center justify-between gap-4">
            <h2 className="text-2xl text-ink">
              Saved Providers
            </h2>
            <span className="text-xs text-soft tabular-nums">
              {providers.length} configured
            </span>
          </div>

          {loading ? (
            <div className="p-8 text-sm text-soft flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              Loading saved providers…
            </div>
          ) : providers.length === 0 ? (
            <div className="p-10 text-center">
              <p className="text-sm font-bold text-ink">
                No AI provider configured yet
              </p>
              <p className="mt-1 text-xs text-soft max-w-sm mx-auto">
                Add OpenAI / ChatGPT, Google Gemini, Anthropic Claude, or any OpenAI-compatible API on the left to enable AI reviews, handoffs, conflict suggestions, and playbook optimization.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-line">
              {providers.map((item) => {
                const test = testResults[item.id];
                const providerLabel =
                  PROVIDER_OPTIONS.find((p) => p.id === item.provider)?.label ??
                  item.provider;
                return (
                  <div
                    key={item.id}
                    className={`p-5 space-y-3 ${item.isActive ? 'rounded-2xl bg-panel strand my-3' : ''}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2.5 flex-wrap">
                          <span className="text-sm font-bold text-ink">
                            {item.label}
                          </span>
                          {item.isActive && (
                            <span className="text-xs font-bold text-act">
                              Active
                            </span>
                          )}
                        </div>
                        <div className="mt-1 text-xs text-soft flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span>{providerLabel}</span>
                          <span className="font-mono text-ink">
                            {item.model}
                          </span>
                          <span className="font-mono text-soft">
                            Key: {item.apiKeyMask || 'stored'}
                          </span>
                        </div>
                        {item.baseUrl && (
                          <div className="mt-1 text-xs font-mono text-soft truncate">
                            {item.baseUrl}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-2 shrink-0 flex-wrap">
                        {!item.isActive && (
                          <button
                            type="button"
                            onClick={() => {
                              void handleActivate(item.id);
                            }}
                            className="btn btn-quiet !min-h-9 !px-4 text-xs whitespace-nowrap"
                          >
                            Use Active
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={testingId === item.id}
                          onClick={() => {
                            void handleTest(item.id);
                          }}
                          className="btn btn-quiet !min-h-9 !px-4 text-xs whitespace-nowrap"
                        >
                          {testingId === item.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                          ) : (
                            <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                          Test
                        </button>
                        <>
                        <button
                          type="button"
                          onClick={() => handleEdit(item)}
                          aria-label={`Edit ${item.label}`}
                          className="p-2.5 text-soft hover:text-ink rounded-full hover:bg-raise"
                        >
                          <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void handleDelete(item.id, item.label, item.isActive);
                          }}
                          aria-label={`Delete ${item.label}`}
                          className="p-2.5 text-soft hover:text-bad rounded-full hover:bg-raise"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                        </>
                      </div>
                    </div>

                    {test && (
                      <div
                        className={`text-xs flex items-center gap-1.5 ${
                          test.ok ? 'text-act' : 'text-bad'
                        }`}
                      >
                        {test.ok && (
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        )}
                        <span>{test.message}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
