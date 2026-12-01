import { Module } from '@nestjs/common';
import { OnlineOrderNotifier } from './online-order-notifier.service';
import { TelegramBotClient } from './telegram-bot.client';
import { TelegramConfig } from './telegram.config';
import { TokenCryptoService } from './token-crypto.service';

/**
 * The bot client and what it needs, with no dependency on the order or rental
 * modules: they import this one to tell customers about their orders, while
 * `TelegramModule` itself imports them.
 */
@Module({
  providers: [
    TelegramConfig,
    TokenCryptoService,
    TelegramBotClient,
    OnlineOrderNotifier,
  ],
  exports: [
    TelegramConfig,
    TokenCryptoService,
    TelegramBotClient,
    OnlineOrderNotifier,
  ],
})
export class TelegramNotifyModule {}
