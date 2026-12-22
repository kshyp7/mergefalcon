/**
 * A tiny OpenAI-compatible server for offline end-to-end tests and demos.
 *
 * It reads the JSON Schema that MergeFalcon puts in the system prompt and answers with a sample
 * object that matches it, so every AI feature can be exercised without a real API key or
 * network access. Nothing leaves the machine.
 *
 *   npx tsx tests/fixtures/mockAiServer.ts 11434
 *   → base URL http://127.0.0.1:11434/v1  (add 127.0.0.1 to AI_ALLOWED_PRIVATE_HOSTS)
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  enum?: unknown[];
  required?: string[];
};

// Optional fixed answers for named fields, for trying a specific path by hand, e.g.
// MOCK_AI_OVERRIDES='{"nextAction":"database_change","suggestedSql":"UPDATE t SET x = 1 WHERE id = 2"}'
const OVERRIDES: Record<string, unknown> = (() => {
  try {
    return JSON.parse(process.env['MOCK_AI_OVERRIDES'] || '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
})();

function sample(schema: Schema | undefined, key = 'value', depth = 0): unknown {
  if (key in OVERRIDES) return OVERRIDES[key];
  if (!schema || depth > 6) return null;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch ((type ?? '').toLowerCase()) {
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(schema.properties ?? {})) out[k] = sample(v, k, depth + 1);
      return out;
    }
    case 'array':
      return [sample(schema.items, key, depth + 1), sample(schema.items, key, depth + 1)];
    case 'integer':
    case 'number':
      return 1;
    case 'boolean':
      return false;
    case 'string':
    default:
      return `Sample ${key.replace(/([A-Z])/g, ' $1').toLowerCase().trim()}`;
  }
}

export function extractSchema(systemPrompt: string): Schema | undefined {
  const marker = systemPrompt.lastIndexOf('JSON Schema');
  if (marker === -1) return undefined;
  const start = systemPrompt.indexOf('{', marker);
  if (start === -1) return undefined;
  try {
    return JSON.parse(systemPrompt.slice(start)) as Schema;
  } catch {
    return undefined;
  }
}

export interface MockAiServer {
  baseUrl: string;
  requests: { model: string; authorization: string | undefined }[];
  close: () => Promise<void>;
}

export async function startMockAiServer(port = 0): Promise<MockAiServer> {
  const requests: MockAiServer['requests'] = [];
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: { model?: string; messages?: { role: string; content: string }[] } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        // fall through with empty body
      }
      requests.push({ model: String(body.model ?? ''), authorization: req.headers.authorization });
      const system = body.messages?.find((m) => m.role === 'system')?.content ?? '';
      const content = JSON.stringify(sample(extractSchema(system) ?? { type: 'object', properties: { ok: { type: 'boolean' } } }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'mock-1',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
  const { port: actual } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${actual}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

const isEntryPoint = process.argv[1] && /mockAiServer\.ts$/.test(process.argv[1]);
if (isEntryPoint) {
  const mock = await startMockAiServer(Number(process.argv[2] || 11434));
  console.log(`Mock AI (OpenAI-compatible) listening at ${mock.baseUrl}`);
}
