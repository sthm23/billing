/**
 * Points the platform bot (@sthm23_bot) at this API. Run ONCE on the server after the three
 * variables are in `.env`, and again if the public address changes:
 *
 *   npm run platform-bot:webhook
 *
 * Needs TELEGRAM_PLATFORM_BOT_TOKEN, TELEGRAM_PLATFORM_WEBHOOK_SECRET and
 * TELEGRAM_WEBHOOK_BASE_URL (docs/store-registration/PLAN.md, stage 2). Prints the bot name and
 * the webhook address — never the token. It is a script, not a start-up hook, so that a dev
 * machine with a copy of `.env` cannot take the production webhook over by starting the API.
 */
import 'dotenv/config';

const API = (
  process.env.TELEGRAM_API_URL ?? 'https://api.telegram.org'
).replace(/\/+$/, '');

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`${name} is not set`);
    process.exit(1);
  }

  return value;
}

async function call<T>(
  token: string,
  method: string,
  params: object = {},
): Promise<T> {
  const response = await fetch(`${API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(10_000),
  });
  const reply = (await response.json()) as {
    ok: boolean;
    result?: T;
    description?: string;
  };
  if (!reply.ok) {
    // The method name only: the URL contains the token
    throw new Error(
      `${method} failed: ${reply.description ?? response.status}`,
    );
  }

  return reply.result as T;
}

async function main(): Promise<void> {
  const token = required('TELEGRAM_PLATFORM_BOT_TOKEN');
  const secret = required('TELEGRAM_PLATFORM_WEBHOOK_SECRET');
  const base = required('TELEGRAM_WEBHOOK_BASE_URL').replace(/\/+$/, '');
  const url = `${base}/api/telegram-platform/webhook`;

  if (!/^https:\/\//.test(url)) {
    console.error('The webhook address must be HTTPS');
    process.exit(1);
  }
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
    console.error(
      'The secret may contain only A-Z a-z 0-9 _ - (Telegram rule), 1-256 characters',
    );
    process.exit(1);
  }

  const me = await call<{ username?: string }>(token, 'getMe');
  await call(token, 'setWebhook', {
    url,
    secret_token: secret,
    allowed_updates: ['message'],
    // Keep the updates that arrived while the address was being changed
    drop_pending_updates: false,
  });
  const info = await call<{ url?: string; last_error_message?: string }>(
    token,
    'getWebhookInfo',
  );

  console.log(`Bot: @${me.username ?? '?'}`);
  console.log(`Webhook: ${info.url ?? '(none)'}`);
  if (info.last_error_message)
    console.log(`Last Telegram error: ${info.last_error_message}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'unknown error');
  process.exit(1);
});
