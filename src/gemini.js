import { setTimeout as delay } from 'node:timers/promises';
import { decisions, isObject, parse, reasons, stringify } from './domain.js';
import { operators, validateCompiled } from './rules.js';

const baseUrl = 'https://generativelanguage.googleapis.com/v1beta/models';
export const defaultModel = 'gemini-3.1-flash-lite';

const plainValue = [
  { type: 'string' },
  { type: 'integer' },
  { type: 'boolean' },
  { type: 'null' },
];

const instructions = {
  anyOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'fact', 'op'],
      properties: {
        kind: { type: 'string', enum: ['compare'] },
        fact: { type: 'string' },
        op: { type: 'string', enum: [...operators] },
        value: { anyOf: [...plainValue, { type: 'array', items: { anyOf: plainValue } }] },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'arity'],
      properties: {
        kind: { type: 'string', enum: ['all', 'any'] },
        arity: { type: 'integer', minimum: 0 },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: { kind: { type: 'string', enum: ['not'] } },
    },
  ],
};

const rulesSchema = {
  type: 'object',
  required: ['rules'],
  additionalProperties: false,
  properties: {
    rules: {
      type: 'array',
      items: {
        type: 'object',
        required: ['condition', 'then', 'stop'],
        additionalProperties: false,
        properties: {
          condition: { type: 'array', minItems: 1, items: instructions },
          then: {
            type: 'object',
            required: ['decision', 'reason', 'freeze'],
            additionalProperties: false,
            properties: {
              decision: { type: 'string', enum: decisions },
              reason: { type: 'string', enum: reasons },
              freeze: { type: 'boolean' },
            },
          },
          stop: { type: 'boolean' },
        },
      },
    },
  },
};

function ruleFromInstructions(rule) {
  if (!isObject(rule) || !Array.isArray(rule.condition)) {
    throw new Error('Gemini returned a rule without condition instructions');
  }
  const stack = [];
  for (const instruction of rule.condition) {
    if (!isObject(instruction)) throw new Error('Invalid condition instruction');
    const { kind, ...arguments_ } = instruction;
    if (kind === 'compare') {
      if (!Object.hasOwn(arguments_, 'fact') || !Object.hasOwn(arguments_, 'op')) {
        throw new Error('Invalid condition comparison');
      }
      stack.push(arguments_);
    } else if (kind === 'not') {
      if (!stack.length || Object.keys(arguments_).length) throw new Error('Invalid condition negation');
      stack.push({ not: stack.pop() });
    } else if (kind === 'all' || kind === 'any') {
      const { arity } = arguments_;
      if (!Number.isSafeInteger(arity) || arity < 0 || arity > stack.length ||
          Object.keys(arguments_).length !== 1) {
        throw new Error('Invalid condition group');
      }
      stack.push({ [kind]: stack.splice(stack.length - arity, arity) });
    } else {
      throw new Error('Unknown condition instruction');
    }
  }
  if (stack.length !== 1) throw new Error('Condition instructions must produce exactly one rule');
  return validateCompiled({ when: stack[0], then: rule.then, stop: rule.stop });
}

function responseText(response) {
  const candidate = response.candidates?.[0];
  const text = candidate?.content?.parts?.filter(part => part.thought !== true)
    .map(part => typeof part.text === 'string' ? part.text : '').join('');

  if (candidate?.finishReason !== 'STOP' || !text?.trim()) {
    const reason = candidate?.finishReason ?? response.promptFeedback?.blockReason;
    const context = typeof reason === 'string' && /^[A-Z_]+$/.test(reason) ? ' (' + reason + ')' : '';
    throw new Error('Gemini returned an empty or incomplete rule translation' + context);
  }

  return text;
}

function createRequest({ apiKey, model, timeout, invoke = fetch }) {
  const endpoint = baseUrl + '/' + encodeURIComponent(model.replace(/^models\//, '')) + ':generateContent';

  return async body => {
    if (!apiKey) throw new Error('GEMINI_API_KEY is required to call Gemini');
    const signal = AbortSignal.timeout(timeout);
    const request = {
      method: 'POST',
      redirect: 'error',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      signal,
      body: stringify(body),
    };

    let response = await invoke(endpoint, request);
    if ([502, 503, 504].includes(response.status)) {
      await response.body?.cancel();
      // Both attempts share the original deadline so a retry cannot hold up the session.
      await delay(250 + Math.floor(Math.random() * 150), undefined, { signal });
      response = await invoke(endpoint, request);
    }

    if (!response.ok) throw new Error('Gemini HTTP ' + response.status);
    return responseText(await response.json());
  };
}

export function createGemini({ systemPrompt, ...options }) {
  const request = createRequest(options);
  return async texts => {
    const text = await request({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: stringify(texts) }] }],
      generationConfig: {
        maxOutputTokens: Math.min(16_000, 1024 + 800 * texts.length),
        responseMimeType: 'application/json',
        responseJsonSchema: rulesSchema,
      },
    });
    let result;
    try {
      result = parse(text);
    } catch {
      throw new Error('Gemini returned invalid JSON');
    }
    if (!Array.isArray(result?.rules) || result.rules.length !== texts.length) {
      throw new Error('Gemini returned the wrong rule count');
    }
    return result.rules.map(ruleFromInstructions);
  };
}

export async function probeGemini(options) {
  await createRequest(options)({
    contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }],
  });
}
