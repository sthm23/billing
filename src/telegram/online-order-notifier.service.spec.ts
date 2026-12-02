import type { PinoLogger } from 'nestjs-pino';
import type { PrismaService } from '@prisma/prisma.service';
import { OnlineOrderNotifier } from './online-order-notifier.service';
import type { TelegramBotClient } from './telegram-bot.client';
import type { TokenCryptoService } from './token-crypto.service';

const ORDER = 'order-1';

describe('OnlineOrderNotifier', () => {
  const prisma = {
    onlineOrder: { findUnique: jest.fn() },
    storeTelegramBot: { findUnique: jest.fn() },
  };
  const client = { sendMessage: jest.fn() };
  const crypto = { decrypt: jest.fn() };
  const logger = { warn: jest.fn() };
  let notifier: OnlineOrderNotifier;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.onlineOrder.findUnique.mockResolvedValue({
      storeId: 'store',
      number: 7,
      telegramUserId: '555',
    });
    prisma.storeTelegramBot.findUnique.mockResolvedValue({
      botTokenEnc: 'enc',
      store: { name: 'Salon' },
    });
    crypto.decrypt.mockReturnValue('bot-token');
    client.sendMessage.mockResolvedValue(undefined);
    notifier = new OnlineOrderNotifier(
      prisma as unknown as PrismaService,
      client as unknown as TelegramBotClient,
      crypto as unknown as TokenCryptoService,
      logger as unknown as PinoLogger,
    );
  });

  it('tells the customer of a shop order through the store bot, in ru and uz', async () => {
    await expect(notifier.orderCancelled(ORDER)).resolves.toBe(true);

    expect(prisma.onlineOrder.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orderId: ORDER } }),
    );
    const [token, chat, text] = client.sendMessage.mock.calls[0] as string[];
    expect(token).toBe('bot-token');
    expect(chat).toBe('555');
    expect(text).toContain('№7');
    expect(text).toContain('отменён');
    expect(text).toContain('bekor qilindi');
    expect(text).toContain('Salon');
  });

  it('sends nothing for an order that did not come from the shop', async () => {
    prisma.onlineOrder.findUnique.mockResolvedValue(null);

    await expect(notifier.orderCancelled(ORDER)).resolves.toBe(false);
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it('sends nothing when the store has no bot', async () => {
    prisma.storeTelegramBot.findUnique.mockResolvedValue(null);

    await expect(notifier.orderCancelled(ORDER)).resolves.toBe(false);
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it('never throws when Telegram refuses (bot blocked)', async () => {
    client.sendMessage.mockRejectedValue(new Error('bot was blocked'));

    await expect(notifier.orderCancelled(ORDER)).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalled();
  });
});
