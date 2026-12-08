# Ballpark

Daily sports numbers trivia. Live at https://ballpark.fusedviews.com

- `index.html` is the whole game (one static page, no build step).
- Question sets live in `const SETS = {` inside `index.html`, keyed by date (`"YYYY-MM-DD"`). The page shows today's set, else the most recent past set.
- A scheduled Claude task adds tomorrow's set every day at 11:35am ET and pushes here; Netlify publishes on push.
- Scoring: `max(0, 1 - |guess - answer| / answer) * 1000` per round, 10 rounds.
