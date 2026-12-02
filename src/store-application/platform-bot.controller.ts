import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { WEBHOOK_SECRET_HEADER } from '../telegram/telegram.constants';
import {
  type PlatformBotUpdate,
  PlatformBotService,
} from './platform-bot.service';

/**
 * PUBLIC (no JWT): Telegram calls it. The caller is proven by the secret header set in
 * `setWebhook` (`npm run platform-bot:webhook`); not configured → 404.
 */
@Controller('telegram-platform/webhook')
export class PlatformBotController {
  constructor(private readonly service: PlatformBotService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  handle(
    @Headers(WEBHOOK_SECRET_HEADER) secret: string | undefined,
    @Body() update: PlatformBotUpdate,
  ): Promise<{ ok: true }> {
    return this.service.handleUpdate(secret, update ?? {});
  }
}
