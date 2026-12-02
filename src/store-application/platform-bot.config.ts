import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const DEFAULT_BOT_USERNAME = 'sthm23_bot';
const WEBHOOK_PATH = '/api/telegram-platform/webhook';

/**
 * The platform bot (@sthm23_bot): one bot of STHM itself, unlike the bots of the stores
 * (docs/store-registration/PLAN.md, stage 2). Settings come from the environment:
 * - `TELEGRAM_PLATFORM_BOT_TOKEN` — token from @BotFather;
 * - `TELEGRAM_PLATFORM_WEBHOOK_SECRET` — `secret_token` of the webhook (checked on every call);
 * - `PLATFORM_ADMIN_CHAT_ID` — private admin group the bot is a member of (new applications);
 * - `TELEGRAM_PLATFORM_BOT_USERNAME` — optional, default `sthm23_bot`;
 * - `TELEGRAM_WEBHOOK_BASE_URL` — shared with the store bots (only the script that sets the webhook uses it).
 * Without the token and the secret the API still starts: applications are accepted and wait
 * in the admin list, the bot just does not answer.
 */
@Injectable()
export class PlatformBotConfig {
  constructor(private readonly config: ConfigService) {}

  get token(): string | null {
    return this.read('TELEGRAM_PLATFORM_BOT_TOKEN');
  }

  get webhookSecret(): string | null {
    return this.read('TELEGRAM_PLATFORM_WEBHOOK_SECRET');
  }

  /** Chat of the admins (a group id such as -1001234567890), or null */
  get adminChatId(): string | null {
    return this.read('PLATFORM_ADMIN_CHAT_ID');
  }

  get botUsername(): string {
    return (
      this.read('TELEGRAM_PLATFORM_BOT_USERNAME')?.replace(/^@/, '') ??
      DEFAULT_BOT_USERNAME
    );
  }

  isConfigured(): boolean {
    return this.token !== null && this.webhookSecret !== null;
  }

  /** `t.me/<bot>?start=<code>` */
  startLink(startCode: string): string {
    return `https://t.me/${this.botUsername}?start=${startCode}`;
  }

  /** Public address Telegram calls (`/api` is the global prefix) */
  webhookUrl(): string | null {
    const base = this.read('TELEGRAM_WEBHOOK_BASE_URL');

    return base ? `${base.replace(/\/+$/, '')}${WEBHOOK_PATH}` : null;
  }

  private read(name: string): string | null {
    const value = this.config.get<string>(name)?.trim();

    return value ? value : null;
  }
}
