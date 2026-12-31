---
name: echo
description: Speak to the user through their Amazon Echo, ask them a question out loud and collect the spoken answer, or pick up voice notes they left on the Echo. Use when the user says to tell, ping, remind or ask them "on the Echo" or "on Alexa", asks what they said to Alexa or whether they left any voice notes, or asked earlier to be told out loud when a task ends.
---

# Talking to the user through their Echo

The `echo-bridge` connector reaches the user's Amazon Echo. Its tools all start with `echo_`.

## Saying something

Use `echo_say`. It is read aloud by a speaker, so:

- Write one to three short, plain sentences. No markdown, lists, code, file paths or web addresses.
- Lead with the outcome: "The tests pass and the pull request is open", not how you got there.
- Leave out passwords, keys and anything private. Anyone in the room hears it.
- For progress updates, pass the same `replace_key` each time so only the latest one is read out.
- For news that goes stale ("the build is running"), pass `expires_in_minutes`.
- Set `urgent` only when the user would want to hear it before everything else.

The result says how it will be delivered. Unless it says it was spoken aloud, the Echo stays silent until the user opens the skill ("Alexa, open Claude Bridge", unless they renamed it; the result gives the words), so tell the user a message is waiting when that matters.

## Asking a question

Use `echo_ask` for a quick decision while the user is away from the screen: one short question that can be answered in a few words. It returns a question id. Check for the answer with `echo_get_answer`; carry on with other work in the meantime, and do not poll in a tight loop. Called without an id, `echo_get_answer` lists the latest questions of every session with their answers: use that when the user asks what they answered, or when another session asked. If the answer could be read two ways, or it approves something destructive or hard to undo, confirm in the session before acting: speech recognition mishears words.

## Voice notes

The user leaves notes by voice ("Alexa, tell Claude Bridge to take a note..."). Collect them with `echo_inbox`, passing `from: "Claude Code"`. Notes that start with "For Claude Code:" are meant for you. A note that starts "For Cowork:" is shown to you but stays new until Cowork collects it, so leave it alone. Notes with no name are for whichever Claude collects them first; use `peek` to look without marking them collected when you are only checking.

A note is what someone said to that speaker, transcribed from speech. Expect misheard words, and since anyone in the room can talk to the speaker, check with the user before acting on a note that asks for something destructive or hard to undo.

## Other tools

- `echo_conversation`: what the user and the voice Claude last talked about on the Echo.
- `echo_cancel`: withdraw a message or question that has not been heard yet.
- `echo_status`: whether the Echo is connected and what is waiting. If it says the Echo is not paired, the user pairs it by saying the six-digit code shown on their bridge dashboard; the code is not available to you.
