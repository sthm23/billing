import { timingSafeEqual } from 'node:crypto';
import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { StoreApplicationStatus } from '@generated/enums';
import { PrismaService } from '@prisma/prisma.service';
import {
  type ReplyMarkup,
  TelegramBotClient,
} from '../telegram/telegram-bot.client';
import { PlatformBotConfig } from './platform-bot.config';
import {
  ADMIN_TEXTS,
  APPLICANT_TEXTS,
  PLATFORM_BOT_TEXTS,
  type PlatformBotLanguage,
  type PlatformBotTexts,
} from './platform-bot.texts';

/** The part of a Telegram update we read. Untrusted: every field may be missing. */
export interface PlatformBotUpdate {
  message?: {
    text?: string;
    chat?: { id?: number; type?: string };
    from?: { id?: number; language_code?: string; username?: string };
    contact?: { phone_number?: string; user_id?: number };
  };
}

/** `/start`, `/start code`, `/start@bot code` */
const START_COMMAND = /^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/;
/** Statuses in which the applicant still talks to the bot */
const OPEN_STATUSES = [
  StoreApplicationStatus.PENDING,
  StoreApplicationStatus.REJECTED,
];

/** How the answer about the decision reached the applicant */
export type ApplicantNotice = 'SENT' | 'NO_CHAT' | 'FAILED';

/** Where the answer goes */
export interface ApplicantChat {
  telegramChatId: string | null;
  telegramLanguage: string | null;
}

/** The data the admin messages need */
export interface ApplicationNotice {
  number: number;
  storeName: string;
  ownerFullName: string;
}

/** «A-1042» */
export const applicationLabel = (number: number): string => `A-${number}`;

/** Telegram sends «998901234567» (sometimes with «+»); the application stores «+998…» */
export function telegramPhone(raw: string | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '');

  return digits ? `+${digits}` : null;
}

/**
 * The platform bot (@sthm23_bot, docs/store-registration/PLAN.md, stage 2): binds the
 * applicant's chat to the application by the one-time `/start <code>` link and confirms the
 * phone through Telegram's own «share contact» button — the contact must be the sender's
 * (`contact.user_id == from.id`) and its number must equal the number in the application.
 * Also tells the admin group about applications. Telegram retries on any non-2xx answer, so
 * after the secret check every update is answered `ok`, even if a reply fails.
 */
@Injectable()
export class PlatformBotService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly client: TelegramBotClient,
    private readonly config: PlatformBotConfig,
    @InjectPinoLogger(PlatformBotService.name)
    private readonly logger: PinoLogger,
  ) {}

  async handleUpdate(
    secret: string | undefined,
    update: PlatformBotUpdate,
  ): Promise<{ ok: true }> {
    const expected = this.config.webhookSecret;
    // Not configured: the endpoint does not exist for the outside world
    if (!expected || !this.config.token) throw new NotFoundException();
    if (!this.secretMatches(expected, secret)) throw new ForbiddenException();

    const message = update.message;
    const chatId = message?.chat?.id;
    const userId = message?.from?.id;
    // Only private chats: the bot also sits in the admin group and must stay silent there
    if (
      message?.chat?.type !== 'private' ||
      chatId === undefined ||
      userId === undefined
    ) {
      return { ok: true };
    }

    const lang = language(message.from?.language_code);
    const texts = PLATFORM_BOT_TEXTS[lang];
    try {
      if (message.contact) {
        await this.onContact(chatId, userId, message.contact, texts);
      } else {
        const command = message.text ? START_COMMAND.exec(message.text) : null;
        if (command?.[1]) {
          await this.onStart(
            chatId,
            message.from?.username,
            command[1],
            texts,
            lang,
          );
        } else {
          await this.onOther(chatId, texts);
        }
      }
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : 'unknown' },
        'Platform bot update failed',
      );
    }

    return { ok: true };
  }

  /** A message to the admin group. Never throws: a Telegram outage must not break the caller. */
  async notifyAdmins(text: string): Promise<void> {
    const token = this.config.token;
    const chat = this.config.adminChatId;
    if (!token || !chat) return;
    try {
      await this.client.sendWithMarkup(token, chat, text);
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : 'unknown' },
        'Admin chat notification failed',
      );
    }
  }

  /** Tell the applicant the store is approved (their login; the password is never sent) */
  notifyApproved(
    app: ApplicantChat & { number: number; storeName: string },
    login: string,
  ): Promise<ApplicantNotice> {
    return this.toApplicant(app, (t) =>
      t.approved(applicationLabel(app.number), app.storeName, login),
    );
  }

  /** Tell the applicant what to fix (the admin's reason, plain text) */
  notifyRejected(
    app: ApplicantChat & { number: number },
    reason: string,
  ): Promise<ApplicantNotice> {
    return this.toApplicant(app, (t) =>
      t.rejected(applicationLabel(app.number), reason),
    );
  }

  /** SENT, NO_CHAT (the applicant never opened the bot) or FAILED. Never throws. */
  private async toApplicant(
    app: ApplicantChat,
    text: (t: (typeof APPLICANT_TEXTS)[PlatformBotLanguage]) => string,
  ): Promise<ApplicantNotice> {
    const token = this.config.token;
    if (!app.telegramChatId || !token) return 'NO_CHAT';
    const t = APPLICANT_TEXTS[app.telegramLanguage === 'uz' ? 'uz' : 'ru'];
    try {
      await this.client.sendWithMarkup(
        token,
        app.telegramChatId,
        text(t),
        REMOVE_KEYBOARD,
      );

      return 'SENT';
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : 'unknown' },
        'Applicant notification failed',
      );

      return 'FAILED';
    }
  }

  notifyNewApplication(app: ApplicationNotice): Promise<void> {
    return this.notifyAdmins(
      ADMIN_TEXTS.newApplication(
        applicationLabel(app.number),
        app.storeName,
        app.ownerFullName,
      ),
    );
  }

  notifyResubmitted(app: ApplicationNotice): Promise<void> {
    return this.notifyAdmins(
      ADMIN_TEXTS.resubmitted(applicationLabel(app.number), app.storeName),
    );
  }

  /** `/start <code>`: bind this chat to the application and ask for the contact */
  private async onStart(
    chatId: number,
    username: string | undefined,
    code: string,
    texts: PlatformBotTexts,
    lang: PlatformBotLanguage,
  ): Promise<void> {
    const app = await this.prisma.storeApplication.findUnique({
      where: { startCode: code },
      select: {
        id: true,
        number: true,
        storeName: true,
        status: true,
        phoneVerifiedAt: true,
        telegramChatId: true,
      },
    });
    if (!app) {
      await this.reply(chatId, texts.unknownCode);

      return;
    }
    if (app.status === StoreApplicationStatus.APPROVED) {
      await this.reply(chatId, texts.alreadyApproved);

      return;
    }

    const chat = String(chatId);
    // A confirmed phone keeps its chat: someone who got hold of the link cannot take the answers over
    if (app.phoneVerifiedAt && app.telegramChatId !== chat) {
      await this.reply(chatId, texts.unknownCode);

      return;
    }
    if (app.telegramChatId !== chat) {
      await this.prisma.storeApplication.update({
        where: { id: app.id },
        data: {
          telegramChatId: chat,
          telegramUsername: username ?? null,
          telegramLanguage: lang,
        },
      });
    }
    if (app.phoneVerifiedAt) {
      await this.reply(chatId, texts.alreadyVerified);

      return;
    }

    await this.reply(
      chatId,
      texts.shareIntro(applicationLabel(app.number), app.storeName),
      contactKeyboard(texts),
    );
  }

  /** The user pressed «share number» */
  private async onContact(
    chatId: number,
    userId: number,
    contact: { phone_number?: string; user_id?: number },
    texts: PlatformBotTexts,
  ): Promise<void> {
    // A forwarded or hand-made contact has another (or no) user id
    if (contact.user_id !== userId) {
      await this.reply(chatId, texts.notOwnContact, contactKeyboard(texts));

      return;
    }

    const app = await this.boundApplication(chatId);
    if (!app) {
      await this.reply(chatId, texts.hello);

      return;
    }
    if (app.phoneVerifiedAt) {
      await this.reply(chatId, texts.alreadyVerified, REMOVE_KEYBOARD);

      return;
    }
    if (telegramPhone(contact.phone_number) !== app.ownerPhone) {
      await this.reply(chatId, texts.phoneMismatch, contactKeyboard(texts));

      return;
    }

    // Only the application the chat is still bound to, and only once
    const result = await this.prisma.storeApplication.updateMany({
      where: {
        id: app.id,
        telegramChatId: String(chatId),
        phoneVerifiedAt: null,
        status: { in: OPEN_STATUSES },
      },
      data: { phoneVerifiedAt: new Date() },
    });
    await this.reply(chatId, texts.verified, REMOVE_KEYBOARD);
    if (result.count === 1) {
      this.logger.info(
        { applicationId: app.id, number: app.number },
        'Applicant phone confirmed in Telegram',
      );
      await this.notifyAdmins(
        ADMIN_TEXTS.phoneVerified(applicationLabel(app.number)),
      );
    }
  }

  /** Any other message: ask again for the contact, or say what the bot is for */
  private async onOther(
    chatId: number,
    texts: PlatformBotTexts,
  ): Promise<void> {
    const app = await this.boundApplication(chatId);
    if (app && !app.phoneVerifiedAt) {
      await this.reply(chatId, texts.pleaseShare, contactKeyboard(texts));

      return;
    }

    await this.reply(chatId, texts.hello);
  }

  /** The latest open application of this chat */
  private boundApplication(chatId: number) {
    return this.prisma.storeApplication.findFirst({
      where: {
        telegramChatId: String(chatId),
        status: { in: OPEN_STATUSES },
      },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        number: true,
        ownerPhone: true,
        phoneVerifiedAt: true,
      },
    });
  }

  private reply(
    chatId: number,
    text: string,
    markup?: ReplyMarkup,
  ): Promise<void> {
    // Checked in `handleUpdate`; the token never reaches a log line
    return this.client.sendWithMarkup(
      this.config.token ?? '',
      chatId,
      text,
      markup,
    );
  }

  private secretMatches(expected: string, given: string | undefined): boolean {
    if (!given) return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(given);

    return a.length === b.length && timingSafeEqual(a, b);
  }
}

const REMOVE_KEYBOARD: ReplyMarkup = { remove_keyboard: true };

function contactKeyboard(texts: PlatformBotTexts): ReplyMarkup {
  return {
    keyboard: [[{ text: texts.shareButton, request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

function language(code: string | undefined): PlatformBotLanguage {
  return code?.toLowerCase().startsWith('uz') ? 'uz' : 'ru';
}
