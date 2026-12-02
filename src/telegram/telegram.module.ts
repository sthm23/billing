import { Module } from '@nestjs/common';
import { OrderModule } from '../order/order.module';
import { RentalModule } from '../rental/rental.module';
import { UserModule } from '../user/user.module';
import { OnlineOrderService } from './online-order.service';
import { OnlineOrdersController } from './online-orders.controller';
import { PublicRentalService } from './public-rental.service';
import { PublicShopController } from './public-shop.controller';
import { PublicShopService } from './public-shop.service';
import { StoreTelegramBotService } from './store-telegram-bot.service';
import { TelegramBotController } from './telegram-bot.controller';
import { TelegramNotifyModule } from './telegram-notify.module';
import { TelegramShopGuard } from './telegram-shop.guard';
import { TelegramWebhookController } from './telegram-webhook.controller';
import { TelegramWebhookService } from './telegram-webhook.service';

/** Telegram shop: the store's own bot (docs/telegram-shop/PLAN.md). */
@Module({
  imports: [OrderModule, UserModule, RentalModule, TelegramNotifyModule],
  controllers: [
    TelegramBotController,
    TelegramWebhookController,
    PublicShopController,
    OnlineOrdersController,
  ],
  providers: [
    StoreTelegramBotService,
    TelegramWebhookService,
    TelegramShopGuard,
    PublicShopService,
    PublicRentalService,
    OnlineOrderService,
  ],
  // Stages 3–4 send requests to the store and answers to customers through these
  // (the bot client, token crypto and config live in TelegramNotifyModule)
  exports: [TelegramNotifyModule],
})
export class TelegramModule {}
