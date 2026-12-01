import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { Prisma } from '@generated/client';
import {
  ApplicationUserOutcome,
  BusinessKind,
  StaffRole,
  StoreApplicationStatus,
  UserRole,
  UserType,
} from '@generated/enums';
import { PrismaService } from '@prisma/prisma.service';
import type { CurrentUser } from '@auth/models/auth.model';
import {
  type ApplicantNotice,
  PlatformBotService,
} from '../store-application/platform-bot.service';
import { AdminStoresService } from './admin-stores.service';
import {
  AdminApplicationListParams,
  ApproveStoreApplicationDto,
  RejectStoreApplicationDto,
} from './dto/admin-store-application.dto';

const DEFAULT_PAGE_SIZE = 10;

/** Machine-readable `code` of the 409 answers; the client translates them */
export const APPROVAL_ERROR = {
  /** Already approved or rejected (or someone decided it a moment ago) */
  NOT_PENDING: 'APPLICATION_NOT_PENDING',
  /** The phone belongs to an account that cannot become an owner here, see `reason` */
  ACCOUNT_NOT_ELIGIBLE: 'ACCOUNT_NOT_ELIGIBLE',
  /** The login belongs to another account */
  LOGIN_TAKEN: 'LOGIN_TAKEN',
} as const;

/** What the account found by the applicant's phone is (docs/store-registration/PLAN.md §4а) */
export type AccountState =
  'NEW' | 'CUSTOMER' | 'CUSTOMER_WITH_LOGIN' | 'STAFF' | 'ADMIN';

/** Why «Approve» is off; null = it can be approved */
export type ApprovalBlock =
  'NOT_PENDING' | 'ADMIN' | 'STAFF' | 'HAS_LOGIN' | 'PHONE_NOT_VERIFIED' | null;

export interface ApplicationListItem {
  id: string;
  number: number;
  status: StoreApplicationStatus;
  storeName: string;
  businessKind: BusinessKind;
  city: string;
  ownerFullName: string;
  ownerPhone: string;
  createdAt: Date;
  reviewedAt: Date | null;
  phoneVerified: boolean;
  botLinked: boolean;
}

export interface ApplicationCounts {
  total: number;
  pending: number;
  approved: number;
  rejected: number;
}

export interface ApplicationList {
  currentPage: number;
  pageSize: number;
  total: number;
  data: ApplicationListItem[];
  counts: ApplicationCounts;
}

export interface ApplicationDetail extends ApplicationListItem {
  address: string;
  inn: string | null;
  comment: string | null;
  /** The login asked for by the applicant */
  login: string;
  /** The login already belongs to an account: the admin should pick another on approval */
  loginTaken: boolean;
  rejection: { reason: string | null; fields: string[] } | null;
  storeId: string | null;
  userOutcome: ApplicationUserOutcome | null;
  account: {
    state: AccountState;
    /** The store of the employee found by the phone */
    store: { id: string; name: string; role: StaffRole } | null;
    /** Orders of the customer found by the phone */
    customerOrders: number | null;
  };
  canApprove: boolean;
  blockReason: ApprovalBlock;
}

/** The decision plus how the answer reached the applicant */
export interface ApplicationDecision extends ApplicationDetail {
  applicantNotice: ApplicantNotice;
}

/**
 * Review of store applications by a platform ADMIN (docs/store-registration/PLAN.md, stage 3).
 * Approval is the ONLY place where a profile / the OWNER role is created for an applicant, in
 * one transaction, re-reading the account inside it. The existing login, password and name of
 * an account are never overwritten.
 */
@Injectable()
export class AdminStoreApplicationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly stores: AdminStoresService,
    private readonly bot: PlatformBotService,
    @InjectPinoLogger(AdminStoreApplicationsService.name)
    private readonly logger: PinoLogger,
  ) {}

  async list(params: AdminApplicationListParams): Promise<ApplicationList> {
    const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE;
    const currentPage = params.currentPage ?? 1;
    const where: Prisma.StoreApplicationWhereInput = {
      ...this.searchWhere(params.search),
      ...(params.status ? { status: params.status } : {}),
    };
    // The queue is worked oldest first; finished ones show the latest first
    const order =
      params.status === StoreApplicationStatus.PENDING ? 'asc' : 'desc';

    const [rows, total, counts] = await Promise.all([
      this.prisma.storeApplication.findMany({
        where,
        orderBy: [{ createdAt: order }, { id: 'asc' }],
        skip: (currentPage - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.storeApplication.count({ where }),
      this.counts(),
    ]);

    return {
      currentPage,
      pageSize,
      total,
      data: rows.map(toListItem),
      counts,
    };
  }

  async counts(): Promise<ApplicationCounts> {
    const groups = await this.prisma.storeApplication.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    const n = (s: StoreApplicationStatus) =>
      groups.find((g) => g.status === s)?._count._all ?? 0;

    return {
      total: groups.reduce((sum, g) => sum + g._count._all, 0),
      pending: n(StoreApplicationStatus.PENDING),
      approved: n(StoreApplicationStatus.APPROVED),
      rejected: n(StoreApplicationStatus.REJECTED),
    };
  }

  async findOne(id: string): Promise<ApplicationDetail> {
    const app = await this.prisma.storeApplication.findUnique({
      where: { id },
    });
    if (!app) throw new NotFoundException('Application not found');

    const user = await this.prisma.user.findUnique({
      where: { phone: app.ownerPhone },
      select: {
        role: true,
        auth: { select: { id: true } },
        staff: {
          select: {
            role: true,
            store: { select: { id: true, name: true } },
          },
        },
        customer: { select: { _count: { select: { orders: true } } } },
      },
    });
    const loginOwner = await this.prisma.authAccount.findFirst({
      where: { login: { equals: app.login, mode: 'insensitive' } },
      select: { id: true },
    });

    const state = accountState(user);
    const blockReason = approvalBlock(app, state);

    return {
      ...toListItem(app),
      address: app.address,
      inn: app.inn,
      comment: app.comment,
      login: app.login,
      loginTaken: loginOwner !== null,
      rejection:
        app.status === StoreApplicationStatus.REJECTED
          ? { reason: app.rejectReason, fields: app.rejectFields }
          : null,
      storeId: app.storeId,
      userOutcome: app.userOutcome,
      account: {
        state,
        store: user?.staff
          ? { ...user.staff.store, role: user.staff.role }
          : null,
        customerOrders: user?.customer?._count.orders ?? null,
      },
      canApprove: blockReason === null,
      blockReason,
    };
  }

  async approve(
    id: string,
    dto: ApproveStoreApplicationDto,
    admin: CurrentUser,
  ): Promise<ApplicationDecision> {
    const app = await this.requirePending(id);
    const { login: wantedLogin, ...input } = dto;
    const login = wantedLogin ?? app.login;
    await this.stores.assertStoreInput(input);

    let outcome: ApplicationUserOutcome;
    let storeId: string;
    try {
      ({ outcome, storeId } = await this.prisma.$transaction(async (tx) => {
        // Claim first: of two parallel approvals / rejections only one gets past this line
        const claim = await tx.storeApplication.updateMany({
          where: { id, status: StoreApplicationStatus.PENDING },
          data: {
            status: StoreApplicationStatus.APPROVED,
            reviewedById: admin.id,
            reviewedAt: new Date(),
          },
        });
        if (claim.count !== 1) throw notPending();

        const owner = await this.resolveOwner(tx, app, login);
        const createdStoreId = await this.stores.createStoreForOwner(
          tx,
          input,
          owner.userId,
          admin,
        );
        await tx.storeApplication.update({
          where: { id },
          data: {
            storeId: createdStoreId,
            approvedUserId: owner.userId,
            userOutcome: owner.outcome,
            // The hash now lives in the account only
            passwordHash: '',
          },
        });

        return { outcome: owner.outcome, storeId: createdStoreId };
      }));
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw loginTaken();
      }
      throw error;
    }

    this.logger.info(
      {
        applicationId: id,
        number: app.number,
        storeId,
        outcome,
        adminId: admin.id,
      },
      'Store application approved',
    );
    const applicantNotice = await this.bot.notifyApproved(
      { ...app, storeName: input.name },
      login,
    );

    return { ...(await this.findOne(id)), applicantNotice };
  }

  async reject(
    id: string,
    dto: RejectStoreApplicationDto,
    admin: CurrentUser,
  ): Promise<ApplicationDecision> {
    const app = await this.requirePending(id);
    const reason = dto.reason.trim();

    const claim = await this.prisma.storeApplication.updateMany({
      where: { id, status: StoreApplicationStatus.PENDING },
      data: {
        status: StoreApplicationStatus.REJECTED,
        rejectReason: reason,
        rejectFields: [...new Set(dto.fields ?? [])],
        reviewedById: admin.id,
        reviewedAt: new Date(),
      },
    });
    if (claim.count !== 1) throw notPending();

    this.logger.info(
      { applicationId: id, number: app.number, adminId: admin.id },
      'Store application rejected',
    );
    const applicantNotice = await this.bot.notifyRejected(app, reason);

    return { ...(await this.findOne(id)), applicantNotice };
  }

  private async requirePending(id: string) {
    const app = await this.prisma.storeApplication.findUnique({
      where: { id },
    });
    if (!app) throw new NotFoundException('Application not found');
    if (app.status !== StoreApplicationStatus.PENDING) throw notPending();

    return app;
  }

  /**
   * The account that becomes the store owner, read again inside the transaction:
   * none → create it; a customer without a login (phone confirmed in Telegram) → the same
   * User is upgraded (history kept, name and customer record untouched); anything else
   * (employee of a store, platform admin, account with its own login) → refuse.
   */
  private async resolveOwner(
    tx: Prisma.TransactionClient,
    app: {
      ownerPhone: string;
      ownerFullName: string;
      passwordHash: string;
      phoneVerifiedAt: Date | null;
    },
    login: string,
  ): Promise<{ userId: string; outcome: ApplicationUserOutcome }> {
    const user = await tx.user.findUnique({
      where: { phone: app.ownerPhone },
      select: {
        id: true,
        role: true,
        auth: { select: { id: true } },
        staff: { select: { id: true } },
      },
    });

    if (!user) {
      await this.assertLoginFree(tx, login);
      const created = await tx.user.create({
        data: {
          fullName: app.ownerFullName,
          phone: app.ownerPhone,
          role: UserRole.OWNER,
          type: UserType.STAFF,
          auth: { create: { login, passwordHash: app.passwordHash } },
        },
        select: { id: true },
      });

      return { userId: created.id, outcome: ApplicationUserOutcome.CREATED };
    }

    if (user.role === UserRole.ADMIN) throw notEligible('ADMIN');
    if (user.staff) throw notEligible('STAFF');
    if (user.auth) throw notEligible('HAS_LOGIN');
    if (!app.phoneVerifiedAt) throw notEligible('PHONE_NOT_VERIFIED');

    await this.assertLoginFree(tx, login);
    await tx.user.update({
      where: { id: user.id },
      data: {
        type: UserType.STAFF,
        role: UserRole.OWNER,
        auth: { create: { login, passwordHash: app.passwordHash } },
      },
    });
    // Sessions that existed before the upgrade must not carry the new role
    await tx.refreshSession.updateMany({
      where: { userId: user.id, isRevoked: false },
      data: { isRevoked: true },
    });

    return {
      userId: user.id,
      outcome: ApplicationUserOutcome.UPGRADED_CUSTOMER,
    };
  }

  private async assertLoginFree(
    tx: Prisma.TransactionClient,
    login: string,
  ): Promise<void> {
    const taken = await tx.authAccount.findFirst({
      where: { login: { equals: login, mode: 'insensitive' } },
      select: { id: true },
    });
    if (taken) throw loginTaken();
  }

  private searchWhere(
    search: string | undefined,
  ): Prisma.StoreApplicationWhereInput {
    const q = search?.trim();
    if (!q) return {};

    const insensitive = { contains: q, mode: 'insensitive' as const };
    const phone = q.replace(/[\s()-]/g, '');
    const number = /^a?-?(\d{1,9})$/i.exec(q);

    return {
      OR: [
        { storeName: insensitive },
        { ownerFullName: insensitive },
        ...(/^\+?\d{3,}$/.test(phone)
          ? [{ ownerPhone: { contains: phone } }]
          : []),
        ...(number ? [{ number: Number(number[1]) }] : []),
      ],
    };
  }
}

const notPending = (): ConflictException =>
  new ConflictException({
    code: APPROVAL_ERROR.NOT_PENDING,
    message: 'The application has already been decided',
  });

const loginTaken = (): ConflictException =>
  new ConflictException({
    code: APPROVAL_ERROR.LOGIN_TAKEN,
    message: 'Login is already taken, pick another one',
  });

const notEligible = (
  reason: Exclude<ApprovalBlock, 'NOT_PENDING' | null>,
): ConflictException =>
  new ConflictException({
    code: APPROVAL_ERROR.ACCOUNT_NOT_ELIGIBLE,
    reason,
    message:
      'The account with this phone cannot become the owner of a new store',
  });

function toListItem(app: {
  id: string;
  number: number;
  status: StoreApplicationStatus;
  storeName: string;
  businessKind: BusinessKind;
  city: string;
  ownerFullName: string;
  ownerPhone: string;
  createdAt: Date;
  reviewedAt: Date | null;
  phoneVerifiedAt: Date | null;
  telegramChatId: string | null;
}): ApplicationListItem {
  return {
    id: app.id,
    number: app.number,
    status: app.status,
    storeName: app.storeName,
    businessKind: app.businessKind,
    city: app.city,
    ownerFullName: app.ownerFullName,
    ownerPhone: app.ownerPhone,
    createdAt: app.createdAt,
    reviewedAt: app.reviewedAt,
    phoneVerified: app.phoneVerifiedAt !== null,
    botLinked: app.telegramChatId !== null,
  };
}

function accountState(
  user: {
    role: UserRole;
    auth: { id: string } | null;
    staff: object | null;
  } | null,
): AccountState {
  if (!user) return 'NEW';
  if (user.role === UserRole.ADMIN) return 'ADMIN';
  if (user.staff) return 'STAFF';
  if (user.auth) return 'CUSTOMER_WITH_LOGIN';

  return 'CUSTOMER';
}

function approvalBlock(
  app: { status: StoreApplicationStatus; phoneVerifiedAt: Date | null },
  state: AccountState,
): ApprovalBlock {
  if (app.status !== StoreApplicationStatus.PENDING) return 'NOT_PENDING';
  if (state === 'ADMIN') return 'ADMIN';
  if (state === 'STAFF') return 'STAFF';
  if (state === 'CUSTOMER_WITH_LOGIN') return 'HAS_LOGIN';
  if (state === 'CUSTOMER' && !app.phoneVerifiedAt) return 'PHONE_NOT_VERIFIED';

  return null;
}
