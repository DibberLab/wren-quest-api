# wren-quest-api

The relay between [Wren Quest](https://quest.dibberlab.me) and Claude. The game is a static page, so it can't hold an API key; it sends each conversation's scene here, and the relay asks Claude for one turn of dialog (or a rewritten story scene), checks the answer, and sends it back.

- Hostname: https://quest-api.dibberlab.me
- dibberlab-infra site: `wren-quest-api` (`server/sites/wren-quest-api.conf`, TYPE=compose, port 3070)
- Health: `GET /healthz` → `{ok, key, day, calls, budgetLeft}`

## Endpoints

- `POST /talk`: one conversation turn. Body: `{speaker, memory, world, secrets, sells, jobs, beat, history, said}`. Returns `{line, mood, act, replies[3], rapport, note, end, soul?}`.
- `POST /scene`: a story scene rewritten page by page. Body: `{scene:{pages:[[backdrop,speaker,text]...], must:[...]}, world}`. Returns `{pages:[text...]}` with the same count.

The fixed instructions (world, tone, Wren's voice, the action menu) are in `bible.js` and never come from the page.

## Limits

| What | Setting | Default |
|---|---|---|
| Only the game's origin | `WQ_ORIGINS` | https://quest.dibberlab.me |
| Tokens per UTC day, all visitors | `WQ_DAILY_TOKENS` | 4,000,000 |
| Requests per visitor (CF-Connecting-IP) | `WQ_IP_PER_MIN`, `WQ_IP_PER_DAY` | 24, 600 |
| Body size | fixed | 16 KB; every string capped |
| Model | `WQ_MODEL`, `WQ_SCENE_MODEL` | claude-haiku-5-5 |

The hard stop is the monthly spend limit on the Anthropic Console. When the key is missing, the budget is spent, or Claude fails, the relay answers 503/429/502 and the game falls back to its written lines.

## The key

Never in this repo. On the droplet it lives in `/etc/wren-quest-api/env` as `ANTHROPIC_API_KEY=...` (root, 600), mounted read-only into the container. The relay looks for it once a minute, so pasting it in needs no restart. From the Mac, with the key on the clipboard:

```bash
printf 'ANTHROPIC_API_KEY=%s\n' "$(pbpaste)" | ssh dibberlab-droplet 'install -d -m 700 /etc/wren-quest-api && umask 077 && cat > /etc/wren-quest-api/env && echo saved'
```

## Run and test

```bash
node --test test/*.test.js       # against a fake Claude: no key, no network
PORT=3070 WQ_DATA=/tmp/wq ANTHROPIC_API_KEY=... WQ_ORIGINS=http://localhost:8000 node server.js
```

Deploys on merge to `main` via the shared `Deploy` workflow (`docker compose up -d --build`).
