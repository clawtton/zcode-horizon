# Routine: intake-and-launch (goal-v3 §2)

The only human surface is chat. One sentence from an allowlisted sender
becomes a run.

## Steps

1. **Receive** the chat message. Identify the sender; only senders in
   `config.allowed_senders` get through — rejections are logged, never
   executed (§2.1).
2. **Sign and post**: `POST /runs {text, chat_id, sender_id}` with the HMAC
   headers (see `bridge/rakazo-zcode-client.ts`). The harness returns
   `{run_id, provisional_brief}` within 10s — no model call sits on that
   path (§2.2).
3. **Acknowledge** in chat with the `run_id` and the resolved workspace.
   Say that expansion is running asynchronously.
4. **After expansion** the bot may surface **at most three questions** in one
   short reply (§2.4). The run proceeds on defaults immediately — answers
   never block; they arrive as amendments and are durable constraints.
5. **Nothing is hand-edited.** No files are prepared, no paths are required.
   `objective.md` is an output, never an input (§0).
