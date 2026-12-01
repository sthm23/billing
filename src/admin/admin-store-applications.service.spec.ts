import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getLoggerToken } from 'nestjs-pino';
import {
  ApplicationUserOutcome,
  BusinessKind,
  StaffRole,
  StoreApplicationStatus,
  UserRole,
  UserType,
} from '@generated/enums';
import { Prisma } from '@generated/client';
import { PrismaService } from '@prisma/prisma.service';
import type { CurrentUser } from '@auth/models/auth.model';
import { PlatformBotService } from '../store-application/platform-bot.service';
import {
  AdminStoreApplicationsService,
  APPROVAL_ERROR,
} from './admin-store-applications.service';
import { AdminStoresService } from './admin-stores.service';
import type { ApproveStoreApplicationDto } from './dto/admin-store-application.dto';

const ID = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const STORE = '33333333-3333-4333-8333-333333333333';
const CATEGORY = '44444444-4444-4444-8444-444444444444';

const admin = {
  id: 'admin-user',
  role: UserRole.ADMIN,
  type: UserType.STAFF,
  staff: null,
} as unknown as CurrentUser;

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    number: 1042,
    status: StoreApplicationStatus.PENDING,
    storeName: 'Ёғоч',
    businessKind: BusinessKind.BUILDING,
    city: 'tashkent_city',
    address: 'Чиланзар',
    inn: null,
    ownerFullName: 'Тухтамишев Санжар',
    ownerPhone: '+998901234567',
    login: 'sanjar_t',
    passwordHash: 'HASH',
    comment: null,
    startCode: 'code',
    statusTokenHash: 'x',
    telegramChatId: '555',
    telegramUsername: 'sanjar',
    telegramLanguage: 'ru',
    phoneVerifiedAt: new Date('2026-12-01T10:00:00Z'),
    rejectReason: null,
    rejectFields: [],
    reviewedById: null,
    reviewedAt: null,
    storeId: null,
    approvedUserId: null,
    userOutcome: null,
    createdAt: new Date('2026-12-01T09:00:00Z'),
    updatedAt: new Date('2026-12-01T09:00:00Z'),
    ...overrides,
  };
}

function approveDto(
  overrides: Partial<ApproveStoreApplicationDto> = {},
): ApproveStoreApplicationDto {
  return {
    name: 'Ёғоч',
    categoryId: CATEGORY,
    warehouseName: 'Основной склад',
    salesEnabled: true,
    rentalEnabled: false,
    ...overrides,
  };
}

describe('AdminStoreApplicationsService', () => {
  let service: AdminStoreApplicationsService;
  const prisma = {
    storeApplication: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      groupBy: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
    },
    user: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    authAccount: { findFirst: jest.fn() },
    refreshSession: { updateMany: jest.fn() },
    $transaction: jest.fn(),
  };
  const stores = {
    assertStoreInput: jest.fn(),
    createStoreForOwner: jest.fn(),
  };
  const bot = { notifyApproved: jest.fn(), notifyRejected: jest.fn() };
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) =>
      cb(prisma),
    );
    prisma.storeApplication.findUnique.mockResolvedValue(row());
    prisma.storeApplication.updateMany.mockResolvedValue({ count: 1 });
    prisma.storeApplication.update.mockResolvedValue({});
    prisma.storeApplication.groupBy.mockResolvedValue([]);
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.user.create.mockResolvedValue({ id: USER });
    prisma.user.update.mockResolvedValue({});
    prisma.authAccount.findFirst.mockResolvedValue(null);
    prisma.refreshSession.updateMany.mockResolvedValue({ count: 0 });
    stores.assertStoreInput.mockResolvedValue(undefined);
    stores.createStoreForOwner.mockResolvedValue(STORE);
    bot.notifyApproved.mockResolvedValue('SENT');
    bot.notifyRejected.mockResolvedValue('SENT');

    const module = await Test.createTestingModule({
      providers: [
        AdminStoreApplicationsService,
        { provide: PrismaService, useValue: prisma },
        { provide: AdminStoresService, useValue: stores },
        { provide: PlatformBotService, useValue: bot },
        {
          provide: getLoggerToken(AdminStoreApplicationsService.name),
          useValue: logger,
        },
      ],
    }).compile();
    service = module.get(AdminStoreApplicationsService);
  });

  describe('findOne: what the phone is, and whether it can be approved', () => {
    const userRow = (o: Record<string, unknown> = {}) => ({
      role: UserRole.USER,
      auth: null,
      staff: null,
      customer: null,
      ...o,
    });

    it('404 for an unknown application', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(null);

      await expect(service.findOne(ID)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('NEW phone: can be approved', async () => {
      const detail = await service.findOne(ID);

      expect(detail.account.state).toBe('NEW');
      expect(detail).toMatchObject({ canApprove: true, blockReason: null });
      expect(JSON.stringify(detail)).not.toContain('HASH');
    });

    it('a customer with a confirmed phone can be approved (upgrade), and shows the orders', async () => {
      prisma.user.findUnique.mockResolvedValue(
        userRow({ customer: { _count: { orders: 7 } } }),
      );

      const detail = await service.findOne(ID);

      expect(detail.account).toMatchObject({
        state: 'CUSTOMER',
        customerOrders: 7,
      });
      expect(detail.canApprove).toBe(true);
    });

    it('a customer with an unconfirmed phone cannot be approved yet', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(
        row({ phoneVerifiedAt: null }),
      );
      prisma.user.findUnique.mockResolvedValue(userRow());

      expect(await service.findOne(ID)).toMatchObject({
        canApprove: false,
        blockReason: 'PHONE_NOT_VERIFIED',
      });
    });

    it('an employee of another store is shown with the store and cannot be approved', async () => {
      prisma.user.findUnique.mockResolvedValue(
        userRow({
          staff: {
            role: StaffRole.OWNER,
            store: { id: 'store-x', name: 'Baraka' },
          },
        }),
      );

      const detail = await service.findOne(ID);

      expect(detail.account).toMatchObject({
        state: 'STAFF',
        store: { id: 'store-x', name: 'Baraka', role: StaffRole.OWNER },
      });
      expect(detail).toMatchObject({ canApprove: false, blockReason: 'STAFF' });
    });

    it('a customer with a login of their own cannot be approved automatically', async () => {
      prisma.user.findUnique.mockResolvedValue(userRow({ auth: { id: 'a' } }));

      expect(await service.findOne(ID)).toMatchObject({
        blockReason: 'HAS_LOGIN',
        account: { state: 'CUSTOMER_WITH_LOGIN' },
      });
    });

    it('an admin phone is never approved', async () => {
      prisma.user.findUnique.mockResolvedValue(
        userRow({ role: UserRole.ADMIN }),
      );

      expect(await service.findOne(ID)).toMatchObject({
        blockReason: 'ADMIN',
        canApprove: false,
      });
    });

    it('a decided application cannot be approved again', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(
        row({ status: StoreApplicationStatus.APPROVED }),
      );

      expect(await service.findOne(ID)).toMatchObject({
        blockReason: 'NOT_PENDING',
      });
    });

    it('says when the wanted login is already taken', async () => {
      prisma.authAccount.findFirst.mockResolvedValue({ id: 'a' });

      expect((await service.findOne(ID)).loginTaken).toBe(true);
    });
  });

  describe('approve', () => {
    it('NEW phone: creates the owner and the store in one transaction and answers the applicant', async () => {
      const result = await service.approve(ID, approveDto(), admin);

      // claim first, then the account, then the store, then the application's own record
      expect(prisma.storeApplication.updateMany).toHaveBeenCalledWith({
        where: { id: ID, status: StoreApplicationStatus.PENDING },
        data: expect.objectContaining({
          status: StoreApplicationStatus.APPROVED,
          reviewedById: 'admin-user',
        }),
      });
      expect(prisma.user.create).toHaveBeenCalledWith({
        data: {
          fullName: 'Тухтамишев Санжар',
          phone: '+998901234567',
          role: UserRole.OWNER,
          type: UserType.STAFF,
          auth: { create: { login: 'sanjar_t', passwordHash: 'HASH' } },
        },
        select: { id: true },
      });
      expect(stores.createStoreForOwner).toHaveBeenCalledWith(
        prisma,
        expect.objectContaining({ name: 'Ёғоч', categoryId: CATEGORY }),
        USER,
        admin,
      );
      expect(prisma.storeApplication.update).toHaveBeenCalledWith({
        where: { id: ID },
        data: {
          storeId: STORE,
          approvedUserId: USER,
          userOutcome: ApplicationUserOutcome.CREATED,
          // The hash lives in the account only
          passwordHash: '',
        },
      });
      expect(bot.notifyApproved).toHaveBeenCalledWith(
        expect.objectContaining({ storeName: 'Ёғоч', telegramChatId: '555' }),
        'sanjar_t',
      );
      expect(result.applicantNotice).toBe('SENT');
    });

    it('the whole thing runs inside one transaction', async () => {
      await service.approve(ID, approveDto(), admin);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('validates the store form before touching anything', async () => {
      stores.assertStoreInput.mockRejectedValue(new Error('bad category'));

      await expect(service.approve(ID, approveDto(), admin)).rejects.toThrow(
        'bad category',
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('the admin may change the login; the new one is created and told to the applicant', async () => {
      await service.approve(ID, approveDto({ login: 'sanjar_t2' }), admin);

      expect(prisma.user.create.mock.calls[0][0].data.auth.create.login).toBe(
        'sanjar_t2',
      );
      expect(bot.notifyApproved.mock.calls[0][1]).toBe('sanjar_t2');
      // `login` is not part of the store form
      expect(stores.createStoreForOwner.mock.calls[0][1]).not.toHaveProperty(
        'login',
      );
    });

    it('a taken login → LOGIN_TAKEN and no store', async () => {
      prisma.authAccount.findFirst.mockResolvedValue({ id: 'a' });

      await expect(
        service.approve(ID, approveDto(), admin),
      ).rejects.toMatchObject({
        response: { code: APPROVAL_ERROR.LOGIN_TAKEN },
      });
      expect(stores.createStoreForOwner).not.toHaveBeenCalled();
      expect(bot.notifyApproved).not.toHaveBeenCalled();
    });

    describe('a phone that already has an account', () => {
      const account = (o: Record<string, unknown> = {}) => ({
        id: USER,
        role: UserRole.USER,
        auth: null,
        staff: null,
        ...o,
      });

      it('upgrades a customer: same user, OWNER, a login is added, old sessions revoked; name and customer record untouched', async () => {
        prisma.user.findUnique.mockResolvedValue(account());

        await service.approve(ID, approveDto(), admin);

        expect(prisma.user.create).not.toHaveBeenCalled();
        expect(prisma.user.update).toHaveBeenCalledWith({
          where: { id: USER },
          data: {
            type: UserType.STAFF,
            role: UserRole.OWNER,
            auth: { create: { login: 'sanjar_t', passwordHash: 'HASH' } },
          },
        });
        const data = prisma.user.update.mock.calls[0][0].data;
        expect(data).not.toHaveProperty('fullName');
        expect(prisma.refreshSession.updateMany).toHaveBeenCalledWith({
          where: { userId: USER, isRevoked: false },
          data: { isRevoked: true },
        });
        expect(stores.createStoreForOwner.mock.calls[0][2]).toBe(USER);
        expect(
          prisma.storeApplication.update.mock.calls[0][0].data,
        ).toMatchObject({
          userOutcome: ApplicationUserOutcome.UPGRADED_CUSTOMER,
        });
      });

      it('refuses to upgrade a customer whose phone was not confirmed in Telegram', async () => {
        prisma.storeApplication.findUnique.mockResolvedValue(
          row({ phoneVerifiedAt: null }),
        );
        prisma.user.findUnique.mockResolvedValue(account());

        await expect(
          service.approve(ID, approveDto(), admin),
        ).rejects.toMatchObject({
          response: {
            code: APPROVAL_ERROR.ACCOUNT_NOT_ELIGIBLE,
            reason: 'PHONE_NOT_VERIFIED',
          },
        });
        expect(prisma.user.update).not.toHaveBeenCalled();
        expect(stores.createStoreForOwner).not.toHaveBeenCalled();
      });

      it.each([
        ['an employee of a store', { staff: { id: 's1' } }, 'STAFF'],
        ['an owner of a store', { staff: { id: 's1' } }, 'STAFF'],
        ['an account with its own login', { auth: { id: 'a' } }, 'HAS_LOGIN'],
        ['a platform admin', { role: UserRole.ADMIN }, 'ADMIN'],
      ])('refuses %s and changes nothing', async (_name, patch, reason) => {
        prisma.user.findUnique.mockResolvedValue(account(patch));

        await expect(
          service.approve(ID, approveDto(), admin),
        ).rejects.toMatchObject({
          response: { code: APPROVAL_ERROR.ACCOUNT_NOT_ELIGIBLE, reason },
        });
        expect(prisma.user.update).not.toHaveBeenCalled();
        expect(prisma.user.create).not.toHaveBeenCalled();
        expect(prisma.refreshSession.updateMany).not.toHaveBeenCalled();
        expect(stores.createStoreForOwner).not.toHaveBeenCalled();
        expect(bot.notifyApproved).not.toHaveBeenCalled();
      });
    });

    it.each([StoreApplicationStatus.APPROVED, StoreApplicationStatus.REJECTED])(
      'a %s application cannot be approved',
      async (status) => {
        prisma.storeApplication.findUnique.mockResolvedValue(row({ status }));

        await expect(
          service.approve(ID, approveDto(), admin),
        ).rejects.toMatchObject({
          response: { code: APPROVAL_ERROR.NOT_PENDING },
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
      },
    );

    it('the second of two parallel approvals loses the claim and creates nothing', async () => {
      prisma.storeApplication.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.approve(ID, approveDto(), admin),
      ).rejects.toMatchObject({
        response: { code: APPROVAL_ERROR.NOT_PENDING },
      });
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(stores.createStoreForOwner).not.toHaveBeenCalled();
    });

    it('a unique-constraint race on the login is reported as LOGIN_TAKEN', async () => {
      prisma.user.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );

      await expect(
        service.approve(ID, approveDto(), admin),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('tells the admin when the applicant could not be reached', async () => {
      bot.notifyApproved.mockResolvedValue('NO_CHAT');

      const result = await service.approve(ID, approveDto(), admin);

      expect(result.applicantNotice).toBe('NO_CHAT');
    });
  });

  describe('reject', () => {
    it('marks the application REJECTED with the reason and fields, and tells the applicant', async () => {
      const result = await service.reject(
        ID,
        {
          reason: '  Укажите точный адрес ',
          fields: ['address', 'address', 'inn'],
        },
        admin,
      );

      expect(prisma.storeApplication.updateMany).toHaveBeenCalledWith({
        where: { id: ID, status: StoreApplicationStatus.PENDING },
        data: expect.objectContaining({
          status: StoreApplicationStatus.REJECTED,
          rejectReason: 'Укажите точный адрес',
          rejectFields: ['address', 'inn'],
          reviewedById: 'admin-user',
        }),
      });
      expect(bot.notifyRejected).toHaveBeenCalledWith(
        expect.objectContaining({ telegramChatId: '555' }),
        'Укажите точный адрес',
      );
      expect(result.applicantNotice).toBe('SENT');
      // Nothing was created
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(stores.createStoreForOwner).not.toHaveBeenCalled();
    });

    it('409 for a decided application, and nobody is told', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(
        row({ status: StoreApplicationStatus.APPROVED }),
      );

      await expect(
        service.reject(ID, { reason: 'x' }, admin),
      ).rejects.toMatchObject({
        response: { code: APPROVAL_ERROR.NOT_PENDING },
      });
      expect(bot.notifyRejected).not.toHaveBeenCalled();
    });

    it('loses a race with an approval (count 0)', async () => {
      prisma.storeApplication.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.reject(ID, { reason: 'x' }, admin),
      ).rejects.toMatchObject({
        response: { code: APPROVAL_ERROR.NOT_PENDING },
      });
      expect(bot.notifyRejected).not.toHaveBeenCalled();
    });
  });

  describe('list and counts', () => {
    it('lists the queue oldest first and finished ones latest first', async () => {
      prisma.storeApplication.findMany.mockResolvedValue([row()]);
      prisma.storeApplication.count.mockResolvedValue(1);

      await service.list({ status: StoreApplicationStatus.PENDING });
      expect(
        prisma.storeApplication.findMany.mock.calls[0][0].orderBy[0],
      ).toEqual({
        createdAt: 'asc',
      });

      await service.list({ status: StoreApplicationStatus.APPROVED });
      expect(
        prisma.storeApplication.findMany.mock.calls[1][0].orderBy[0],
      ).toEqual({
        createdAt: 'desc',
      });
    });

    it('a list item has no password hash and no token hash', async () => {
      prisma.storeApplication.findMany.mockResolvedValue([row()]);
      prisma.storeApplication.count.mockResolvedValue(1);

      const list = await service.list({});

      expect(list.data[0]).toMatchObject({
        number: 1042,
        phoneVerified: true,
        botLinked: true,
      });
      expect(JSON.stringify(list)).not.toMatch(
        /HASH|statusTokenHash|startCode/,
      );
    });

    it('search by «A-1042» also matches the number, by a phone matches the phone', async () => {
      prisma.storeApplication.findMany.mockResolvedValue([]);
      prisma.storeApplication.count.mockResolvedValue(0);

      await service.list({ search: 'A-1042' });
      await service.list({ search: '+998 90 123 45 67' });

      const first = prisma.storeApplication.findMany.mock.calls[0][0].where.OR;
      const second = prisma.storeApplication.findMany.mock.calls[1][0].where.OR;
      expect(first).toContainEqual({ number: 1042 });
      expect(second).toContainEqual({
        ownerPhone: { contains: '+998901234567' },
      });
    });

    it('counts by status', async () => {
      prisma.storeApplication.groupBy.mockResolvedValue([
        { status: 'PENDING', _count: { _all: 3 } },
        { status: 'REJECTED', _count: { _all: 2 } },
      ]);

      expect(await service.counts()).toEqual({
        total: 5,
        pending: 3,
        approved: 0,
        rejected: 2,
      });
    });
  });
});
