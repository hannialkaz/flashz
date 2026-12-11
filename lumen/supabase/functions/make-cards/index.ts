// Supabase Edge Function: turns notes or a study guide into flashcards using OpenRouter.
// Secrets (Supabase -> Edge Functions -> Secrets):
//   OPENROUTER_API_KEY  required, from openrouter.ai/keys
//   OPENROUTER_MODEL    optional, defaults to DEFAULT_MODEL below
// The key never reaches the browser. Only signed-in Flashz users (guests included) can call this.
import { createClient } from 'npm:@supabase/supabase-js@2.46.2';

const DEFAULT_MODEL = 'anthropic/claude-haiku-5.5';
const MAX_CHARS = 16000; // per request; the app splits longer notes into parts

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const AMOUNT: Record<string, string> = {
  few: 'Only the most important facts. Roughly one card per 150 words of notes.',
  normal: 'All the key facts, terms, dates and ideas. Roughly one card per 60 words of notes.',
  many: 'Be thorough: every fact a test could ask about. Roughly one card per 30 words of notes.',
};

const SYSTEM = `You turn a student's notes or study guide into flashcards for spaced repetition.

Rules:
- One fact per card. Split lists and multi-part ideas into several cards.
- Front: a short, specific question or a term. It must make sense on its own, without the notes (name the topic: "What year did the French Revolution begin?", not "What year did it begin?").
- Back: the answer, as short as possible while still complete. No full sentences when a word or phrase is enough.
- Vocabulary or "term: definition" lists become term on the front, definition on the back.
- Use only what the notes say. Never add facts, dates or examples that are not in the notes. Fix obvious typos.
- Skip things that aren't study material: page numbers, teacher's instructions, exam logistics, headings with no content.
- Write in the same language as the notes.
- Plain text only. You may use **bold** for a key word. No numbering.

Reply with JSON only, in this shape:
{"title": "short deck name for these notes, 2-5 words", "cards": [{"front": "...", "back": "..."}]}`;

const SCHEMA = {
  name: 'flashcards',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'cards'],
    properties: {
      title: { type: 'string' },
      cards: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['front', 'back'],
          properties: { front: { type: 'string' }, back: { type: 'string' } },
        },
      },
    },
  },
};

function parseCards(text: string) {
  let s = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  const j = JSON.parse(s);
  const cards = (Array.isArray(j.cards) ? j.cards : [])
    .map((c: { front?: unknown; back?: unknown }) => ({ front: String(c?.front ?? '').trim(), back: String(c?.back ?? '').trim() }))
    .filter((c: { front: string; back: string }) => c.front && c.back);
  return { title: String(j.title ?? '').trim().slice(0, 80), cards };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return reply({ error: 'Use POST.' }, 405);

  // Only signed-in Flashz users.
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!);
  const { data: who, error: authErr } = await sb.auth.getUser(token);
  if (authErr || !who?.user) return reply({ error: 'Sign in to Flashz to make cards with AI.' }, 401);

  const key = Deno.env.get('OPENROUTER_API_KEY');
  if (!key) return reply({ error: 'AI cards are not set up yet: the OpenRouter key is missing on the server.' }, 503);
  const model = Deno.env.get('OPENROUTER_MODEL') || DEFAULT_MODEL;

  let body: { text?: unknown; amount?: unknown; part?: unknown };
  try { body = await req.json(); } catch { return reply({ error: 'Bad request.' }, 400); }
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) return reply({ error: 'There were no notes to read.' }, 400);
  if (text.length > MAX_CHARS) return reply({ error: `That part is too long (over ${MAX_CHARS} characters).` }, 413);
  const amount = AMOUNT[String(body.amount)] ? String(body.amount) : 'normal';
  const part = typeof body.part === 'string' ? body.part.slice(0, 40) : '';

  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Title': 'Flashz' },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: 8000,
      response_format: { type: 'json_schema', json_schema: SCHEMA },
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: `How many cards: ${AMOUNT[amount]}\n${part ? `(These notes are ${part} of a longer document.)\n` : ''}\nNotes:\n"""\n${text}\n"""` },
      ],
    }),
  }).catch(() => null);

  if (!res) return reply({ error: 'Could not reach OpenRouter. Try again in a moment.' }, 502);
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    console.error('OpenRouter error', res.status, detail.slice(0, 500));
    const msg: Record<number, string> = {
      401: 'The OpenRouter key on the server is wrong or was deleted.',
      402: 'The OpenRouter account is out of credit.',
      403: /limit/i.test(detail) ? 'The OpenRouter key has reached its spending limit. Raise it at openrouter.ai under Keys.' : 'OpenRouter refused these notes. Try different notes or another model.',
      429: 'The AI is busy right now. Wait a minute and try again.',
    };
    return reply({ error: msg[res.status] || `The AI service returned an error (${res.status}). Try again.` }, 502);
  }

  const out = await res.json();
  const content = out?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') return reply({ error: 'The AI sent back an empty answer. Try again.' }, 502);
  try {
    const r = parseCards(content);
    return reply({ ...r, model });
  } catch {
    console.error('Unreadable AI reply', content.slice(0, 500));
    return reply({ error: 'The AI answer could not be read. Try again.' }, 502);
  }
});
