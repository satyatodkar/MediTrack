// "Ask AI" about a medicine, answered by Google Gemini inside the app.
// The API key is NOT stored in the source code: it is added at build time from the
// GEMINI_API_KEY GitHub secret (or a local .env.local file) as VITE_GEMINI_API_KEY.
const API_KEY = String(import.meta.env?.VITE_GEMINI_API_KEY || '').trim();
// Tried in order; the "-latest" aliases follow Google's current Flash models.
const MODELS = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest'];
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const CACHE_KEY = 'meditrack_ai_cache_v1';
const CACHE_DAYS = 7;
const MAX_CACHE = 40;
const TIMEOUT_MS = 35000;

const SYSTEM_INSTRUCTION = [
  "You are MediTrack's medicine information helper for patients and families in India.",
  'Give general, educational information in simple English that an elderly person can understand.',
  'Rules:',
  '- Never recommend, calculate or change a personal dose, and never tell someone to stop a prescribed medicine.',
  '- Never say a medicine is safe for this particular person.',
  '- If the question suggests an emergency (overdose, chest pain, trouble breathing, fainting, severe allergic reaction, swelling of face or throat), first tell them to call 108 or 112 or go to the nearest hospital immediately.',
  "- If you don't recognise the medicine name, say so and suggest checking the spelling on the strip or asking a pharmacist. Do not guess.",
  '- Keep the answer under 220 words. Use short headings and bullet points.',
  '- End with one line reminding them to confirm with their doctor or pharmacist.'
].join('\n');

export class AiError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function aiAvailable() { return API_KEY.length > 20; }

export function buildPrompt(medicine, question) {
  const name = String(medicine || '').trim();
  const q = String(question || '').trim();
  if (q) return `Medicine: ${name}\nQuestion: ${q}`;
  return `Medicine: ${name}\nGive a short overview with these headings: What it is used for, How it is usually taken, Common side effects, Serious side effects (get medical help), Who should be careful, Interactions to know.`;
}

function loadCache() { try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || {}; } catch { return {}; } }
function saveCache(cache) {
  const entries = Object.entries(cache).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CACHE);
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(entries))); } catch { /* storage full */ }
}
const cacheKey = prompt => prompt.toLowerCase().replace(/\s+/g, ' ').trim();

function errorFor(status, data) {
  const reason = JSON.stringify(data || {});
  if (status === 400 && /API_KEY_INVALID|API key not valid/i.test(reason)) return new AiError('bad-key', "The AI key in this app isn't valid. Ask the app owner to update the GEMINI_API_KEY secret and rebuild.");
  if (status === 403) return new AiError('bad-key', 'The AI key in this app is not allowed to use Gemini. Check the key in Google AI Studio.');
  if (status === 429) return new AiError('quota', 'The free AI limit has been reached for now. Please try again in a minute, or later today.');
  if (status >= 500) return new AiError('busy', 'Gemini is busy right now. Please try again in a moment.');
  return new AiError('failed', `The AI could not answer (error ${status}). Please try again.`);
}

// Returns { text, cached }. Throws AiError with a friendly message.
export async function askAI(medicine, question, { signal } = {}) {
  if (!aiAvailable()) throw new AiError('not-configured', "AI answers inside the app aren't set up in this build. Use \"Open in Gemini\" instead.");
  if (!String(medicine || '').trim()) throw new AiError('no-medicine', 'Enter a medicine name first.');
  if (!navigator.onLine) throw new AiError('offline', 'No internet connection. Connect to the internet and try again.');

  const prompt = buildPrompt(medicine, question);
  const key = cacheKey(prompt);
  const cache = loadCache();
  const hit = cache[key];
  if (hit && Date.now() - hit.at < CACHE_DAYS * 86400000) return { text: hit.text, cached: true };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), TIMEOUT_MS);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  let lastError = new AiError('no-model', 'The AI service is not available right now. Please try again later.');
  try {
    for (const model of MODELS) {
      let response;
      try {
        response = await fetch(`${ENDPOINT}/${model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': API_KEY },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.3, maxOutputTokens: 2048 }
          }),
          signal: controller.signal
        });
      } catch (error) {
        if (signal?.aborted) throw new AiError('cancelled', 'Cancelled.');
        if (controller.signal.aborted) throw new AiError('timeout', 'The AI took too long to answer. Please try again.');
        throw new AiError('offline', 'Could not reach the AI service. Check your internet connection and try again.');
      }
      const data = await response.json().catch(() => ({}));
      // Model not available for this key/region, or overloaded: try the next one.
      if (response.status === 404 || response.status === 503) { lastError = errorFor(response.status, data); continue; }
      if (!response.ok) throw errorFor(response.status, data);
      const candidate = data.candidates?.[0];
      const text = (candidate?.content?.parts || []).map(part => part.text || '').join('').trim();
      if (!text) {
        if (data.promptFeedback?.blockReason || candidate?.finishReason === 'SAFETY') {
          throw new AiError('blocked', "The AI couldn't answer this question. Try asking it differently, or ask your pharmacist.");
        }
        lastError = new AiError('empty', 'The AI returned an empty answer. Please try again.');
        continue;
      }
      cache[key] = { text, at: Date.now() };
      saveCache(cache);
      return { text, cached: false };
    }
    throw lastError;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Turns the AI's simple Markdown into safe HTML (everything is escaped first).
export function renderAnswer(markdown) {
  const escape = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inline = s => escape(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, '$1<em>$2</em>');
  const out = [];
  let list = false;
  const closeList = () => { if (list) { out.push('</ul>'); list = false; } };
  for (const raw of String(markdown).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { closeList(); continue; }
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (heading) { closeList(); out.push(`<h4>${inline(heading[1])}</h4>`); }
    else if (bullet) { if (!list) { out.push('<ul>'); list = true; } out.push(`<li>${inline(bullet[1])}</li>`); }
    else if (/^\*\*[^*]+\*\*:?$/.test(line)) { closeList(); out.push(`<h4>${inline(line.replace(/^\*\*|\*\*:?$/g, ''))}</h4>`); }
    else { closeList(); out.push(`<p>${inline(line)}</p>`); }
  }
  closeList();
  return out.join('');
}
