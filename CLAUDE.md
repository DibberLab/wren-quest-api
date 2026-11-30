# wren-quest-api

The Claude relay for Wren Quest (DibberLab/wren-quest). Node 22, no dependencies, one process in docker compose.

- Hostname: https://quest-api.dibberlab.me
- dibberlab-infra site name: `wren-quest-api` (`server/sites/wren-quest-api.conf`, TYPE=compose, HEALTH_URL http://127.0.0.1:3070/healthz, standard proxy nginx template on port 3070)
- Files: `server.js` (http, limits, Claude call, answer checks), `bible.js` (the fixed instructions: world, tone, Wren's voice, actions), `test/relay.test.js` (fake Claude), `Dockerfile`, `docker-compose.yml`.

## Rules

- The API key never goes in the repo, the image or the compose file. It is read from `/etc/wren-quest-api/env` on the droplet (mounted at `/secrets`). See README for the paste command Andrew runs.
- Everything Claude returns passes `cleanTurn()`/`cleanPages()`: lengths capped, plain ASCII for the 8-bit font, actions limited to the menu, amounts clamped. The game checks actions again. Keep both checks when adding an action.
- The page's request is pruned by `cleanScene()` (known fields, capped strings, 16 KB). Don't let a request add instructions; tone and rules live only in `bible.js`.
- The game is for adults: swearing, drink and drugs, dark humor are in; no sexual content beyond passing innuendo, no slurs, no real people or other games' characters. The Marxist undercurrent stays in details, never in political vocabulary.
- The action menu and field names are a contract with the game (`TALK` in wren-quest's `site/index.html`). Change both together.
- Tests: `node --test test/*.test.js`. Run before every PR and put the result in the description.

## How changes ship

Branch + PR against `main`; merging deploys. Never push straight to `main`.
