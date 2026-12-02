import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getLoggerToken } from 'nestjs-pino';
import { StoreApplicationStatus } from '@generated/enums';
import { PrismaService } from '@prisma/prisma.service';
import { TelegramBotClient } from '../telegram/telegram-bot.client';
import { PlatformBotConfig } from './platform-bot.config';
import {
  PlatformBotService,
  type PlatformBotUpdate,
  telegramPhone,
} from './platform-bot.service';

const SECRET = 'webhook-secret';
const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const ADMIN_CHAT = '-1001234567890';
const CHAT = 555;
const USER = 555;

const ENV: Record<string, string> = {
  TELEGRAM_PLATFORM_BOT_TOKEN: TOKEN,
  TELEGRAM_PLATFORM_WEBHOOK_SECRET: SECRET,
  PLATFORM_ADMIN_CHAT_ID: ADMIN_CHAT,
};

function app(overrides: Record<string, unknown> = {}) {
  return {
    id: 'app-1',
    number: 1042,
    storeName: 'Ёғоч',
    status: StoreApplicationStatus.PENDING,
    ownerPhone: '+998901234567',
    phoneVerifiedAt: null,
    telegramChatId: null,
    ...overrides,
  };
}

function privateMessage(
  extra: NonNullable<PlatformBotUpdate['message']>,
): PlatformBotUpdate {
  return {
    message: {
      chat: { id: CHAT, type: 'private' },
      from: { id: USER, language_code: 'ru', username: 'sanjar' },
      ...extra,
    },
  };
}

describe('telegramPhone', () => {
  it.each([
    ['998901234567', '+998901234567'],
    ['+998901234567', '+998901234567'],
    ['+998 (90) 123-45-67', '+998901234567'],
  ])('%s → %s', (raw, expected) => {
    expect(telegramPhone(raw)).toBe(expected);
  });

  it('null for nothing', () => {
    expect(telegramPhone(undefined)).toBeNull();
    expect(telegramPhone('')).toBeNull();
  });
});

describe('PlatformBotService', () => {
  let service: PlatformBotService;
  let env: Record<string, string>;
  const prisma = {
    storeApplication: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  };
  const client = { sendWithMarkup: jest.fn() };
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

  async function build() {
    const module = await Test.createTestingModule({
      providers: [
        PlatformBotService,
        PlatformBotConfig,
        { provide: PrismaService, useValue: prisma },
        { provide: TelegramBotClient, useValue: client },
        { provide: ConfigService, useValue: { get: (n: string) => env[n] } },
        { provide: getLoggerToken(PlatformBotService.name), useValue: logger },
      ],
    }).compile();
    service = module.get(PlatformBotService);
  }

  /** Texts sent to the applicant's chat */
  const sentTo = (chat: number | string) =>
    client.sendWithMarkup.mock.calls
      .filter((c) => c[1] === chat)
      .map((c) => ({ text: c[2] as string, markup: c[3] as unknown }));

  beforeEach(async () => {
    jest.resetAllMocks();
    env = { ...ENV };
    client.sendWithMarkup.mockResolvedValue(undefined);
    prisma.storeApplication.update.mockResolvedValue({});
    prisma.storeApplication.updateMany.mockResolvedValue({ count: 1 });
    await build();
  });

  describe('webhook access', () => {
    it('404 when the bot is not configured', async () => {
      env = {};
      await build();

      await expect(service.handleUpdate(SECRET, {})).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it.each([undefined, '', 'wrong-secret', SECRET + 'x'])(
      '403 for the secret %p, and nothing is read or sent',
      async (given) => {
        await expect(
          service.handleUpdate(given, privateMessage({ text: '/start abc' })),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(prisma.storeApplication.findUnique).not.toHaveBeenCalled();
        expect(client.sendWithMarkup).not.toHaveBeenCalled();
      },
    );

    it('stays silent in a group (the admin group)', async () => {
      await service.handleUpdate(SECRET, {
        message: {
          text: '/start abc',
          chat: { id: -100, type: 'supergroup' },
          from: { id: USER },
        },
      });

      expect(client.sendWithMarkup).not.toHaveBeenCalled();
    });

    it('answers ok to an empty update', async () => {
      await expect(service.handleUpdate(SECRET, {})).resolves.toEqual({
        ok: true,
      });
    });
  });

  describe('/start <code>', () => {
    it('binds the chat and asks for the contact with a share-number button', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(app());

      await service.handleUpdate(
        SECRET,
        privateMessage({ text: '/start the-code' }),
      );

      expect(prisma.storeApplication.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { startCode: 'the-code' } }),
      );
      expect(prisma.storeApplication.update).toHaveBeenCalledWith({
        where: { id: 'app-1' },
        data: {
          telegramChatId: String(CHAT),
          telegramUsername: 'sanjar',
          telegramLanguage: 'ru',
        },
      });
      const [message] = sentTo(CHAT);
      expect(message.text).toContain('A-1042');
      expect(message.markup).toMatchObject({
        keyboard: [[{ request_contact: true }]],
      });
    });

    it('answers in Uzbek for an Uzbek Telegram', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(app());

      await service.handleUpdate(SECRET, {
        message: {
          text: '/start the-code',
          chat: { id: CHAT, type: 'private' },
          from: { id: USER, language_code: 'uz' },
        },
      });

      expect(sentTo(CHAT)[0].text).toContain('ariza');
    });

    it('does not write again when the chat is already bound', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(
        app({ telegramChatId: String(CHAT) }),
      );

      await service.handleUpdate(SECRET, privateMessage({ text: '/start c' }));

      expect(prisma.storeApplication.update).not.toHaveBeenCalled();
      expect(sentTo(CHAT)).toHaveLength(1);
    });

    it('unknown code: says the link is not valid and binds nothing', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(null);

      await service.handleUpdate(SECRET, privateMessage({ text: '/start x' }));

      expect(prisma.storeApplication.update).not.toHaveBeenCalled();
      expect(sentTo(CHAT)[0].text).toContain('недействительна');
    });

    it('an approved application is not bound again', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(
        app({ status: StoreApplicationStatus.APPROVED }),
      );

      await service.handleUpdate(SECRET, privateMessage({ text: '/start c' }));

      expect(prisma.storeApplication.update).not.toHaveBeenCalled();
      expect(sentTo(CHAT)[0].text).toContain('одобрена');
    });

    it('a confirmed phone keeps its chat: another chat with the link cannot take it over', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(
        app({ phoneVerifiedAt: new Date(), telegramChatId: '999' }),
      );

      await service.handleUpdate(SECRET, privateMessage({ text: '/start c' }));

      expect(prisma.storeApplication.update).not.toHaveBeenCalled();
      expect(sentTo(CHAT)[0].text).toContain('недействительна');
    });

    it('a confirmed phone on its own chat: says so, no keyboard', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(
        app({ phoneVerifiedAt: new Date(), telegramChatId: String(CHAT) }),
      );

      await service.handleUpdate(SECRET, privateMessage({ text: '/start c' }));

      expect(sentTo(CHAT)[0].text).toContain('уже подтверждён');
      expect(sentTo(CHAT)[0].markup).toBeUndefined();
    });
  });

  describe('shared contact', () => {
    const contact = (phone: string, userId: number = USER) =>
      privateMessage({ contact: { phone_number: phone, user_id: userId } });

    it('confirms the phone when the contact is the sender’s and the number matches, and tells the admins', async () => {
      prisma.storeApplication.findFirst.mockResolvedValue(app());

      await service.handleUpdate(SECRET, contact('998901234567'));

      expect(prisma.storeApplication.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: 'app-1',
          telegramChatId: String(CHAT),
          phoneVerifiedAt: null,
        }),
        data: { phoneVerifiedAt: expect.any(Date) },
      });
      expect(sentTo(CHAT)[0]).toMatchObject({
        text: expect.stringContaining('подтверждён'),
        markup: { remove_keyboard: true },
      });
      expect(sentTo(ADMIN_CHAT)[0].text).toContain('A-1042');
      expect(sentTo(ADMIN_CHAT)[0].text).toContain('подтверждён');
    });

    it('refuses somebody else’s contact (another user id) and confirms nothing', async () => {
      prisma.storeApplication.findFirst.mockResolvedValue(app());

      await service.handleUpdate(SECRET, contact('998901234567', 777));

      expect(prisma.storeApplication.updateMany).not.toHaveBeenCalled();
      expect(sentTo(CHAT)[0].text).toContain('собственный');
      expect(sentTo(CHAT)[0].markup).toMatchObject({
        keyboard: [[{ request_contact: true }]],
      });
    });

    it('refuses a contact without a user id (typed by hand)', async () => {
      await service.handleUpdate(
        SECRET,
        privateMessage({ contact: { phone_number: '998901234567' } }),
      );

      expect(prisma.storeApplication.updateMany).not.toHaveBeenCalled();
    });

    it('a number that differs from the application is not confirmed, and the number is not echoed', async () => {
      prisma.storeApplication.findFirst.mockResolvedValue(app());

      await service.handleUpdate(SECRET, contact('998909998877'));

      expect(prisma.storeApplication.updateMany).not.toHaveBeenCalled();
      expect(sentTo(CHAT)[0].text).toContain('не совпадает');
      expect(sentTo(CHAT)[0].text).not.toContain('901234567');
      expect(sentTo(ADMIN_CHAT)).toHaveLength(0);
    });

    it('a chat with no application gets the greeting', async () => {
      prisma.storeApplication.findFirst.mockResolvedValue(null);

      await service.handleUpdate(SECRET, contact('998901234567'));

      expect(prisma.storeApplication.updateMany).not.toHaveBeenCalled();
      expect(sentTo(CHAT)[0].text).toContain('бот STHM');
    });

    it('an already confirmed phone is not confirmed twice and the admins are not pinged again', async () => {
      prisma.storeApplication.findFirst.mockResolvedValue(
        app({ phoneVerifiedAt: new Date() }),
      );

      await service.handleUpdate(SECRET, contact('998901234567'));

      expect(prisma.storeApplication.updateMany).not.toHaveBeenCalled();
      expect(sentTo(ADMIN_CHAT)).toHaveLength(0);
    });

    it('does not ping the admins when the application changed under us (count 0)', async () => {
      prisma.storeApplication.findFirst.mockResolvedValue(app());
      prisma.storeApplication.updateMany.mockResolvedValue({ count: 0 });

      await service.handleUpdate(SECRET, contact('998901234567'));

      expect(sentTo(ADMIN_CHAT)).toHaveLength(0);
    });
  });

  describe('other messages', () => {
    it('asks again for the contact while the phone is not confirmed', async () => {
      prisma.storeApplication.findFirst.mockResolvedValue(app());

      await service.handleUpdate(SECRET, privateMessage({ text: 'hello' }));

      expect(sentTo(CHAT)[0].markup).toMatchObject({
        keyboard: [[{ request_contact: true }]],
      });
    });

    it('says what the bot is for when there is nothing to confirm', async () => {
      prisma.storeApplication.findFirst.mockResolvedValue(null);

      await service.handleUpdate(SECRET, privateMessage({ text: '/start' }));

      expect(sentTo(CHAT)[0].text).toContain('бот STHM');
    });
  });

  describe('failures', () => {
    it('answers ok even if Telegram refuses the reply (it must not retry)', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(app());
      client.sendWithMarkup.mockRejectedValue(new Error('blocked'));

      await expect(
        service.handleUpdate(SECRET, privateMessage({ text: '/start c' })),
      ).resolves.toEqual({ ok: true });
      expect(logger.warn).toHaveBeenCalled();
    });

    it('the token never reaches the log', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(app());
      client.sendWithMarkup.mockRejectedValue(new Error('blocked'));

      await service.handleUpdate(SECRET, privateMessage({ text: '/start c' }));

      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(TOKEN);
    });
  });

  describe('admin notifications', () => {
    it('sends a new application to the admin chat: number, store, owner — no phone, no address', async () => {
      await service.notifyNewApplication({
        number: 1042,
        storeName: 'Ёғоч',
        ownerFullName: 'Тухтамишев Санжар',
      });

      const [call] = client.sendWithMarkup.mock.calls;
      expect(call[0]).toBe(TOKEN);
      expect(call[1]).toBe(ADMIN_CHAT);
      expect(call[2]).toContain('A-1042');
      expect(call[2]).toContain('Ёғоч');
      expect(call[2]).not.toMatch(/\+?998\d/);
    });

    it('a resubmitted application is announced as such', async () => {
      await service.notifyResubmitted({
        number: 1042,
        storeName: 'Ёғоч',
        ownerFullName: 'x',
      });

      expect(client.sendWithMarkup.mock.calls[0][2]).toContain('повторно');
    });

    it('never throws when Telegram is down', async () => {
      client.sendWithMarkup.mockRejectedValue(new Error('down'));

      await expect(service.notifyAdmins('text')).resolves.toBeUndefined();
    });

    it('sends nothing when the admin chat or the bot is not configured', async () => {
      env = { ...ENV, PLATFORM_ADMIN_CHAT_ID: '' };
      await build();

      await service.notifyAdmins('text');

      expect(client.sendWithMarkup).not.toHaveBeenCalled();
    });
  });
});
