import { describe, expect, it } from 'vitest';
import { explicitAnswer, isEmptyNote, isHardStop, isSkip, isUnsure, modelChoice, namesModel, parseCommand, warmCommands } from '../src/alexa/commands';

const type = (said: string) => parseCommand(said).type;
/** A note command; one that names a Claude also carries that Claude's label. */
const note = (text: string, label = /^For (?:Claude Code|Cowork): /.exec(text)?.[0]) => ({ type: 'note', text, ...(label ? { label } : {}) });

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
    'write a note',
    'write a reminder',
    'write a note that the server is down',
    'write a note that i can put in a birthday card',
    'send a note thanking my neighbour for the cake',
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
    expect(parseCommand(said)).toMatchObject({ type: 'read', again: false });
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
    expect(type('hey claude please can you read my messages')).toBe('read');
    expect(type('okay read my messages')).toBe('read');
    expect(type('um start over')).toBe('new');
    expect(type('read my messages claude')).toBe('read');
    expect(type('read my messages now')).toBe('read');
    expect(type('ask claude to read my messages')).toBe('read');
    expect(type("i'd like to start over")).toBe('new');
    expect(type('i want to use opus')).toBe('model');
    expect(type("let's start again")).toBe('new');
    expect(type('can we start over')).toBe('new');
    expect(parseCommand('i want to leave a note')).toEqual({ type: 'note', text: '' });
  });

  it('leaves a request alone when only its wrapping makes it look like a command', () => {
    // "Can you help me" opens a conversation; "help" asks what the skill can do.
    for (const said of ['can you help', 'can you help me', 'could you help me please', 'i want you to help me', 'ask claude to help']) {
      expect(type(said)).toBe('chat');
    }
    for (const said of ['well done', 'oh no', 'so stop', 'and then what happened', 'no cloud', 'i want help']) {
      expect(['chat', 'stop']).toContain(type(said));
    }
    expect(type('well done')).toBe('chat');
    expect(type('oh no')).toBe('chat');
  });

  it('"again" replays messages that were already read out', () => {
    expect(parseCommand('read my messages again')).toEqual({ type: 'read', again: true });
    expect(parseCommand('read them again')).toMatchObject({ type: 'read', again: true });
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
    ['add a note that the server is down', 'The server is down'],
    ['add a note buy stamps', 'Buy stamps'],
    ['send a message to claude code saying the tests fail', 'For Claude Code: The tests fail'],
    ['save a note for cowork the client wants a call', 'For Cowork: The client wants a call'],
  ])('"%s" becomes a note', (said, text) => {
    expect(parseCommand(said)).toEqual(note(text));
  });

  it('a note with no content asks for it', () => {
    expect(parseCommand('take a note')).toEqual({ type: 'note', text: '' });
    // The Claude it names is remembered for when the words arrive.
    expect(parseCommand('leave a message for claude code')).toEqual({ type: 'note', text: '', label: 'For Claude Code: ' });
    expect(parseCommand('i have a message for cowork')).toEqual({ type: 'note', text: '', label: 'For Cowork: ' });
    // Politeness and "of that" are not the note.
    expect(parseCommand('take a note please')).toEqual({ type: 'note', text: '' });
    expect(parseCommand('make a note of that')).toEqual({ type: 'note', text: '' });
    expect(parseCommand('add a note')).toEqual({ type: 'note', text: '' });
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
    expect(parseCommand('ask claude to tell me a joke')).toEqual({ type: 'chat', text: 'tell me a joke' });
    expect(parseCommand('ask claude to what extent is that true')).toEqual({ type: 'chat', text: 'to what extent is that true' });
    expect(parseCommand('ask claude to read my messages')).toEqual({ type: 'read', again: false });
    expect(parseCommand('hey claude, how far is the moon')).toEqual({ type: 'chat', text: 'how far is the moon' });
    expect(parseCommand('Claude, what time zone is Lisbon in')).toEqual({ type: 'chat', text: 'what time zone is Lisbon in' });
    expect(parseCommand('cloud computing explained simply')).toEqual({ type: 'chat', text: 'cloud computing explained simply' });
  });

  it.each([
    'claude code is slow today',
    'Claude Monet who was he',
    'hey claude code keeps crashing what should i check',
    'okay cloud storage what is it',
    'ask claude opus or sonnet which is cheaper',
  ])('keeps a name that "%s" is about', (said) => {
    expect(parseCommand(said)).toEqual({ type: 'chat', text: said });
  });

  it.each(['new conversation', 'start over', 'start a new chat', 'forget everything', 'clear the conversation', 'fresh start', 'reset'])(
    '"%s" starts a fresh conversation',
    (said) => expect(type(said)).toBe('new'),
  );

  it.each([
    ['use haiku', 'haiku'], ['switch to sonnet', 'sonnet'], ['use the fast one', 'haiku'], ['switch to the smart model', 'opus'],
    ['use opus please', 'opus'], ['talk to fable', 'fable'], ['use the default model', 'default'], ['use the default', 'default'],
    ['switch to the usual one', 'default'], ['use the fastest model', 'haiku'], ['change the model to sonnet', 'sonnet'],
  ])('"%s" picks a model', (said, choice) => {
    expect(parseCommand(said)).toMatchObject({ type: 'model', choice });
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
    expect(parseCommand('Take A Note: Buy More Brake Fluid')).toEqual(note('Buy More Brake Fluid'));
    expect(parseCommand('Tell Claude Code To Run The Tests')).toEqual(note('For Claude Code: Run The Tests'));
    expect(parseCommand('USE HAIKU')).toEqual({ type: 'model', choice: 'haiku' });
    expect(parseCommand('New Conversation')).toEqual({ type: 'new' });
    expect(parseCommand('Thank You, Claude')).toEqual({ type: 'stop', thanks: true });
    expect(isHardStop('STOP')).toBe(true);
    expect(isSkip('Not Now')).toBe(true);
    expect(isEmptyNote('PLEASE')).toBe(true);
    expect(explicitAnswer('My Answer Is Stop')).toBe('Stop');
  });

  it.each([
    // Asking the voice to write something for somebody is work for Claude, however it is put.
    'write a message asking my landlord to fix the heating',
    'write me a message i can send to my landlord',
    'can you write me a message asking for a refund',
    'could you write a note thanking the team',
    'write a message to my assistant saying i will be late',
    'send a message to my agent saying i accept the offer',
    'a message to my assistant saying call the client',
    'tell my assistant to book a table for two',
    'tell the agent i want a refund',
    'let my agent know i am late',
    'ask the cloud provider about pricing',
    'tell the cloud team the outage is over',
    'remember that restaurant we talked about',
    'remember that joke you told me',
    'write a note buy stamps',
    'draft a note to the neighbours about the party',
    // Follow-ups in a conversation, not commands.
    'what did he say',
    'what did she say',
    'what did they say about the merger',
    'what did it say',
    'read it',
    'say it',
    'forget it',
    'forget that',
    'clear that',
    'what model is that',
    'what are my options',
    'options',
    'any news',
    'change the subject',
    'note the difference between a virus and a bacterium',
    "remember that song by coldplay what's it called",
    'remember this conversation next time',
    'put that down',
    'write down the steps',
  ])('"%s" goes to Claude', (said) => {
    expect(type(said)).toBe(said === 'write down the steps' ? 'note' : 'chat');
  });

  it.each([
    ['write this down', ''],
    ['jot this down', ''],
    ['take this down', ''],
    ['note this down', ''],
    ['new note', ''],
    ['take a note claude', ''],
    ['leave claude code a note', ''],
    ['write a message to claude code', ''],
    ['write down buy stamps', 'Buy stamps'],
    ['jot down call the plumber', 'Call the plumber'],
    ['note down buy milk', 'Buy milk'],
    ['note this down the gate code changed', 'The gate code changed'],
    ['write down a note call the plumber', 'Call the plumber'],
    ['note for claude code run the tests', 'For Claude Code: Run the tests'],
    ['message for cowork the client moved the meeting', 'For Cowork: The client moved the meeting'],
    ['send claude code a note the tests fail', 'For Claude Code: The tests fail'],
    ['write a message to claude code saying the build is red', 'For Claude Code: The build is red'],
    ['leave cowork a message saying call the client', 'For Cowork: Call the client'],
    ['remember this the gate code is four five two one', 'The gate code is four five two one'],
  ])('"%s" is a note', (said, text) => {
    expect(parseCommand(said)).toEqual(text ? note(text) : expect.objectContaining({ type: 'note', text: '' }));
  });

  it('keeps a note as it was said: decimals, symbols and capitals', () => {
    expect(parseCommand('take a note the budget is 3.5 million')).toEqual(note('The budget is 3.5 million'));
    expect(parseCommand('Take a note: bump to v2.0.1, then tag it.')).toEqual(note('Bump to v2.0.1, then tag it.'));
    expect(parseCommand('note that parking was $5 (cash only)')).toEqual(note('Parking was $5 (cash only)'));
    expect(parseCommand('tell Claude Code to ship PR #12 at 5:30 p.m.')).toEqual(note('For Claude Code: Ship PR #12 at 5:30 p.m.'));
    expect(parseCommand('remember that the Wi-Fi password is Tiger_42!')).toEqual(note('The Wi-Fi password is Tiger_42!'));
    expect(parseCommand('okay, take a note: growth was 12% in Q3')).toEqual(note('Growth was 12% in Q3'));
    expect(parseCommand('take a note   the café opens at 9')).toEqual(note('The café opens at 9'));
  });

  it.each([
    'stop talking', 'stop it', "that's enough", 'enough', 'good night', 'see you later', "i'm finished", 'all done', 'that will be all', 'we are done',
    'no more', "i'm good", "no that's all", "no that's it", "that's everything", 'quiet', 'end conversation', 'finished', 'just stop',
  ])('"%s" also ends the session', (said) => expect(type(said)).toBe('stop'));

  it('ends politely on thanks with a goodbye', () => {
    expect(parseCommand('thank you goodbye')).toEqual({ type: 'stop', thanks: true });
    expect(parseCommand('thanks claude good night')).toEqual({ type: 'stop', thanks: true });
  });

  it.each([
    'what messages are there', 'what are the messages', 'read all messages', 'did claude code say anything', 'did anyone leave a message',
    'is there anything waiting', 'is there anything for me', 'do you have any messages for me', 'next message', 'read the next message',
    'read the rest of my messages', 'tell me my messages', 'let me hear my messages', 'read my notifications', 'any updates', 'what did my claudes say',
    'what did the agents say', 'what did cowork want',
  ])('"%s" also reads messages', (said) => expect(parseCommand(said)).toEqual({ type: 'read', again: false }));

  it.each(['repeat my messages', 'read my last messages again', 'read the last message again', 'replay my messages'])('"%s" replays messages', (said) =>
    expect(parseCommand(said)).toEqual({ type: 'read', again: true }),
  );

  it.each([
    "let's start over", 'clear history', 'reset conversation', 'clear conversation', 'clear chat', 'restart', 'begin again', 'delete the conversation',
    'new conversation claude', 'forget everything',
  ])('"%s" also starts a fresh conversation', (said) => expect(type(said)).toBe('new'));

  it.each([
    ['use sonnet instead', 'sonnet'], ['switch back to opus', 'opus'], ['switch back to the default', 'default'], ['go back to the default', 'default'],
    ['reset the model', 'default'], ['use opus 5', 'opus'], ['use the smarter model', 'opus'], ['use the cheaper model', 'haiku'],
  ])('"%s" also picks a model', (said, choice) => expect(parseCommand(said)).toEqual({ type: 'model', choice }));

  it.each(['next', 'keep reading', 'read more', 'yeah go on', 'tell me the rest', "what's the rest", "i'm ready", 'is it done', 'are you finished'])(
    '"%s" also continues',
    (said) => expect(type(said)).toBe('continue'),
  );

  it.each([
    'say again', 'sorry', 'what', 'huh', 'excuse me', "i didn't catch that", 'i did not catch that', 'repeat the last thing', 'repeat the question',
    'can you repeat the question', 'what was the question', 'tell me again', 'once more', 'i missed that', 'read it again', 'read that again', 'play it again',
  ])('"%s" also repeats', (said) => expect(type(said)).toBe('repeat'));

  it.each(["what's the status", 'is the bridge working', 'which claude is this', 'what version are you'])('"%s" also reports status', (said) =>
    expect(type(said)).toBe('status'),
  );
  it.each(['what are the commands', 'what can i say', 'what can i ask you', 'i need help', 'instructions', 'list the commands', 'what commands can i use', 'how do i answer a question'])(
    '"%s" also gives help',
    (said) => expect(type(said)).toBe('help'),
  );
  it.each(['skip that one', 'skip this one', 'skip for now', 'next question', 'ask me again later'])('"%s" also skips', (said) => {
    expect(parseCommand(said)).toEqual({ type: 'skip', text: said });
    expect(isSkip(said)).toBe(true);
  });

  it('does not take an answer for a command while a question waits', () => {
    // These can be the answer itself, so only the plain forms count.
    for (const said of ["i don't know", 'leave it', 'ignore that', 'not yet', 'quiet', 'i want to stop', "let's cancel", 'um stop']) {
      expect(isSkip(said)).toBe(false);
      expect(isHardStop(said)).toBe(false);
    }
    for (const said of ['stop talking', 'stop it', 'please stop', 'claude stop', 'just stop']) expect(isHardStop(said)).toBe(true);
  });

  it.each([
    // About a person or a thing, not dictation for the Claudes.
    'can i leave a note for the mailman',
    'i want to leave a note for my neighbour what should it say',
    'leave a note for my wife saying i will be late',
    'new note app for android which is best',
    'reminder for cowork spaces near me',
    'tell cowork spaces near me to open earlier',
    // "Claude" here may be the voice itself, or a company, not another session.
    'a message to claude from anthropic what is it',
    'i have a message for claude',
    'did someone say something',
    'what now',
    'take this down a notch',
    'well done',
    'oh no',
    'so what',
    'yes thanks for asking how are you',
  ])('"%s" is left for Claude', (said) => {
    expect(parseCommand(said)).toEqual({ type: 'chat', text: said });
  });

  it('still takes the same shapes as notes when they are dictation', () => {
    expect(parseCommand('leave a note for cowork saying draft the summary')).toEqual(note('For Cowork: Draft the summary'));
    expect(parseCommand('i have a message for claude code')).toEqual({ type: 'note', text: '', label: 'For Claude Code: ' });
    expect(parseCommand('a message for my claude')).toEqual({ type: 'note', text: '' });
    expect(parseCommand('can i leave a note')).toEqual({ type: 'note', text: '' });
    expect(parseCommand('write this down for me the gate code is 4521')).toEqual(note('The gate code is 4521'));
    expect(parseCommand('write down milk eggs and bread')).toEqual(note('Milk eggs and bread'));
    expect(parseCommand('note down')).toEqual({ type: 'note', text: '' });
    expect(parseCommand('take a note of the address 12 high street')).toEqual(note('The address 12 high street'));
    expect(parseCommand('did anyone leave a message')).toEqual({ type: 'read', again: false });
  });

  it('ends on "no thank you" however it is finished', () => {
    for (const said of ['no thank you', 'no thanks that is all', "no thank you that's all", 'no thank you that will be all']) {
      expect(parseCommand(said), said).toEqual({ type: 'stop' });
    }
    expect(parseCommand('thank you that is all')).toEqual({ type: 'stop', thanks: true });
  });

  it('can compile its patterns ahead of time without changing what they match', () => {
    const said = ['stop', 'read my messages again', 'take a note buy milk', 'claude could you use sonnet please', 'what is the capital of france'];
    const before = said.map((words) => parseCommand(words));
    expect(() => warmCommands()).not.toThrow();
    expect(said.map((words) => parseCommand(words))).toEqual(before);
    expect(before.map((command) => command.type)).toEqual(['stop', 'read', 'note', 'model', 'chat']);
  });
});

describe('everyday phrases that only look like commands', () => {
  const chat = (said: string) => expect(parseCommand(said), said).toEqual({ type: 'chat', text: said });

  it('hears "uh huh" as a yes for Claude, not as "huh?"', () => {
    for (const said of ['uh huh', 'Uh-huh', 'uh huh yes']) chat(said);
    expect(type('uh stop')).toBe('stop');
    expect(type('huh')).toBe('repeat');
  });

  it('leaves questions about what to say or do to Claude', () => {
    for (const said of ['what should i say', 'what do i say', 'what can i do', 'what should i say now', 'what can i do now', 'how do i answer', 'what can you say about it']) chat(said);
  });

  it('does not take a poem or "back to normal" for a model', () => {
    for (const said of [
      'go back to normal', 'back to normal', 'switch back to normal', 'go back to the usual', 'use the usual', 'change to normal',
      'go back to the haiku', 'back to the fable', 'use a sonnet instead', 'use a haiku', 'change to a sonnet', 'switch back to the sonnet', 'use the opus',
      "i'd like to use a sonnet", 'can you change to a haiku',
    ]) chat(said);
    for (const [said, choice] of [
      ['use haiku', 'haiku'], ['back to haiku', 'haiku'], ['switch to the haiku model', 'haiku'], ['use the sonnet one', 'sonnet'], ['go back to sonnet', 'sonnet'],
      ['use the default', 'default'], ['back to the default', 'default'], ['use the normal model', 'default'], ['go back to the usual one', 'default'],
      ['switch to the regular model', 'default'], ['use haiku from now on', 'haiku'], ['use haiku for this', 'haiku'], ['try opus', 'opus'], ['go with opus', 'opus'],
      ['use the fast one', 'haiku'], ['use the fastest', 'haiku'],
    ] as const) {
      expect(parseCommand(said), said).toMatchObject({ type: 'model', choice });
    }
  });

  it('takes "go with" and "try" for a model only when the model is named', () => {
    for (const said of [
      'go with the cheapest', "let's go with the middle one", 'go with the best one', 'try the cheaper one', 'go with the fastest', 'go with the standard one',
      'can we go with the standard one', 'use the regular one', "i'd like to go with the middle one", 'try the fast one', 'go with the default',
      'try a sonnet', 'go with the haiku', 'try the opus',
      // With "a", a haiku version and a sonnet one are poems to write.
      'try a haiku version', 'can you try a haiku version', 'could you try a sonnet version please', 'try a sonnet version instead', 'go with a fable one for now',
    ]) chat(said);
    expect(parseCommand('ask claude to try a haiku version')).toEqual({ type: 'chat', text: 'try a haiku version' });
    for (const [said, choice] of [
      ['try opus', 'opus'], ['go with opus', 'opus'], ['go with the sonnet model', 'sonnet'], ['go with the fast model', 'haiku'], ['try the default model', 'default'],
      ['switch to the regular model', 'default'], ['switch to the usual one', 'default'], ['use the normal one', 'default'],
    ] as const) {
      expect(parseCommand(said), said).toMatchObject({ type: 'model', choice });
    }
    // A named model stays named with "one" or "version" behind it.
    for (const [said, choice] of [
      ['try the opus one', 'opus'], ['go with the sonnet version', 'sonnet'], ['try opus version', 'opus'], ["let's go with the haiku one", 'haiku'], ['go with the fable one for now', 'fable'],
    ] as const) {
      expect(parseCommand(said), said).toEqual({ type: 'model', choice, vague: true });
    }
  });

  it('says when no model was plainly named, so that the handler can tell a pick from a command', () => {
    for (const said of ['use the fast one', 'use the fastest', 'use the best one', 'switch to the usual one', 'use the middle one', 'try opus', 'go with opus', "let's try sonnet"]) {
      expect(parseCommand(said), said).toMatchObject({ type: 'model', vague: true });
    }
    for (const said of [
      'use haiku', 'use the fast model', 'use the default', 'back to the default', 'switch to the haiku one', 'set the model to the fastest', 'reset the model', 'go with the opus model',
    ]) {
      expect(parseCommand(said), said).toMatchObject({ type: 'model' });
      expect(parseCommand(said), said).not.toHaveProperty('vague');
    }
  });

  it('switches on "set the model to ..." whatever the model is called there', () => {
    for (const [said, choice] of [
      ['set the model to normal', 'default'], ['change the model to normal', 'default'], ['switch models to the usual', 'default'], ['set the model to the sonnet', 'sonnet'],
      ['change the model to a haiku', 'haiku'], ['set model to regular', 'default'], ['set the model to the fastest', 'haiku'], ['change the model to sonnet please', 'sonnet'],
    ] as const) {
      expect(parseCommand(said), said).toMatchObject({ type: 'model', choice });
    }
    chat('set the table to normal');
  });

  it('knows a saying from a command', () => {
    for (const said of ['you can say that again', 'just finished', 'just enough', 'just done']) chat(said);
    for (const said of ['you can say that again please', 'okay you can say that again', 'you can say that again claude', 'uh huh please', 'uh huh thanks', 'uh huh claude']) chat(said);
    expect(parseCommand('Claude, you can say that again')).toEqual({ type: 'chat', text: 'you can say that again' });
    expect(parseCommand('say that again please')).toEqual({ type: 'repeat' });
    expect(type('just stop')).toBe('stop');
    expect(type('you can stop now')).toBe('stop');
    expect(type('say that again')).toBe('repeat');
  });

  it('answers "can I ..." instead of ending or wiping the conversation', () => {
    for (const said of ['can i cancel', 'can i quit', 'could i stop', 'can i delete my history', 'can i start over', 'may i skip that', 'can i pass']) chat(said);
    for (const said of ['i want to forget everything', 'i need to forget this conversation', "okay i'd like to forget everything"]) chat(said);
    for (const said of ['forget everything', 'i want you to forget everything', "let's forget everything", 'can we forget this conversation']) expect(type(said), said).toBe('new');
    expect(type("let's start over")).toBe('new');
    expect(type('i want to clear my history')).toBe('new');
    expect(type('can you stop')).toBe('stop');
    // What it asks for is harmless, so "can I" is a polite way to ask.
    expect(parseCommand('can i leave a note')).toEqual({ type: 'note', text: '' });
    expect(parseCommand('can i hear my messages')).toEqual({ type: 'read', again: false });
    expect(parseCommand('can i use opus')).toEqual({ type: 'model', choice: 'opus' });
  });

  it('takes "can I tell Claude Code ..." as a note, but not a note for somebody it cannot reach', () => {
    expect(parseCommand('can i tell claude code to run the tests')).toEqual(note('For Claude Code: Run the tests'));
    expect(parseCommand('can i leave a note for cowork saying draft the summary')).toEqual(note('For Cowork: Draft the summary'));
    expect(parseCommand('can i tell claude code something')).toEqual({ type: 'note', text: '', label: 'For Claude Code: ' });
    for (const said of ['can i leave a note for the mailman', 'can i take a note of the address', 'can i tell claude a secret']) chat(said);
  });

  it('hears "I\'d like to note that ..." as a turn of phrase', () => {
    for (const said of ['i want to note that i disagree', "i'd like to note that the figures are from 2019", "let's note that for later"]) chat(said);
    expect(parseCommand('note that the gate is open')).toEqual(note('The gate is open'));
    expect(parseCommand("i'd like to take a note buy milk")).toEqual(note('Buy milk'));
  });

  it('leaves "did I miss anything" to Claude, who may have been asked about a list', () => {
    chat('did i miss anything');
    expect(type('what did i miss')).toBe('read');
  });
});

describe('more ways of saying the commands', () => {
  it.each(['yes please continue', 'go on then', 'next part', 'next one', 'the rest of it', 'continue on', 'so continue', 'please do continue', 'yes please go on', 'and', 'do tell me more'])(
    '"%s" continues',
    (said) => expect(parseCommand(said)).toEqual({ type: 'continue', text: said }),
  );

  it.each([
    'read my messages to me', 'read them to me', 'read them out', 'read my messages out loud', 'read my messages for me', 'my messages', 'check my inbox', 'inbox',
    "what's in my inbox", 'go ahead and read my messages', 'yes read them', 'yes please read my messages', 'read all of my messages', 'read them all',
  ])('"%s" reads the messages', (said) => expect(parseCommand(said)).toMatchObject({ type: 'read', again: false }));

  it('reads again however "again" is wrapped', () => {
    for (const said of ['read them to me again', 'read my messages out loud again', 'yes read them again', 'read them once more', 'read them one more time']) {
      expect(parseCommand(said), said).toMatchObject({ type: 'read', again: true });
    }
  });

  it('says when "read them" does not name the messages, so that the handler can tell what "them" is', () => {
    for (const said of ['read them', 'yes read them', 'read them to me', 'sure read those out', 'read them again', 'play them', 'read them all']) {
      expect(parseCommand(said), said).toMatchObject({ type: 'read', vague: true });
    }
    for (const said of ['read my messages', 'yes read my messages', 'read the messages', 'read that message', 'any messages', 'read the messages again']) {
      expect(parseCommand(said), said).not.toHaveProperty('vague');
    }
  });

  it.each(['stop stop', 'stop stop stop', 'no stop', 'no no stop', "that's all for today", "that's all i need", 'i have to go', 'gotta go', 'can we stop for today'])('"%s" ends the session', (said) =>
    expect(parseCommand(said)).toEqual({ type: 'stop' }),
  );

  it('ends on a doubled "stop" even while a question waits, but not on "no stop"', () => {
    expect(isHardStop('stop stop')).toBe(true);
    expect(isHardStop('Stop, stop, stop!')).toBe(true);
    expect(isHardStop('no stop')).toBe(false);
    expect(isHardStop('just finished')).toBe(false);
    expect(isHardStop('just stop')).toBe(true);
  });

  it.each(['status report', 'give me the status', 'check status', 'the status', "what's the status"])('"%s" reports status', (said) => expect(type(said)).toBe('status'));

  it('finds "my answer is" behind a filler word', () => {
    expect(explicitAnswer('okay my answer is yes')).toBe('yes');
    expect(explicitAnswer('Um, my answer is the blue one')).toBe('the blue one');
    expect(explicitAnswer('So, well, my answer is stop')).toBe('stop');
    expect(explicitAnswer('Claude, my answer is cancel')).toBe('cancel');
    expect(explicitAnswer('alexa my answer is no')).toBe('no');
    expect(explicitAnswer('i think my answer is yes')).toBeNull();
    expect(explicitAnswer('okay so')).toBeNull();
  });
});

describe('the words of a note', () => {
  it('keeps a first word that starts with a letter or sign the patterns do not know', () => {
    expect(parseCommand('take a note Émile called about the invoice')).toEqual(note('Émile called about the invoice'));
    expect(parseCommand('remember that Åsa has the spare key')).toEqual(note('Åsa has the spare key'));
    expect(parseCommand('tell Claude Code Ünal.ts fails to compile')).toEqual(note('For Claude Code: Ünal.ts fails to compile'));
    expect(parseCommand('take a note .5 mg twice a day')).toEqual(note('.5 mg twice a day'));
    expect(parseCommand('take a note -5 degrees outside')).toEqual(note('-5 degrees outside'));
    expect(parseCommand('take a note ½ cup of flour')).toEqual(note('½ cup of flour'));
    expect(parseCommand('take a note: ½ cup of flour')).toEqual(note('½ cup of flour'));
    expect(parseCommand('take a note 東京 trip on friday')).toEqual(note('東京 trip on friday'));
    expect(parseCommand('tell Claude Code ¿dónde está el archivo?')).toEqual(note('For Claude Code: ¿dónde está el archivo?'));
  });

  it('keeps a last word like that as well, and still drops what only separates', () => {
    expect(parseCommand('take a note call José')).toEqual(note('Call José'));
    expect(parseCommand('take a note visit 東京')).toEqual(note('Visit 東京'));
    expect(parseCommand('take a note: buy milk — and eggs —')).toEqual(note('Buy milk — and eggs'));
    expect(parseCommand('take a note - 5 degrees')).toEqual(note('5 degrees'));
    expect(parseCommand('take a note… well, buy milk')).toEqual(note('Well, buy milk'));
    expect(parseCommand(`take a note buy milk${' -'.repeat(3000)}`)).toEqual(note('Buy milk'));
  });

  it('keeps a question for another Claude a question', () => {
    expect(parseCommand('ask claude code if the tests pass')).toEqual(note('For Claude Code: If the tests pass'));
    expect(parseCommand('ask cowork whether the build is green')).toEqual(note('For Cowork: Whether the build is green'));
    expect(parseCommand('ask Claude Code if PR #45 is merged')).toEqual(note('For Claude Code: If PR #45 is merged'));
    expect(parseCommand('ask claude code to run the tests')).toEqual(note('For Claude Code: Run the tests'));
  });

  it('leaves alone what is glued to the last word of the command', () => {
    expect(parseCommand('tell Claude Code to-do list is done')).toEqual(note('For Claude Code: To-do list is done'));
    expect(parseCommand('tell claude code to do list is done')).toEqual(note('For Claude Code: To do list is done'));
    expect(parseCommand('tell Claude Code to-do the dishes')).toEqual(note('For Claude Code: Do the dishes'));
    expect(parseCommand('tell Cowork to - do list is done')).toEqual(note('For Cowork: To - do list is done'));
    expect(parseCommand('tell cowork to-do lists are long')).toEqual(note('For Cowork: To-do lists are long'));
    expect(parseCommand('tell cowork to do the lists')).toEqual(note('For Cowork: Do the lists'));
    expect(parseCommand('take a note...buy milk')).toEqual(note('Buy milk'));
    expect(parseCommand('take a note/buy milk')).toEqual(note('Buy milk'));
    expect(parseCommand('take a note.buy milk')).toEqual(note('Buy milk'));
    expect(parseCommand('take a note—buy milk')).toEqual(note('Buy milk'));
    // What is glued on is left out only as far as the note's first letter, digit or currency sign.
    expect(parseCommand('take a note.$5 for lunch')).toEqual(note('$5 for lunch'));
    expect(parseCommand('take a note.Émile called')).toEqual(note('Émile called'));
    expect(parseCommand('tell Cowork.Émile is here')).toEqual(note('For Cowork: Émile is here'));
    expect(parseCommand('take a note...€20 for the taxi')).toEqual(note('€20 for the taxi'));
    expect(parseCommand('take a note:"buy milk"')).toEqual(note('"buy milk"'));
  });

  it('keeps "that" before any helping verb, and with a curly apostrophe', () => {
    expect(parseCommand('tell claude code that isn’t right')).toEqual(note('For Claude Code: That isn’t right'));
    expect(parseCommand("tell claude code that isn't right")).toEqual(note("For Claude Code: That isn't right"));
    expect(parseCommand('take a note that isn’t right')).toEqual(note('That isn’t right'));
    expect(parseCommand('tell claude code that might work')).toEqual(note('For Claude Code: That might work'));
    expect(parseCommand('tell claude code that must be fixed')).toEqual(note('For Claude Code: That must be fixed'));
    expect(parseCommand("tell claude code that wouldn't work")).toEqual(note("For Claude Code: That wouldn't work"));
    expect(parseCommand("tell claude code that shouldn't happen")).toEqual(note("For Claude Code: That shouldn't happen"));
    expect(parseCommand("tell claude code that don't work")).toEqual(note("For Claude Code: That don't work"));
    expect(parseCommand('note that won’t work')).toEqual(note('That won’t work'));
    expect(parseCommand('note that the gate is open')).toEqual(note('The gate is open'));
    expect(parseCommand('tell my claudes that do not disturb is on')).toEqual(note('Do not disturb is on'));
  });

  it('keeps "of course", "that is ..." and "to do list" whole', () => {
    expect(parseCommand('take a note of course I will attend')).toEqual(note('Of course I will attend'));
    expect(parseCommand('take a note that is wrong')).toEqual(note('That is wrong'));
    expect(parseCommand('note that that is wrong')).toEqual(note('That is wrong'));
    expect(parseCommand('tell claude code that was the wrong branch')).toEqual(note('For Claude Code: That was the wrong branch'));
    expect(parseCommand('take a note to do list for monday eggs and milk')).toEqual(note('To do list for monday eggs and milk'));
    // The link words of the command itself still go.
    expect(parseCommand('take a note that the gate is open')).toEqual(note('The gate is open'));
    expect(parseCommand('take a note to call the bank')).toEqual(note('Call the bank'));
    expect(parseCommand('take a note of the address 12 high street')).toEqual(note('The address 12 high street'));
    expect(parseCommand('tell claude code that it works')).toEqual(note('For Claude Code: It works'));
  });

  it('asks for the note when a command stops before it', () => {
    for (const said of ['tell claude code', 'tell claude code to', 'let claude code know', 'leave a note for claude code saying', 'i want to tell claude code something', 'i want to ask claude code a question', 'message claude code', 'ask claude code']) {
      expect(parseCommand(said), said).toEqual({ type: 'note', text: '', label: 'For Claude Code: ' });
    }
    for (const said of ['tell cowork that', 'ping cowork', 'let cowork know']) expect(parseCommand(said), said).toEqual({ type: 'note', text: '', label: 'For Cowork: ' });
    for (const said of ['note for claude', 'make a note of that for me', 'can you make a note of that for me', 'note this', 'note it', 'take a note that', 'make a note for later', 'remember this for later', 'tell my claudes']) {
      expect(parseCommand(said), said).toEqual({ type: 'note', text: '' });
    }
    for (const said of ['something', 'to', 'for later', 'of that for me', 'saying']) expect(isEmptyNote(said), said).toBe(true);
    for (const said of ['something is wrong with the build', 'for later use the blue one', 'it works']) expect(isEmptyNote(said), said).toBe(false);
  });
});

describe('helpers for the conversation', () => {
  it('knows "what should I say?" with the words people put around it, and nothing wider', () => {
    for (const said of [
      'what should i say', 'What do I say?', 'how do i answer', 'what can i do now', 'how do I reply', 'okay what do i say', 'what should i say please',
      'um what should i say', 'what do i say claude', 'so what do i say', 'well what should i do here', 'hey claude what should i say', 'sorry what do i say now',
      'okay um what shall i answer please',
    ]) expect(isUnsure(said), said).toBe(true);
    // More words make it an answer or a note to pass on, and so does a request wrapped around it.
    for (const said of [
      'what should i say to her', 'what do i do about the invoice', 'how do i answer that', 'i said what do i do', 'can you what should i say',
      'i want to what should i say', 'can i what do i say', 'you can what should i say', 'just what should i say to them', 'what', 'say what', '',
    ]) expect(isUnsure(said), said).toBe(false);
  });

  it('knows when the slot of Alexa\'s model intent names a model plainly', () => {
    // "use haiku", "use the sonnet model", "use the default"; and a bare word, which is what "use the fast model" leaves in the slot.
    for (const slot of ['haiku', 'Haiku', 'opus 5', 'the sonnet model', 'the fast model', 'the default', 'default', 'fast', 'best', 'cheapest', 'most capable', 'usual', 'hi coo']) {
      expect(namesModel(slot), slot).toBe(true);
    }
    // Words that would do as well for a pick among things Claude listed, or that name no model at all.
    for (const slot of ['the fast one', 'the best', 'the cheapest', 'the second one', 'that one', 'the quick', 'a haiku', 'the sonnet', 'the usual', 'banana', '']) {
      expect(namesModel(slot), slot).toBe(false);
    }
  });

  it('reads "read my messages again" as naming the messages, whatever Claude asked before', () => {
    expect(parseCommand('read my messages again')).toEqual({ type: 'read', again: true });
  });
});
