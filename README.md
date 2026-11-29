# Claude Bridge

Claude Bridge is a small, self-hosted worker that turns durable Supabase commands into real
[Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript) turns. It is an
independent MIT-licensed service: no HTTP listener, no extra database, no Claude daemon, and no
changes to Codex Bridge or Kilo Bridge.

The worker consumes `create_session`, `start_turn`, `interrupt_turn`, `approval_decision`, and
`health_check`. Claude's SDK session ID is persisted and passed back through `resume` for genuine
multi-turn conversations. Tool permission requests use `canUseTool`. By default they block until an explicit decision.
Trusted-host operators may opt into SDK bypass mode and automatic approval of ordinary tool requests;
the existing approval audit and interrupt protocol remain intact. An interrupt aborts and closes the live SDK query.

## Safety and durability

- Private `coord.claude_*` tables use RLS with no anon/authenticated policies.
- PostgREST objects are security-invoker views/RPCs granted only to `service_role`.
- Commands require a unique UUID idempotency key and are claimed atomically with a lease.
- Realtime is a wake-up hint, not the source of truth. When subscribed and no SDK turn is active, the default idle queue poll is 60 seconds. Active turns, disconnections and database errors use the original 15-second default fallback. Expired-claim scans are independently rate-limited, and wakeups received during an in-flight tick are coalesced without dropping work.
- A crash after dispatch produces `needs_reconciliation`. External work is never auto-replayed.
- SDK token deltas and auxiliary system notifications are counted but not stored. Persisted init,
  assistant, result, lifecycle, and error events are sanitized and bounded.
- The bridge does not change the configured provider or model. SDK-suggested permission updates
  are applied on `always` decisions. Control-plane secrets are excluded from child environments;
  this does not isolate same-UID or privileged processes.
- Unattended mode is opt-in: `CLAUDE_PERMISSION_MODE=bypassPermissions` and
  `BRIDGE_APPROVAL_POLICY=always`. Use only for trusted tasks on a controlled host.
  Explicit SDK safety/organization confirmation, and actual user-input questions, are not ordinary grants.

## Requirements

- Ubuntu service user `ubuntu`
- Node.js 24+
- Claude Code CLI and `@anthropic-ai/claude-agent-sdk` 0.3.318
- Existing Supabase project with the private `coord` schema and a server-side `service_role` key

## Install

~~~bash
git clone https://github.com/gamehack/claude-bridge /opt/claude-bridge
cd /opt/claude-bridge
PATH=/opt/nodejs-v24.21.0/bin:$PATH npm ci
PATH=/opt/nodejs-v24.21.0/bin:$PATH npm test
~~~

Apply `supabase/migrations/20261104000000_claude_bridge.sql` through the existing Supabase SQL
management channel. Do not add `coord` to PostgREST's exposed schemas.

The supplied service template runs as the existing `ubuntu` account and opens no port. Its default
`EnvironmentFile` is `/etc/kilo-bridge/bridge.env`, reusing the already provisioned server-side
Supabase variables without copying their values into this repository:

~~~bash
cd /opt/claude-bridge
NODE_BIN=/opt/nodejs-v24.21.0/bin/node \
  ENV_FILE=/etc/kilo-bridge/bridge.env \
  bash deploy/install-systemd.sh
~~~

See [ChatGPT operations](docs/chatgpt-operations.md) for the command protocol.

## CLI diagnostic fallback

SDK execution is primary. The diagnostic command deliberately never runs automatically after an
uncertain SDK failure, because doing so could duplicate side effects. An operator can run a bounded
Claude CLI JSON check explicitly:

~~~bash
CLAUDE_DIAGNOSTIC_PROMPT='Reply with exactly BRIDGE_OK.' npm run diagnose
~~~

Set `CLAUDE_DIAGNOSTIC_SESSION_ID` to diagnose `--resume`. Output passes through the same sanitizer.

## Development

~~~bash
npm ci
npm run check
npm test
~~~

Environment variables are documented in `.env.example`. `workspace_key` is only a label; every
session directory must be an absolute path and access is governed solely by Ubuntu permissions.

## License

MIT

## Adaptive polling configuration

- `BRIDGE_POLL_INTERVAL_MS`: normal/active and disconnected-Realtime cadence (default 15000 ms; existing environment overrides are preserved).
- `BRIDGE_IDLE_POLL_INTERVAL_MS`: idle cadence (default 60000 ms), effective only with subscribed Realtime, successful database access and no active SDK turn. The cadence is never faster than the normal setting merely because an idle override is smaller; lease scanning can shorten the idle interval.
- Expired-claim scans are rate-limited to once per configured lease duration or 60 seconds, whichever is shorter, subject to tick cadence. Startup orphan reconciliation, atomic claiming and no-replay behavior are unchanged.
- Subscription recovery triggers an immediate durable queue check. Failed database access falls back to the normal cadence without a tight retry loop.
- No schema, SDK, provider, model, or permission-policy changes are required. The default configuration may reuse Kilo's existing environment file; do not change that shared file merely to apply the idle default.
- Before production rollout, test idle request cadence, Realtime wakeups, disconnection recovery, active-turn approval/interrupt behavior and request volume. CI uses synthetic fixtures and does not establish production readiness.
