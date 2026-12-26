# Telegram client

An unofficial Telegram client for a T3 Code server. It is not affiliated with or endorsed by T3 Tools, Inc.

The bot runs beside your server and polls Telegram, so it needs no public address. Prompts, replies, commands and approval details pass through Telegram. Bot chats are not end-to-end encrypted.

Anyone on the allowlist can run agents on your computer. Keep it to your own account.

## Start

Run `pnpm start` with the Node version this repository pins. The first run walks you through setup:

1. Paste the token of a bot you made with `@BotFather`.
2. Enter a pairing code from **Settings → Sharing & access** in T3 Code.
3. Open the private link it prints and press **Start**. This links your Telegram account.

After that, `pnpm start` connects straight away. The T3 Code pairing lasts 30 days. Run `pnpm run setup` to renew it or change accounts.

## Use

Send a message. It goes to the current thread, or starts one. Use `/new` for another thread, `/threads` to go back to one and `/projects` to switch project.

New threads ask before commands and edits. Change that with `/mode`.

## Limits

- Private chats and text only: no groups, files, images or voice.
- One thread at a time per chat. Other threads do not notify you.
- Secret, sign-in, handoff and feedback requests need T3 Code itself.
- Approval requests too long to read in a chat can be declined here, but not approved.
- New threads work in the project folder, not in a separate worktree.
