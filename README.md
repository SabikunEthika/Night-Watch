# Night Watch — BYTE CITY AI Hackathon (RUET CSE Fest 2K27)

Real-time fraud rule engine for Byte City Bank. One HTTP service with `GET /health` and `POST /decide`.

## Stack
- Node.js 20+, **zero dependencies** (built-in `http` and `fetch`), single process, all state in memory.
- Rule texts (spoken English) are compiled to exact JSON rules by a free LLM API (Cerebras / Google Gemini / Groq / OpenRouter, tried in order, keys rotated). Everything else is deterministic code.

## How it works
| File | Job |
|---|---|
| `src/server.js` | HTTP endpoints, session lookup, account checks |
| `src/validate.js` | Request validation → `MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE` |
| `src/session.js` | One night: re-ordering by `seq` with gap timeout, duplicates / `PAYLOAD_MISMATCH` / `STALE_SEQ`, ledger (balances, holds, freezes), decision pipeline steps 1–7, analyst verdicts |
| `src/features.js` | Every feature of the keyword table, computed from the night's history |
| `src/rules.js` | Exact condition evaluation (strict types, missing facts, NFC + lower-case `contains_any`) |
| `src/compiler.js`, `src/prompt.js` | English rule → JSON rule via LLM; outcome words (decision, reason, freeze, stop) are double-checked by a deterministic parser; per-text cache |

Key design points:
- Events of a night are processed strictly in `seq` order, one at a time (no races on balances). Out-of-order events wait (HTTP request held open) until the gap is filled or `gap_timeout_ms` passes.
- `SESSION_START` / `RULES_UPDATE` always answer ACK; compilation starts the moment the ruleset arrives, and money events wait for it (bounded so every reply is < 8 s). If compilation fails, the previous ruleset (or the default) stays in force.
- When several non-stop rules match, the most severe decision wins (DECLINE > HOLD > APPROVE); reason codes are the matched rules' reasons in evaluation order without repeats.

## Run locally
```bash
GEMINI_API_KEYS=your_key npm start          # server on http://localhost:3000
node test/replay.js test/Night_Watch_Night_0.json http://localhost:3000
```

## Environment variables
| Name | Example | Notes |
|---|---|---|
| `CEREBRAS_API_KEYS` | `key1,key2` | comma-separated, rotated |
| `GEMINI_API_KEYS` | `key1,key2,key3` | |
| `GROQ_API_KEYS` | `key1` | |
| `OPENROUTER_API_KEYS` | `key1` | optional |
| `LLM_ORDER` | `cerebras,gemini,groq,openrouter` | provider order |
| `CEREBRAS_MODELS`, `GEMINI_MODELS`, `GROQ_MODELS`, `OPENROUTER_MODELS` | `gemini-2.5-flash` | comma-separated fallbacks |
| `GEMINI_THINKING_BUDGET` | `1024` | optional |

## AI coding assistants used
- Claude (Anthropic) — design, code and tests.

All team members have reviewed the code and can explain it.