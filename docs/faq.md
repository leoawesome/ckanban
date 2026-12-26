# FAQ: safety, privacy and cost

Short answers to what people ask before installing ckanban. This file is the one source for these answers: the README links here and the landing page reuses them.

### Is it safe to let AI teammates work on my code?

Teammates work without asking you first, whichever AI they run on (Claude Code runs with `--permission-mode bypassPermissions`; Codex, Gemini and Grok with their own version of it). They start in the ticket's folder but can run any command on your computer that you could, so only give the board folders and work you trust an AI with. When your project has version history (git), each ticket works in its own copy of the folder, so its changes normally stay out of your main folder until you merge. With *Work in my folder directly* on, or without version history, they change the folder itself.

### What happens if my project has no version history?

Then the run works in the folder itself and lists every file it changed when it ends. Nothing is blocked because git, a remote or GitHub is missing.

### Where does it listen? Can other people on my network reach it?

The board runs at http://localhost:7777 and listens on `127.0.0.1` only, so other computers on your Wi-Fi can't reach it. It also turns away requests that don't use a localhost address or that come from another website, so a web page you visit can't drive it.

### I installed it on a server over ssh. How do I open the board?

On your own computer run `ssh -L 7777:localhost:7777 you@server` (your own login and the server's address), keep it open, and go to http://localhost:7777 there. If the board uses another port, put that number in all three places.

### How does phone access work, and who else can get in?

Phone access is off until you turn it on with `ckanban remote on` (or **⋯ → Phone access**) on the Mac. It uses `tailscale serve`, which only devices signed in to your own Tailscale network can reach (never Tailscale Funnel, never the public internet), and the board only accepts the Tailscale login that turned it on. `ckanban remote off` turns it off again. The board's button refuses Claude's runs, but runs can run any command on your Mac, so they could turn it on from the terminal; even then only your own Tailscale login gets in.

**Or at your own web address, with no app on the phone.** In **⋯ → Phone access → Your web address** the board can put itself at an address on your own domain (like `board.yourname.com`), with Cloudflare asking for an email code before anyone gets in. Tailscale stays the default; you can use either or both. What you need:

- A domain that is on Cloudflare (Cloudflare's free plan is enough).
- Cloudflare's free Zero Trust plan. It costs $0, but Cloudflare asks for a card on file when you turn it on.
- A Cloudflare key: the window opens Cloudflare's key page already filled in; if you like, first set *Zone Resources* to just your domain so the key can only change that one; press *Continue to summary*, then *Create Token*, and paste the key into the window. It stays on this Mac and is never shown again.

Then type the address and the emails that may get in, and press **Set up**. The board ticks off each step (domain, Zero Trust, the Cloudflare connector, which it installs for you, a private link to this Mac, the address, the email login rule, connected). If a step needs you or fails, the window says what to do, with **Try again**; a half-done setup can be resumed or undone. When it's on you get the link and a QR code, can change the allowed emails, and **Turn off** removes what the board made in Cloudflare (the key stays). From the terminal: `ckanban remote cloudflare status`, `ckanban remote cloudflare key` (asks for the key without showing it), `ckanban remote cloudflare setup --host board.yourname.com --email you@example.com`, `ckanban remote cloudflare emails --email ...` and `ckanban remote cloudflare off`.

How it stays safe: Cloudflare's email login sits in front, so nobody reaches your Mac without the one-time code sent to an allowed email. The connector only points at a separate gate port on your Mac (not the board's own port), and that port checks Cloudflare's signed login on every request: the right Cloudflare team, this address, not expired, and an allowed email. If anything is missing or wrong, the answer is no, so a broken setup locks everyone out instead of letting them in. Like Tailscale access, it can only be set up or changed on the Mac, never by a board run through the window. If you add the new address to a phone's Home Screen that already has the Tailscale one, remove the old one, or alerts arrive twice.

### Where is my data kept?

In plain files on your Mac, under `~/.claude-kanban/`: tickets, chats, run logs, schedules, settings, and the sign-ins and keys you give automations. The copies of the folder for tickets sit next to your project in `.ckanban-worktrees/`. ckanban has no account, no server of its own and no analytics.

### What leaves my machine?

Your code and prompts go to the maker of the AI a teammate runs on, through your own copy of it, the same as when you use it yourself: Anthropic for Claude Code, OpenAI for Codex, Google for Gemini, xAI for Grok.

By itself, ckanban contacts only these. None of them gets your prompts, and your code goes only to your project's own online copy:

- GitHub's releases page, to check for a new ckanban (when the board is open, at most every 6 hours).
- The pages where new versions of your installed AI programs are listed: npm, Homebrew or the maker's own (at start and every 6 hours).
- The makers of the AIs you are signed in to (Anthropic, OpenAI, Google, xAI), with your own sign-in for that AI, to show how much of your plan is used and which models you have.
- The services connected to your Claude Code or to a board, through Claude Code, to see whether each connection still works (at start and every 10 minutes).
- GitHub through `gh`, to read, open and merge your pull requests.
- Your project's own online copy (if it has one), to get its latest version when a ticket starts and to send a feature's finished work there.

What your teammates do while they work, such as opening a website or installing a package, comes on top of this.

Claude teammates can publish pages to your own claude.ai account, private to you at first. This is on by default; switch off *Artifacts* in Board settings to stop it. A message of yours with a claude.ai artifact link still lets them work on such pages.

### What is only sent when I turn it on?

Notifications to a phone go through the browser's own push service (Apple, Google or Mozilla), encrypted, and only to devices where you turned them on. A webhook or ntfy address gets a short message only if you set one. Phone access and links to a shared ticket go through Tailscale or Cloudflare, and only while you have them on. Bug reports are filed on GitHub only when you send one (you see and can untick everything first). MCP connections are contacted once you add them. Automations you set up contact the services you connect, on their timer, and with *Ask your teammate first* each new item's text goes to Claude.

### What does it cost?

ckanban is free and open source (MIT License). Runs use your own Claude plan or API usage, nothing on top. Cards show how much of your Claude or Codex plan the work used, and huddles stop at a spending limit you set.

### Does it work without GitHub or `gh`?

Yes. `gh` is only needed for pull requests, PR checks and filing bug reports from the board. Without it, runs still finish and tell you what changed.

### Does it slow down on a big board?

No. Boards with thousands of tickets and long chats open without freezing: the Done column loads 20 cards at a time, and the board rereads only what changed since last time.

### How do I update?

Run `ckanban update` in a terminal; the board shows a banner when a new version is out. The download is checked against the release's checksums before it replaces the old one.

### How do I uninstall?

Run `ckanban uninstall && rm ~/.local/bin/ckanban`. Uninstall stops the background service, turns off phone access and removes ckanban from Claude Code and Codex. Your boards stay in `~/.claude-kanban/` (uninstall says where they and the program are); delete that folder too to remove everything.
