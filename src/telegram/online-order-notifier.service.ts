import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '@prisma/prisma.service';
import { TelegramBotClient } from './telegram-bot.client';
import { CUSTOMER_TEXTS } from './telegram.constants';
import { TokenCryptoService } from './token-crypto.service';

/**
 * Tells a Telegram-shop customer that the store cancelled the order made from his
 * request. Used by `OrderService` and `RentalService`, so it depends on nothing but
 * Prisma and the bot client (the module imports neither of them — no cycle).
 * Best effort: a missing bot, a blocked bot or a Telegram error never fails the cancel.
 */
@Injectable()
export class OnlineOrderNotifier {
  constructor(
    private readonly prisma: PrismaService,
    private readonly client: TelegramBotClient,
    private readonly crypto: TokenCryptoService,
    @InjectPinoLogger(OnlineOrderNotifier.name)
    private readonly logger: PinoLogger,
  ) {}

  /**
   * Orders made in the shop only (an `OnlineOrder` points at the order); a POS order
   * has none and nothing is sent. Returns whether the customer was told.
   */
  async orderCancelled(orderId: string): Promise<boolean> {
    try {
      const request = await this.prisma.onlineOrder.findUnique({
        where: { orderId },
        select: { storeId: true, number: true, telegramUserId: true },
      });
      if (!request) return false;
      const bot = await this.prisma.storeTelegramBot.findUnique({
        where: { storeId: request.storeId },
        select: { botTokenEnc: true, store: { select: { name: true } } },
      });
      if (!bot) return false;
      await this.client.sendMessage(
        this.crypto.decrypt(bot.botTokenEnc),
        request.telegramUserId,
        CUSTOMER_TEXTS.cancelled(request.number, bot.store.name),
      );

      return true;
    } catch (error) {
      this.logger.warn(
        { orderId, err: error instanceof Error ? error.message : 'unknown' },
        'Could not tell the customer the order was cancelled',
      );

      return false;
    }
  }
}
