import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import type { Prisma } from '@generated/client';
import { BusinessKind, StoreApplicationStatus } from '@generated/enums';
import { PrismaService } from '@prisma/prisma.service';
import { HashingHelper } from '@shared/helper/hash.helper';
import {
  hashSecret,
  loginCandidates,
  newSecret,
  secretMatches,
} from './application-secrets';
import { PlatformBotConfig } from './platform-bot.config';
import { PlatformBotService } from './platform-bot.service';
import type {
  CreateStoreApplicationDto,
  UpdateStoreApplicationDto,
} from './dto/store-application.dto';

/** Machine-readable `code` of the 409 answers; the clients translate them */
export const APPLICATION_ERROR = {
  /** The phone already has an application under review */
  PENDING: 'APPLICATION_PENDING',
  /** The login belongs to an account or to an application under review */
  LOGIN_TAKEN: 'LOGIN_TAKEN',
  /** Only a rejected application can be edited */
  NOT_EDITABLE: 'APPLICATION_NOT_EDITABLE',
} as const;

const PASSWORD_SALT_ROUNDS = 10;
const STATUS_TOKEN_BYTES = 32;
const START_CODE_BYTES = 16;
const SUGGESTIONS = 3;
/** Serializes the «one PENDING application per phone / login» checks of all requests */
const APPLICATION_LOCK_KEY = 7_001;

/** The editable form of an application (what the applicant typed, no password) */
export interface ApplicationForm {
  storeName: string;
  businessKind: BusinessKind;
  city: string;
  address: string;
  inn: string | null;
  ownerFullName: string;
  ownerPhone: string;
  login: string;
  comment: string | null;
}

/** POST answer. The token is shown once: the device keeps it to read the status */
export interface CreatedApplication {
  id: string;
  number: number;
  statusToken: string;
  botLink: string;
}

/** GET answer: only for the holder of the status token */
export interface ApplicationStatusView {
  id: string;
  number: number;
  status: StoreApplicationStatus;
  storeName: string;
  ownerFullName: string;
  createdAt: Date;
  reviewedAt: Date | null;
  /** The phone was confirmed in the bot */
  phoneVerified: boolean;
  /** The applicant opened the bot (the answer will arrive in Telegram) */
  botLinked: boolean;
  /** Not given once the application is approved */
  botLink: string | null;
  rejection: { reason: string | null; fields: string[] } | null;
  /** The login to sign in with — only for an approved application */
  login: string | null;
  /** Prefill for «fix the application» — only for a rejected one */
  form: ApplicationForm | null;
}

/**
 * Public self-registration of a store (docs/store-registration/PLAN.md, stage 1). An
 * application creates NO user, store or role — only a row that an admin reviews later
 * (approval is stage 3). Nothing here reveals whether a phone already has an account.
 */
@Injectable()
export class StoreApplicationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bot: PlatformBotConfig,
    private readonly platformBot: PlatformBotService,
    @InjectPinoLogger(StoreApplicationService.name)
    private readonly logger: PinoLogger,
  ) {}

  async create(dto: CreateStoreApplicationDto): Promise<CreatedApplication> {
    // The global ValidationPipe does not transform: normalize what the handler got
    const form = normalizeForm(dto);
    const passwordHash = await HashingHelper.hash(
      dto.password,
      PASSWORD_SALT_ROUNDS,
    );
    const statusToken = newSecret(STATUS_TOKEN_BYTES);
    const startCode = newSecret(START_CODE_BYTES);

    const created = await this.prisma.$transaction(async (tx) => {
      await this.lock(tx);
      await this.assertPhoneFree(tx, form.ownerPhone);
      await this.assertLoginFree(tx, form.login);

      return tx.storeApplication.create({
        data: {
          ...form,
          passwordHash,
          startCode,
          statusTokenHash: hashSecret(statusToken),
        },
        select: { id: true, number: true },
      });
    });

    this.logger.info(
      { applicationId: created.id, number: created.number },
      'Store application received',
    );
    // Not awaited: the answer to the applicant must not wait for Telegram (it never throws)
    void this.platformBot.notifyNewApplication({
      number: created.number,
      storeName: form.storeName,
      ownerFullName: form.ownerFullName,
    });

    return {
      id: created.id,
      number: created.number,
      statusToken,
      botLink: this.botLink(startCode),
    };
  }

  async getStatus(
    id: string,
    statusToken: string | undefined,
  ): Promise<ApplicationStatusView> {
    const app = await this.findForToken(id, statusToken);
    const rejected = app.status === StoreApplicationStatus.REJECTED;
    const approved = app.status === StoreApplicationStatus.APPROVED;

    return {
      id: app.id,
      number: app.number,
      status: app.status,
      storeName: app.storeName,
      ownerFullName: app.ownerFullName,
      createdAt: app.createdAt,
      reviewedAt: app.reviewedAt,
      phoneVerified: app.phoneVerifiedAt !== null,
      botLinked: app.telegramChatId !== null,
      botLink: approved ? null : this.botLink(app.startCode),
      rejection: rejected
        ? { reason: app.rejectReason, fields: app.rejectFields }
        : null,
      login: approved ? app.login : null,
      form: rejected
        ? {
            storeName: app.storeName,
            businessKind: app.businessKind,
            city: app.city,
            address: app.address,
            inn: app.inn,
            ownerFullName: app.ownerFullName,
            ownerPhone: app.ownerPhone,
            login: app.login,
            comment: app.comment,
          }
        : null,
    };
  }

  /** «Fix the application»: a rejected one goes back to PENDING, the number stays */
  async update(
    id: string,
    statusToken: string | undefined,
    dto: UpdateStoreApplicationDto,
  ): Promise<ApplicationStatusView> {
    const app = await this.findForToken(id, statusToken);
    if (app.status !== StoreApplicationStatus.REJECTED) {
      throw new ConflictException({
        code: APPLICATION_ERROR.NOT_EDITABLE,
        message: 'Only a rejected application can be edited',
      });
    }

    const changes = normalizeChanges(dto);
    const passwordHash = dto.password
      ? await HashingHelper.hash(dto.password, PASSWORD_SALT_ROUNDS)
      : undefined;
    const phone = changes.ownerPhone ?? app.ownerPhone;
    const login = changes.login ?? app.login;
    const phoneChanged = phone !== app.ownerPhone;

    await this.prisma.$transaction(async (tx) => {
      await this.lock(tx);
      await this.assertPhoneFree(tx, phone, id);
      await this.assertLoginFree(tx, login, id);

      // Atomic: two parallel edits (or an edit during a review) cannot both win
      const result = await tx.storeApplication.updateMany({
        where: { id, status: StoreApplicationStatus.REJECTED },
        data: {
          ...changes,
          ...(passwordHash ? { passwordHash } : {}),
          status: StoreApplicationStatus.PENDING,
          rejectReason: null,
          rejectFields: [],
          reviewedById: null,
          reviewedAt: null,
          // A new number has to be confirmed in the bot again
          ...(phoneChanged ? { phoneVerifiedAt: null } : {}),
        },
      });
      if (result.count !== 1) {
        throw new ConflictException({
          code: APPLICATION_ERROR.NOT_EDITABLE,
          message: 'Only a rejected application can be edited',
        });
      }
    });

    this.logger.info(
      { applicationId: id, number: app.number },
      'Store application resubmitted',
    );
    void this.platformBot.notifyResubmitted({
      number: app.number,
      storeName: changes.storeName ?? app.storeName,
      ownerFullName: changes.ownerFullName ?? app.ownerFullName,
    });

    return this.getStatus(id, statusToken);
  }

  /** The caller must hold the status token; any miss is the same 404 (no probing) */
  private async findForToken(id: string, statusToken: string | undefined) {
    const app = await this.prisma.storeApplication.findUnique({
      where: { id },
    });
    if (
      !app ||
      !statusToken ||
      !secretMatches(statusToken, app.statusTokenHash)
    ) {
      throw new NotFoundException('Application not found');
    }

    return app;
  }

  private async lock(tx: Prisma.TransactionClient): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${APPLICATION_LOCK_KEY})`;
  }

  /** One application under review per phone (the owner of a store is the phone) */
  private async assertPhoneFree(
    tx: Prisma.TransactionClient,
    phone: string,
    exceptId?: string,
  ): Promise<void> {
    const pending = await tx.storeApplication.findFirst({
      where: {
        ownerPhone: phone,
        status: StoreApplicationStatus.PENDING,
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (pending) {
      throw new ConflictException({
        code: APPLICATION_ERROR.PENDING,
        message: 'An application for this phone is already under review',
      });
    }
  }

  private async assertLoginFree(
    tx: Prisma.TransactionClient,
    login: string,
    exceptId?: string,
  ): Promise<void> {
    if (!(await this.isLoginTaken(tx, [login], exceptId)).has(norm(login))) {
      return;
    }

    throw new ConflictException({
      code: APPLICATION_ERROR.LOGIN_TAKEN,
      message: 'Login is already taken',
      suggestions: await this.suggestLogins(tx, login, exceptId),
    });
  }

  /** A few free variants of the wanted login (the same rule: letters, digits, `.`, `_`) */
  private async suggestLogins(
    tx: Prisma.TransactionClient,
    login: string,
    exceptId?: string,
  ): Promise<string[]> {
    const candidates = loginCandidates(login);
    const taken = await this.isLoginTaken(tx, candidates, exceptId);

    return candidates.filter((c) => !taken.has(norm(c))).slice(0, SUGGESTIONS);
  }

  /** Lower-cased logins among `logins` that belong to an account or a pending application */
  private async isLoginTaken(
    tx: Prisma.TransactionClient,
    logins: string[],
    exceptId?: string,
  ): Promise<Set<string>> {
    const insensitive = logins.map((login) => ({
      login: { equals: login, mode: 'insensitive' as const },
    }));
    const accounts = await tx.authAccount.findMany({
      where: { OR: insensitive },
      select: { login: true },
    });
    const applications = await tx.storeApplication.findMany({
      where: {
        OR: insensitive,
        status: StoreApplicationStatus.PENDING,
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { login: true },
    });

    return new Set([...accounts, ...applications].map((r) => norm(r.login)));
  }

  private botLink(startCode: string): string {
    return this.bot.startLink(startCode);
  }
}

const norm = (login: string): string => login.toLowerCase();

const collapse = (v: string): string => v.trim();

const phoneOf = (v: string): string => v.replace(/[\s()-]/g, '');

const innOf = (v: string | undefined): string | null => {
  const digits = (v ?? '').replace(/\s/g, '');

  return digits === '' ? null : digits;
};

const textOrNull = (v: string | undefined): string | null => {
  const text = (v ?? '').trim();

  return text === '' ? null : text;
};

function normalizeForm(dto: CreateStoreApplicationDto): ApplicationForm {
  return {
    storeName: collapse(dto.storeName),
    businessKind: dto.businessKind,
    city: dto.city,
    address: collapse(dto.address),
    inn: innOf(dto.inn),
    ownerFullName: collapse(dto.ownerFullName),
    ownerPhone: phoneOf(dto.ownerPhone),
    login: collapse(dto.login),
    comment: textOrNull(dto.comment),
  };
}

/** Only the fields that were sent; `inn` / `comment` sent empty are cleared */
function normalizeChanges(
  dto: UpdateStoreApplicationDto,
): Partial<ApplicationForm> {
  return {
    ...(dto.storeName !== undefined && { storeName: collapse(dto.storeName) }),
    ...(dto.businessKind !== undefined && { businessKind: dto.businessKind }),
    ...(dto.city !== undefined && { city: dto.city }),
    ...(dto.address !== undefined && { address: collapse(dto.address) }),
    ...(dto.inn !== undefined && { inn: innOf(dto.inn) }),
    ...(dto.ownerFullName !== undefined && {
      ownerFullName: collapse(dto.ownerFullName),
    }),
    ...(dto.ownerPhone !== undefined && {
      ownerPhone: phoneOf(dto.ownerPhone),
    }),
    ...(dto.login !== undefined && { login: collapse(dto.login) }),
    ...(dto.comment !== undefined && { comment: textOrNull(dto.comment) }),
  };
}
