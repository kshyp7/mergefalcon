import { GoogleGenAI } from '@google/genai';
import {
  getActiveAiProviderInternal,
  type AiProviderType,
  type InternalAiProviderConfig,
} from './appStore.ts';
import { pinnedFetch, resolveAllowedHost } from './netGuard.ts';

function extractJsonObject(raw: string | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) {
    throw new Error('AI returned an empty response. Please try again.');
  }
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  const candidate =
    start !== -1 && end > start ? cleaned.slice(start, end + 1) : cleaned;
  try {
    return JSON.parse(candidate) as Record<string, unknown>;
  } catch {
    throw new Error('The AI reply was not valid JSON. Run it again, or try another model.');
  }
}

/**
 * Syntax check plus a resolved-IP SSRF check (netGuard.ts). Private hosts such as a local
 * Ollama server must be listed in AI_ALLOWED_PRIVATE_HOSTS.
 */
export async function assertAiBaseUrlAllowed(urlStr: string): Promise<string> {
  return (await resolveAiBaseUrl(urlStr)).base;
}

/** Like assertAiBaseUrlAllowed, but also returns the checked IP to pin the request to. */
export async function resolveAiBaseUrl(urlStr: string): Promise<{ base: string; address: string }> {
  const base = validateCustomBaseUrl(urlStr);
  if (!base) return { base, address: '' };
  const { address } = await resolveAllowedHost(new URL(base).hostname, {
    allowlistEnv: 'AI_ALLOWED_PRIVATE_HOSTS',
    purpose: 'AI base URL',
  });
  return { base, address };
}

export function validateCustomBaseUrl(urlStr: string): string {
  const trimmed = urlStr.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    const err = new Error('Base URL must be a valid URL (e.g., https://api.openai.com/v1).') as Error & {
      status?: number;
    };
    err.status = 400;
    throw err;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    const err = new Error('Base URL must use https:// or http://.') as Error & {
      status?: number;
    };
    err.status = 400;
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error('Base URL must not contain credentials.') as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  return parsed.toString().replace(/\/+$/, '');
}

const CUT_OFF_MESSAGE = 'The AI reply was cut off at the model\'s output limit. The file is too long for this model: use one with a larger output limit, or resolve it by hand.';

function getEffectiveProvider(): InternalAiProviderConfig {
  const active = getActiveAiProviderInternal();
  if (active && active.apiKey && active.model) {
    return active;
  }
  const err = new Error(
    'No AI provider is configured yet. Open Settings and add an AI provider, model name, and API key.'
  ) as Error & { status?: number };
  err.status = 428;
  throw err;
}

export function getActiveAiStatus(): {
  configured: boolean;
  provider: AiProviderType | null;
  label: string | null;
  model: string | null;
} {
  try {
    const active = getActiveAiProviderInternal();
    if (!active || !active.apiKey || !active.model) {
      return { configured: false, provider: null, label: null, model: null };
    }
    return {
      configured: true,
      provider: active.provider,
      label: active.label,
      model: active.model,
    };
  } catch {
    return { configured: false, provider: null, label: null, model: null };
  }
}

async function callOpenAiCompatible(
  cfg: InternalAiProviderConfig,
  systemInstruction: string,
  userPrompt: string,
  schema: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const custom = cfg.provider === 'openai' ? null : await resolveAiBaseUrl(cfg.baseUrl);
  const base = custom ? custom.base : 'https://api.openai.com/v1';
  if (!base) {
    const err = new Error('Base URL is required for OpenAI-compatible providers.') as Error & {
      status?: number;
    };
    err.status = 400;
    throw err;
  }

  const schemaPrompt = `${systemInstruction}\n\nReturn ONLY a valid JSON object matching this JSON Schema (no markdown fences, no prose):\n${JSON.stringify(schema)}`;

  const requestInit = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      messages: [
        { role: 'system', content: schemaPrompt },
        { role: 'user', content: userPrompt },
      ],
      response_format: { type: 'json_object' },
      temperature: 0.2,
    }),
  };
  // Custom base URLs connect to the IP that passed the SSRF check (no DNS-rebinding window).
  // Neither path follows redirects: a 30x could bounce the request (and the API key) elsewhere.
  const res = custom
    ? await pinnedFetch(`${base}/chat/completions`, requestInit, custom.address)
    : await fetch(`${base}/chat/completions`, { ...requestInit, redirect: 'error' });

  const data = (await res.json().catch(() => ({}))) as {
    choices?: { message?: { content?: string }; finish_reason?: string }[];
    error?: { message?: string };
  };

  if (!res.ok) {
    const err = new Error(
      data?.error?.message || `AI provider returned HTTP ${res.status}.`
    ) as Error & { status?: number };
    // Never pass the provider's 401/403/429 through: the browser would read them as
    // "your MergeFalcon session ended / your role is not allowed / slow down".
    err.status = res.status === 400 || res.status === 404 || res.status === 413 ? 400 : 502;
    if (res.status === 401 || res.status === 403) err.message = `The AI provider rejected the API key (HTTP ${res.status}). Check the key in Settings. ${err.message}`;
    if (res.status === 429) err.message = `The AI provider is rate limiting or out of quota (HTTP 429). ${err.message}`;
    throw err;
  }

  if (data.choices?.[0]?.finish_reason === 'length') throw new Error(CUT_OFF_MESSAGE);
  const content = data.choices?.[0]?.message?.content;
  return extractJsonObject(content);
}

const CLAUDE_MAX_TOKENS = 32_000;

/** Reads a streamed Claude reply. Streaming keeps long replies from hitting a connection timeout. */
async function readClaudeStream(res: Response): Promise<{ text: string; stopReason: string | null }> {
  let text = '';
  let stopReason: string | null = null;
  let buffer = '';
  const decoder = new TextDecoder();
  const readLine = (line: string) => {
    if (!line.startsWith('data:')) return;
    const event = JSON.parse(line.slice(5)) as { type?: string; delta?: { type?: string; text?: string; stop_reason?: string }; error?: { message?: string } };
    if (event.type === 'error') throw Object.assign(new Error(event.error?.message || 'The Anthropic API stopped mid-reply.'), { status: 502 });
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') text += event.delta.text ?? '';
    if (event.type === 'message_delta') stopReason = event.delta?.stop_reason ?? stopReason;
  };
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    lines.forEach(readLine);
  }
  readLine(buffer);
  if (!stopReason) throw Object.assign(new Error('The connection to the Anthropic API closed before the reply was complete. Run it again.'), { status: 502 });
  return { text, stopReason };
}

async function callAnthropic(
  cfg: InternalAiProviderConfig,
  systemInstruction: string,
  userPrompt: string,
  schema: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const schemaPrompt = `${systemInstruction}\n\nReturn ONLY a valid JSON object matching this JSON Schema (no markdown fences, no extra prose):\n${JSON.stringify(schema)}`;

  const send = (maxTokens: number) => fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': cfg.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: maxTokens,
      stream: true,
      system: schemaPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    }),
  });

  type ErrorBody = { error?: { message?: string } };
  let res = await send(CLAUDE_MAX_TOKENS);
  let data: ErrorBody = res.ok ? {} : ((await res.json().catch(() => ({}))) as ErrorBody);
  // Older models allow less and say how much: "max_tokens: 32000 > 8192, which is the maximum allowed…"
  const allowed = res.status === 400 ? Number(data.error?.message?.match(/max_tokens: \d+ > (\d+)/)?.[1] ?? 0) : 0;
  if (allowed > 0) {
    res = await send(allowed);
    data = res.ok ? {} : ((await res.json().catch(() => ({}))) as ErrorBody);
  }

  if (!res.ok) {
    const err = new Error(
      data?.error?.message || `Anthropic API returned HTTP ${res.status}.`
    ) as Error & { status?: number };
    // Never pass the provider's 401/403/429 through: the browser would read them as
    // "your MergeFalcon session ended / your role is not allowed / slow down".
    err.status = res.status === 400 || res.status === 404 || res.status === 413 ? 400 : 502;
    if (res.status === 401 || res.status === 403) err.message = `The AI provider rejected the API key (HTTP ${res.status}). Check the key in Settings. ${err.message}`;
    if (res.status === 429) err.message = `The AI provider is rate limiting or out of quota (HTTP 429). ${err.message}`;
    throw err;
  }

  const { text, stopReason } = await readClaudeStream(res);
  if (stopReason === 'max_tokens') throw new Error(CUT_OFF_MESSAGE);
  return extractJsonObject(text);
}

async function callGemini(
  cfg: InternalAiProviderConfig,
  systemInstruction: string,
  userPrompt: string,
  schema: Record<string, unknown>,
  thinkingLevel: 'low' | 'medium' = 'low'
): Promise<Record<string, unknown>> {
  const ai = new GoogleGenAI({
    apiKey: cfg.apiKey,
    httpOptions: { headers: { 'User-Agent': 'mergefalcon' } },
  });

  // Use interactions API for Gemini 3+/helium, generateContent for standard user-entered models like gemini-2.5-flash
  const modelName = cfg.model.trim();
  if (modelName === 'gemini-helium' || modelName.startsWith('gemini-3')) {
    const interaction = await ai.interactions.create({
      model: modelName,
      input: userPrompt,
      system_instruction: systemInstruction,
      store: false,
      generation_config: { thinking_level: thinkingLevel },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema,
      },
    });
    return extractJsonObject(interaction.output_text);
  }

  const response = await ai.models.generateContent({
    model: modelName,
    contents: userPrompt,
    config: {
      systemInstruction: `${systemInstruction}\n\nReturn ONLY a valid JSON object matching this JSON Schema:\n${JSON.stringify(schema)}`,
      responseMimeType: 'application/json',
    },
  });
  if (response.candidates?.[0]?.finishReason === 'MAX_TOKENS') throw new Error(CUT_OFF_MESSAGE);
  return extractJsonObject(response.text);
}

export async function runStructuredAiWithConfig(
  cfg: InternalAiProviderConfig,
  systemInstruction: string,
  userPrompt: string,
  schema: Record<string, unknown>,
  thinkingLevel: 'low' | 'medium' = 'low'
): Promise<Record<string, unknown>> {
  switch (cfg.provider) {
    case 'gemini':
      return callGemini(cfg, systemInstruction, userPrompt, schema, thinkingLevel);
    case 'openai':
    case 'openai_compatible':
      return callOpenAiCompatible(cfg, systemInstruction, userPrompt, schema);
    case 'anthropic':
      return callAnthropic(cfg, systemInstruction, userPrompt, schema);
    default: {
      const err = new Error(`Unsupported AI provider: ${String(cfg.provider)}`) as Error & {
        status?: number;
      };
      err.status = 400;
      throw err;
    }
  }
}

export async function runDynamicStructuredAi(
  systemInstruction: string,
  userPrompt: string,
  schema: Record<string, unknown>,
  thinkingLevel: 'low' | 'medium' = 'low'
): Promise<Record<string, unknown>> {
  const cfg = getEffectiveProvider();
  return runStructuredAiWithConfig(
    cfg,
    systemInstruction,
    userPrompt,
    schema,
    thinkingLevel
  );
}
