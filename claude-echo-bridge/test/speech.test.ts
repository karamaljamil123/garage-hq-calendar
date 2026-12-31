import { describe, expect, it } from 'vitest';
import { completeSentences, count, escapeSsml, firstSentences, MAX_SPEECH_CHARS, plain, ssml, takeChunk, toSpeakable, warmSpeech } from '../src/alexa/speech';

describe('making text speakable', () => {
  it('strips markdown, code and links', () => {
    expect(toSpeakable('**Done.** I fixed `cart.ts` and _pushed_ it.')).toBe('Done. I fixed cart.ts and pushed it.');
    expect(toSpeakable('## Summary\n- first thing\n- second thing')).toBe('Summary. first thing. second thing');
    expect(toSpeakable('See [the docs](https://example.com/a/b) for more.')).toBe('See the docs for more.');
    expect(toSpeakable('Details at https://www.example.com/pr/12?x=1 today.')).toBe('Details at a link to example.com today.');
    expect(toSpeakable('Run this:\n```bash\nrm -rf node_modules\n```\nThen retry.')).toBe('Run this: (code omitted). Then retry.');
    expect(toSpeakable('Unfinished ```js\nconst a = 1')).toBe('Unfinished (code omitted)');
  });

  it('drops emoji and control characters, and tidies spacing', () => {
    expect(toSpeakable('All green ✅🎉  now !')).toBe('All green now!');
    expect(toSpeakable('a\u0000b\tc')).toBe('a b c');
    expect(toSpeakable('| Name | Count |\n|---|---|\n| apples | 3 |')).toContain('apples, 3');
    expect(toSpeakable('')).toBe('');
  });

  it('keeps ordinary prose untouched', () => {
    const prose = "It's 3.5 miles away, about a 10-minute drive. Want directions?";
    expect(toSpeakable(prose)).toBe(prose);
    expect(toSpeakable('2 * 3 is 6')).toBe('2 3 is 6');
  });
});

describe('cutting at sentence ends', () => {
  it('only counts a sentence as finished once more text follows it', () => {
    expect(completeSentences('First one. Second one. Third')).toEqual({ done: 'First one. Second one.', rest: ' Third' });
    expect(completeSentences('It is 3.5 miles. Then 2.')).toEqual({ done: 'It is 3.5 miles.', rest: ' Then 2.' });
    expect(completeSentences('No ending yet')).toEqual({ done: '', rest: 'No ending yet' });
    expect(completeSentences('All done.', true)).toEqual({ done: 'All done.', rest: '' });
    expect(completeSentences('He said "go." Then left')).toEqual({ done: 'He said "go."', rest: ' Then left' });
  });

  it('takes sentence-aligned chunks', () => {
    const text = 'One sentence here. Another sentence here. A third sentence here.';
    expect(takeChunk(text, 1000)).toEqual({ chunk: text, rest: '' });
    expect(takeChunk(text, 45)).toEqual({ chunk: 'One sentence here. Another sentence here.', rest: 'A third sentence here.' });
    const noStops = 'word '.repeat(100).trim();
    const cut = takeChunk(noStops, 52);
    expect(cut.chunk.length).toBeLessThanOrEqual(52);
    expect(`${cut.chunk} ${cut.rest}`).toBe(noStops);
    expect(takeChunk('x'.repeat(300), 100).chunk).toHaveLength(100);
  });

  it('summarises with the first sentences', () => {
    expect(firstSentences('Short. And more after that which is long enough to cut.', 20)).toBe('Short.');
    expect(firstSentences('Fits entirely.', 100)).toBe('Fits entirely.');
    expect(firstSentences('one two three four five six seven eight nine ten', 20)).toMatch(/…$/);
  });
});

describe('building speech', () => {
  it('escapes everything that would break SSML', () => {
    expect(escapeSsml(`Tom & Jerry <b> "quoted" it's`)).toBe('Tom &amp; Jerry &lt;b&gt; &quot;quoted&quot; it&apos;s');
    expect(ssml(['A < B & C', 'Next'])).toBe('<speak>A &lt; B &amp; C <break time="350ms"/> Next</speak>');
    expect(ssml(['', '  '])).toBe('<speak></speak>');
  });

  it('never exceeds the length Alexa accepts', () => {
    const long = 'This is a sentence that repeats. '.repeat(400);
    const out = ssml([long, 'Never reached.']);
    expect(out.length).toBeLessThan(8000);
    expect(out.length).toBeGreaterThan(MAX_SPEECH_CHARS * 0.8);
    expect(out).not.toContain('Never reached');
  });

  it('has small helpers', () => {
    expect(plain([' a ', '', 'b'])).toBe('a b');
    expect(count(1, 'message')).toBe('1 message');
    expect(count(0, 'note')).toBe('0 notes');
  });

  it('can compile its patterns ahead of time without changing what they do', () => {
    const text = '**Done** — see [the guide](https://example.com/a) 🙂\n- first\n- second';
    const before = toSpeakable(text);
    expect(() => warmSpeech()).not.toThrow();
    expect(toSpeakable(text)).toBe(before);
    expect(before).toBe('Done — see the guide. first. second');
  });
});
