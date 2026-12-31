import { describe, expect, it } from 'vitest';
import { explicitAnswer, isEmptyNote, isHardStop, isSkip, modelChoice, parseCommand, warmCommands } from '../src/alexa/commands';

const type = (said: string) => parseCommand(said).type;

describe('voice commands', () => {
  it.each([
    'stop', 'cancel', 'goodbye', 'bye', "that's all", 'never mind', 'nevermind', 'no', 'nope', 'no thanks', "i'm done", 'okay stop', 'stop please', 'nothing else',
  ])('"%s" ends the session', (said) => {
    expect(parseCommand(said)).toEqual({ type: 'stop' });
  });

  it.each(['thanks', 'thank you', 'thanks claude', 'okay thank you', "thanks that's all"])('"%s" ends it politely', (said) => {
    expect(parseCommand(said)).toEqual({ type: 'stop', thanks: true });
  });

  it.each([
    'how do i stop a nosebleed',
    'what does cancel culture mean',
    'no idea what you mean by that',
    'tell me a joke',
    'tell me about the roman empire',
    'remind me to call mum',
    'what is the status of the artemis program',
    'read me a poem',
    'what is new in python three thirteen',
    'i want a sandwich recipe',
    'use of force rules in chess',
    'is it going to rain tomorrow',
    'continue the story about the dragon',
    'help me write a toast',
    'skip rope benefits',
    'can you repeat the alphabet backwards',
    'who sent the first text message',
    // Requests to draft something for somebody else are work for Claude, not notes for other sessions.
    'write a message to my boss saying i will be late',
    'write a note to my landlord about the heating',
    'send a message to john',
    'add a reminder to call mum',
    'write a memo on remote work',
    'write a message',
    'note taking apps for students',
    'remember the alamo',
    'remember that time we went to paris',
    // Wanting something quick or good is not a request to change model.
    'i want the fastest one',
    'i want the quick version',
    'use the quick version',
    'go to the best restaurant near me',
    'would you rather be a cat or a dog',
    'tell me a joke please',
  ])('"%s" is a question for Claude, not a command', (said) => {
    expect(parseCommand(said)).toEqual({ type: 'chat', text: said });
  });

  it.each([
    'read my messages', 'check my messages', 'any messages', 'do i have any new messages', 'messages', "what's new", 'anything new',
    'what are my messages', 'what did claude code say', 'what did i miss', 'play my new messages', 'read them',
  ])('"%s" reads waiting messages', (said) => {
    expect(parseCommand(said)).toEqual({ type: 'read', again: false });
  });

  it.each(['check for messages', 'check for new messages', 'read my messages please', 'could you read my messages please', 'claude read my messages', 'hey claude what\'s new', 'Clawed, any messages'])(
    '"%s" still reads messages when it is wrapped in a name or in politeness',
    (said) => expect(parseCommand(said)).toEqual({ type: 'read', again: false }),
  );

  it('finds other commands behind a name or a polite request', () => {
    expect(type('claude stop')).toBe('stop');
    expect(type('can you stop')).toBe('stop');
    expect(type('okay claude, new conversation')).toBe('new');
    expect(type('could you say that again please')).toBe('repeat');
    expect(type('would you start over')).toBe('new');
    expect(type('claude, use haiku')).toBe('model');
    expect(parseCommand('can you take a note that the door is open')).toEqual({ type: 'note', text: 'The door is open' });
  });

  it('"again" replays messages that were already read out', () => {
    expect(parseCommand('read my messages again')).toEqual({ type: 'read', again: true });
    expect(parseCommand('read them again')).toEqual({ type: 'read', again: true });
  });

  it.each([
    ['take a note buy oat milk', 'Buy oat milk'],
    ['take a note that the deploy is on friday', 'The deploy is on friday'],
    ['leave a message for claude code saying run the migration first', 'For Claude Code: Run the migration first'],
    ['tell claude code to bump the version number', 'For Claude Code: Bump the version number'],
    ['tell clawed code to fix the login bug', 'For Claude Code: Fix the login bug'],
    ['tell cowork to draft the quarterly report', 'For Cowork: Draft the quarterly report'],
    ['tell my claudes that the client moved the deadline', 'The client moved the deadline'],
    ['ask claude code to check the failing tests', 'For Claude Code: Check the failing tests'],
    ['remind claude to update the changelog', 'Update the changelog'],
    ['note to self call the dentist', 'Call the dentist'],
    ['remember that the wifi password changed', 'The wifi password changed'],
    ['make a quick note: the server is db two', 'The server is db two'],
    ['jot down a note call the plumber', 'Call the plumber'],
    ['note buy oat milk', 'Buy oat milk'],
    ['note that the gate code changed', 'The gate code changed'],
    ['remember to renew the domain', 'Renew the domain'],
    ['write a note that the server is down', 'The server is down'],
    ['add a note buy stamps', 'Buy stamps'],
    ['send a message to claude code saying the tests fail', 'For Claude Code: The tests fail'],
    ['save a note for cowork the client wants a call', 'For Cowork: The client wants a call'],
  ])('"%s" becomes a note', (said, text) => {
    expect(parseCommand(said)).toEqual({ type: 'note', text });
  });

  it('a note with no content asks for it', () => {
    expect(parseCommand('take a note')).toEqual({ type: 'note', text: '' });
    expect(parseCommand('leave a message for claude code')).toEqual({ type: 'note', text: '' });
    // Politeness and "of that" are not the note.
    expect(parseCommand('take a note please')).toEqual({ type: 'note', text: '' });
    expect(parseCommand('make a note of that')).toEqual({ type: 'note', text: '' });
    expect(parseCommand('write a note')).toEqual({ type: 'note', text: '' });
    expect(isEmptyNote('please')).toBe(true);
    expect(isEmptyNote('')).toBe(true);
    expect(isEmptyNote('please water the plants')).toBe(false);
  });

  it('takes the words after "my answer is" exactly', () => {
    expect(explicitAnswer('my answer is stop')).toBe('stop');
    expect(explicitAnswer('The answer is forty two')).toBe('forty two');
    expect(explicitAnswer('answer with cancel')).toBe('cancel');
    expect(explicitAnswer('my reply is skip it')).toBe('skip it');
    expect(explicitAnswer('my answer is')).toBeNull();
    expect(explicitAnswer('what is my answer')).toBeNull();
    expect(explicitAnswer('yes go ahead')).toBeNull();
  });

  it('"ask claude ..." and "hey claude ..." address the voice itself', () => {
    expect(parseCommand('ask claude what is the tallest mountain')).toEqual({ type: 'chat', text: 'what is the tallest mountain' });
    expect(parseCommand('hey claude, how far is the moon')).toEqual({ type: 'chat', text: 'how far is the moon' });
    expect(parseCommand('Claude what time zone is Lisbon in')).toEqual({ type: 'chat', text: 'what time zone is Lisbon in' });
    expect(parseCommand('cloud computing explained simply')).toEqual({ type: 'chat', text: 'cloud computing explained simply' });
  });

  it.each(['new conversation', 'start over', 'start a new chat', 'forget that', 'clear the conversation', 'fresh start', 'reset'])(
    '"%s" starts a fresh conversation',
    (said) => expect(type(said)).toBe('new'),
  );

  it.each([
    ['use haiku', 'haiku'], ['switch to sonnet', 'sonnet'], ['use the fast one', 'haiku'], ['switch to the smart model', 'opus'],
    ['use opus please', 'opus'], ['talk to fable', 'fable'], ['use the default model', 'default'], ['use the default', 'default'],
    ['switch to the usual one', 'default'], ['use the fastest model', 'haiku'], ['change the model to sonnet', 'sonnet'],
  ])('"%s" picks a model', (said, choice) => {
    expect(parseCommand(said)).toEqual({ type: 'model', choice });
  });

  it('maps spoken model words', () => {
    expect(modelChoice('Sonnet')).toBe('sonnet');
    expect(modelChoice('the quick one')).toBe('haiku');
    expect(modelChoice('claude opus')).toBe('opus');
    expect(modelChoice('banana')).toBeNull();
  });

  it.each(['continue', 'go on', 'keep going', 'tell me more', 'the rest', 'okay continue', 'are you done yet'])('"%s" continues', (said) =>
    expect(type(said)).toBe('continue'),
  );
  it.each(['repeat that', 'say that again', 'what did you say', 'pardon'])('"%s" repeats', (said) => expect(type(said)).toBe('repeat'));
  it.each(['status', 'bridge status', 'which model are you using', 'are you connected'])('"%s" reports status', (said) => expect(type(said)).toBe('status'));
  it.each(['help', 'what can you do', 'what can i say'])('"%s" gives help', (said) => expect(type(said)).toBe('help'));
  it.each(['skip', 'skip that', 'ask me later', 'not now'])('"%s" skips', (said) => expect(type(said)).toBe('skip'));

  it('tolerates punctuation, capitals and curly quotes from the recogniser', () => {
    expect(type('Stop.')).toBe('stop');
    expect(type('That’s all')).toBe('stop');
    expect(type('READ MY MESSAGES!')).toBe('read');
    expect(parseCommand('')).toEqual({ type: 'chat', text: '' });
  });

  it('separates words that always end the session from a plain "no"', () => {
    for (const said of ['stop', 'cancel', 'goodbye', 'never mind', 'shut up', 'exit']) expect(isHardStop(said)).toBe(true);
    for (const said of ['no', 'nope', 'nothing', 'done', 'no thanks', 'stop the deployment']) expect(isHardStop(said)).toBe(false);
    for (const said of ['claude stop', 'Claude, cancel', 'can you stop please', 'okay claude never mind']) expect(isHardStop(said)).toBe(true);
    expect(isHardStop('my answer is stop')).toBe(false);
    expect(isSkip('skip that')).toBe(true);
    expect(isSkip('claude skip that')).toBe(true);
    expect(isSkip('skip the first step')).toBe(false);
  });

  it('reads capitals the same way, since the patterns themselves are lower case only', () => {
    expect(parseCommand('Take A Note: Buy More Brake Fluid')).toEqual({ type: 'note', text: 'Buy more brake fluid' });
    expect(parseCommand('Tell Claude Code To Run The Tests')).toEqual({ type: 'note', text: 'For Claude Code: Run the tests' });
    expect(parseCommand('USE HAIKU')).toEqual({ type: 'model', choice: 'haiku' });
    expect(parseCommand('New Conversation')).toEqual({ type: 'new' });
    expect(parseCommand('Thank You, Claude')).toEqual({ type: 'stop', thanks: true });
    expect(isHardStop('STOP')).toBe(true);
    expect(isSkip('Not Now')).toBe(true);
    expect(isEmptyNote('PLEASE')).toBe(true);
    expect(explicitAnswer('My Answer Is Stop')).toBe('Stop');
  });

  it('can compile its patterns ahead of time without changing what they match', () => {
    const said = ['stop', 'read my messages again', 'take a note buy milk', 'claude could you use sonnet please', 'what is the capital of france'];
    const before = said.map((words) => parseCommand(words));
    expect(() => warmCommands()).not.toThrow();
    expect(said.map((words) => parseCommand(words))).toEqual(before);
    expect(before.map((command) => command.type)).toEqual(['stop', 'read', 'note', 'model', 'chat']);
  });
});
