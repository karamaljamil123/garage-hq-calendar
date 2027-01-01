/** Text helpers for speech: cleaning model/markdown text, cutting at sentence ends, building SSML. */

const SENTENCE_END = /[.!?…]+["'”’)\]]*(?=\s|$)/g;

/** Turn arbitrary text (markdown, links, emoji) into something a speaker can read aloud. */
export function toSpeakable(input: string): string {
  let t = String(input ?? '');
  t = t.replace(/```[\s\S]*?```/g, ' (code omitted) ').replace(/```[\s\S]*$/g, ' (code omitted) ');
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  t = t.replace(/https?:\/\/([^\s/)]+)[^\s)]*/gi, (_m, host: string) => `a link to ${host.replace(/^www\./, '')}`);
  t = t.replace(/`([^`]*)`/g, '$1');
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  t = t.replace(/^\s{0,3}>\s?/gm, '');
  t = t.replace(/^\s*[-*+•]\s+/gm, '');
  t = t.replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, '');
  t = t.replace(/\s*\|\s*/g, ', ');
  t = t.replace(/(\*\*|__|~~)(.+?)\1/g, '$2');
  t = t.replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?;:]|$)/g, '$1$2');
  t = t.replace(/[*#_~^]+/g, ' ');
  t = t.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '');
  // A line break without closing punctuation still deserves a pause.
  t = t.replace(/([^\s.!?…:;,])[ \t]*\n+/g, '$1. ');
  t = t.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  t = t.replace(/\s+([.,!?;:])/g, '$1').replace(/^[,;:\s]+/, '');
  return t.replace(/\s+/g, ' ').trim();
}

/**
 * Splits text at the last sentence end. While text is still streaming (`final` false) a sentence
 * only counts once something follows it, so "3." in "3.5" is never mistaken for an ending.
 */
export function completeSentences(text: string, final = false): { done: string; rest: string } {
  let cut = -1;
  for (const m of text.matchAll(SENTENCE_END)) {
    const end = m.index + m[0].length;
    if (final || end < text.length) cut = end;
  }
  if (cut < 0) return { done: '', rest: text };
  return { done: text.slice(0, cut), rest: text.slice(cut) };
}

/** Takes a sentence-aligned chunk of at most ~maxChars from the front of the text. */
export function takeChunk(text: string, maxChars: number): { chunk: string; rest: string } {
  const t = text.trim();
  if (t.length <= maxChars) return { chunk: t, rest: '' };
  let cut = -1;
  for (const m of t.matchAll(SENTENCE_END)) {
    const end = m.index + m[0].length;
    if (end > maxChars) break;
    cut = end;
  }
  if (cut < maxChars * 0.3) {
    // No usable sentence end: fall back to the last word boundary.
    const space = t.lastIndexOf(' ', maxChars);
    cut = space > maxChars * 0.3 ? space : maxChars;
  }
  return { chunk: t.slice(0, cut).trim(), rest: t.slice(cut).trim() };
}

/** First sentence or two, for one-line summaries. */
export function firstSentences(text: string, maxChars: number): string {
  const { chunk, rest } = takeChunk(text, maxChars);
  return rest && !/[.!?…]$/.test(chunk) ? `${chunk}…` : chunk;
}

export function escapeSsml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Alexa rejects speech over 8000 characters; stay well under it after escaping. */
export const MAX_SPEECH_CHARS = 6000;

/** Builds an SSML document from plain-text parts, with a short pause between parts. */
export function ssml(parts: string[]): string {
  const clean = parts.map((p) => p.trim()).filter(Boolean);
  let total = 0;
  const kept: string[] = [];
  for (const part of clean) {
    const room = MAX_SPEECH_CHARS - total;
    if (room <= 40) break;
    const piece = part.length > room ? takeChunk(part, room).chunk : part;
    kept.push(escapeSsml(piece));
    total += piece.length;
  }
  return `<speak>${kept.join(' <break time="350ms"/> ')}</speak>`;
}

/** Plain text of the same parts (for cards, transcripts and "repeat that"). */
export function plain(parts: string[]): string {
  return parts.map((p) => p.trim()).filter(Boolean).join(' ');
}

/** "1 message", "3 notes". */
export function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/**
 * Compiles the patterns these helpers use, for plain text and for text with characters outside
 * Latin-1 (the engine compiles each pattern separately for the two). See `warmCommands`.
 */
export function warmSpeech(): void {
  const samples = [
    'First point: it works. Second, see [the guide](https://example.com/guide) for more?\n- one\n- two',
    'A “quoted” answer — with a dash… and an emoji \u{1F600}.\nNext line',
  ];
  for (let run = 0; run < 2; run++) {
    for (const sample of samples) {
      const spoken = toSpeakable(sample);
      completeSentences(spoken);
      firstSentences(spoken, 20);
      ssml([spoken, takeChunk(spoken, 10).chunk]);
    }
  }
}
