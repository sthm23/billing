import { ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlatformBotConfig } from './platform-bot.config';
import { PlatformBotService } from './platform-bot.service';
import { Test } from '@nestjs/testing';
import { getLoggerToken } from 'nestjs-pino';
import { BusinessKind, StoreApplicationStatus } from '@generated/enums';
import { PrismaService } from '@prisma/prisma.service';
import { HashingHelper } from '@shared/helper/hash.helper';
import { hashSecret } from './application-secrets';
import type {
  CreateStoreApplicationDto,
  UpdateStoreApplicationDto,
} from './dto/store-application.dto';
import {
  APPLICATION_ERROR,
  StoreApplicationService,
} from './store-application.service';

const ID = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'status-token-of-the-device';

function dto(
  overrides: Partial<CreateStoreApplicationDto> = {},
): CreateStoreApplicationDto {
  return {
    storeName: '  Ёғоч ',
    businessKind: BusinessKind.BUILDING,
    city: 'tashkent_city',
    address: 'Чиланзар, ул. Бунёдкор 12',
    ownerFullName: 'Тухтамишев Санжар',
    ownerPhone: '+998 (90) 123-45-67',
    login: 'sanjar_t',
    password: 'Secret123',
    ...overrides,
  };
}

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
    passwordHash: 'HASH-NEVER-RETURNED',
    comment: null,
    startCode: 'start-code',
    statusTokenHash: hashSecret(TOKEN),
    telegramChatId: null,
    telegramUsername: null,
    phoneVerifiedAt: null,
    rejectReason: null,
    rejectFields: [],
    reviewedById: null,
    reviewedAt: null,
    storeId: null,
    approvedUserId: null,
    userOutcome: null,
    createdAt: new Date('2026-12-01T10:00:00Z'),
    updatedAt: new Date('2026-12-01T10:00:00Z'),
    ...overrides,
  };
}

describe('StoreApplicationService', () => {
  let service: StoreApplicationService;
  // No `user`, `store` or `staff` delegates on purpose: an application must never touch them
  const prisma = {
    storeApplication: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
    },
    authAccount: { findMany: jest.fn() },
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
  };
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const platformBot = {
    notifyNewApplication: jest.fn().mockResolvedValue(undefined),
    notifyResubmitted: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) =>
      cb(prisma),
    );
    prisma.$executeRaw.mockResolvedValue(1);
    prisma.storeApplication.findFirst.mockResolvedValue(null);
    prisma.storeApplication.findMany.mockResolvedValue([]);
    prisma.authAccount.findMany.mockResolvedValue([]);
    prisma.storeApplication.create.mockResolvedValue({ id: ID, number: 1042 });
    platformBot.notifyNewApplication.mockResolvedValue(undefined);
    platformBot.notifyResubmitted.mockResolvedValue(undefined);

    const module = await Test.createTestingModule({
      providers: [
        StoreApplicationService,
        { provide: PrismaService, useValue: prisma },
        PlatformBotConfig,
        { provide: PlatformBotService, useValue: platformBot },
        { provide: ConfigService, useValue: { get: () => undefined } },
        {
          provide: getLoggerToken(StoreApplicationService.name),
          useValue: logger,
        },
      ],
    }).compile();
    service = module.get(StoreApplicationService);
  });

  describe('create', () => {
    it('stores a PENDING row with normalized data, a password hash and the hash of the token', async () => {
      const result = await service.create(dto({ inn: '307 845 120' }));

      const { data } = prisma.storeApplication.create.mock.calls[0][0];
      expect(data).toMatchObject({
        storeName: 'Ёғоч',
        ownerPhone: '+998901234567',
        inn: '307845120',
        comment: null,
        login: 'sanjar_t',
      });
      expect(data.passwordHash).not.toBe('Secret123');
      await expect(
        HashingHelper.isMatch('Secret123', data.passwordHash as string),
      ).resolves.toBe(true);
      // Only the hash of the token is stored; the token itself goes to the device
      expect(data.statusTokenHash).toBe(hashSecret(result.statusToken));
      expect(JSON.stringify(data)).not.toContain(result.statusToken);
      expect(result.number).toBe(1042);
      expect(result.botLink).toBe(
        `https://t.me/sthm23_bot?start=${data.startCode}`,
      );
    });

    it('does not say whether the phone already has an account: it is accepted like any other', async () => {
      await expect(service.create(dto())).resolves.toBeDefined();

      // Only the application / login tables are read — never users by phone
      expect(prisma.authAccount.findMany).toHaveBeenCalled();
      expect(prisma.storeApplication.create).toHaveBeenCalledTimes(1);
    });

    it('answers «already under review» for a phone with a PENDING application and writes nothing', async () => {
      prisma.storeApplication.findFirst.mockResolvedValue({ id: 'other' });

      await expect(service.create(dto())).rejects.toMatchObject({
        response: { code: APPLICATION_ERROR.PENDING },
      });
      expect(prisma.storeApplication.create).not.toHaveBeenCalled();
    });

    it('tells the admin chat about a new application (without waiting for Telegram)', async () => {
      platformBot.notifyNewApplication.mockReturnValue(new Promise(() => {}));

      await expect(service.create(dto())).resolves.toBeDefined();

      expect(platformBot.notifyNewApplication).toHaveBeenCalledWith({
        number: 1042,
        storeName: 'Ёғоч',
        ownerFullName: 'Тухтамишев Санжар',
      });
    });

    it('does not notify when the application is refused', async () => {
      prisma.storeApplication.findFirst.mockResolvedValue({ id: 'other' });

      await service.create(dto()).catch(() => undefined);

      expect(platformBot.notifyNewApplication).not.toHaveBeenCalled();
    });

    it('serializes the checks with an advisory lock inside the transaction', async () => {
      await service.create(dto());

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it('rejects a login of an account with LOGIN_TAKEN and up to 3 free suggestions', async () => {
      prisma.authAccount.findMany
        .mockResolvedValueOnce([{ login: 'Sanjar_T' }]) // the wanted login (any case)
        .mockResolvedValueOnce([]); // suggestions
      prisma.storeApplication.findMany.mockResolvedValue([]);

      const error = await service.create(dto()).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      const body = (error as ConflictException).getResponse() as {
        code: string;
        suggestions: string[];
      };
      expect(body.code).toBe(APPLICATION_ERROR.LOGIN_TAKEN);
      expect(body.suggestions).toHaveLength(3);
      body.suggestions.forEach((s) => expect(s).toMatch(/^sanjar_t\d{3}$/));
      expect(prisma.storeApplication.create).not.toHaveBeenCalled();
    });

    it('rejects a login of another PENDING application', async () => {
      prisma.authAccount.findMany.mockResolvedValue([]);
      prisma.storeApplication.findMany
        .mockResolvedValueOnce([{ login: 'SANJAR_T' }])
        .mockResolvedValueOnce([]);

      await expect(service.create(dto())).rejects.toMatchObject({
        response: { code: APPLICATION_ERROR.LOGIN_TAKEN },
      });
    });

    it('does not offer a suggestion that is taken', async () => {
      prisma.authAccount.findMany
        .mockResolvedValueOnce([{ login: 'sanjar_t' }])
        .mockImplementationOnce(
          ({ where }: { where: { OR: { login: { equals: string } }[] } }) =>
            // Every candidate except the last three is taken
            Promise.resolve(
              where.OR.slice(0, -3).map((c) => ({ login: c.login.equals })),
            ),
        );

      const error = await service.create(dto()).catch((e: unknown) => e);
      const { suggestions } = (error as ConflictException).getResponse() as {
        suggestions: string[];
      };

      expect(suggestions.length).toBeLessThanOrEqual(3);
    });
  });

  describe('getStatus', () => {
    it.each([
      ['an unknown id', null, TOKEN],
      ['no token', row(), undefined],
      ['a wrong token', row(), 'another-token'],
    ])('404 for %s (nothing is revealed)', async (_name, found, token) => {
      prisma.storeApplication.findUnique.mockResolvedValue(found);

      await expect(service.getStatus(ID, token)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('shows the status of a pending application without secrets', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(
        row({ telegramChatId: '555', phoneVerifiedAt: new Date() }),
      );

      const view = await service.getStatus(ID, TOKEN);

      expect(view).toMatchObject({
        number: 1042,
        status: 'PENDING',
        phoneVerified: true,
        botLinked: true,
        botLink: 'https://t.me/sthm23_bot?start=start-code',
        rejection: null,
        login: null,
        form: null,
      });
      expect(JSON.stringify(view)).not.toContain('HASH-NEVER-RETURNED');
      expect(JSON.stringify(view)).not.toContain(hashSecret(TOKEN));
    });

    it('gives the reason and the form to fix for a rejected application', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(
        row({
          status: StoreApplicationStatus.REJECTED,
          rejectReason: 'Укажите точный адрес',
          rejectFields: ['address'],
        }),
      );

      const view = await service.getStatus(ID, TOKEN);

      expect(view.rejection).toEqual({
        reason: 'Укажите точный адрес',
        fields: ['address'],
      });
      expect(view.form).toMatchObject({ address: 'Чиланзар' });
      expect(view.form).not.toHaveProperty('passwordHash');
    });

    it('gives the login (and no bot link) once approved', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(
        row({ status: StoreApplicationStatus.APPROVED }),
      );

      const view = await service.getStatus(ID, TOKEN);

      expect(view.login).toBe('sanjar_t');
      expect(view.botLink).toBeNull();
      expect(view.form).toBeNull();
    });
  });

  describe('update', () => {
    const rejected = () =>
      row({
        status: StoreApplicationStatus.REJECTED,
        rejectReason: 'Адрес',
        rejectFields: ['address'],
      });

    beforeEach(() => {
      prisma.storeApplication.updateMany.mockResolvedValue({ count: 1 });
    });

    it.each([StoreApplicationStatus.PENDING, StoreApplicationStatus.APPROVED])(
      'cannot edit a %s application',
      async (status) => {
        prisma.storeApplication.findUnique.mockResolvedValue(row({ status }));

        await expect(
          service.update(ID, TOKEN, { address: 'x' }),
        ).rejects.toMatchObject({
          response: { code: APPLICATION_ERROR.NOT_EDITABLE },
        });
        expect(prisma.storeApplication.updateMany).not.toHaveBeenCalled();
      },
    );

    it('404 with a wrong token', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(rejected());

      await expect(
        service.update(ID, 'wrong', { address: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('sends a rejected application back to PENDING with the changes, only if it is still REJECTED', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(rejected());
      const changes: UpdateStoreApplicationDto = {
        address: '  Чиланзар, ориентир: рынок ',
        inn: '307845120',
      };

      await service.update(ID, TOKEN, changes);

      const call = prisma.storeApplication.updateMany.mock.calls[0][0];
      expect(call.where).toEqual({
        id: ID,
        status: StoreApplicationStatus.REJECTED,
      });
      expect(call.data).toMatchObject({
        address: 'Чиланзар, ориентир: рынок',
        inn: '307845120',
        status: StoreApplicationStatus.PENDING,
        rejectReason: null,
        rejectFields: [],
        reviewedById: null,
        reviewedAt: null,
      });
      // No new password and the same phone: the old hash and the verification stay
      expect(call.data).not.toHaveProperty('passwordHash');
      expect(call.data).not.toHaveProperty('phoneVerifiedAt');
    });

    it('tells the admin chat about a resubmitted application', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(rejected());

      await service.update(ID, TOKEN, { storeName: 'Ёғоч Plus' });

      expect(platformBot.notifyResubmitted).toHaveBeenCalledWith(
        expect.objectContaining({ number: 1042, storeName: 'Ёғоч Plus' }),
      );
    });

    it('re-hashes a new password and drops the phone confirmation when the phone changes', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(rejected());

      await service.update(ID, TOKEN, {
        ownerPhone: '+998 90 999 88 77',
        password: 'NewSecret99',
      });

      const { data } = prisma.storeApplication.updateMany.mock.calls[0][0];
      expect(data.ownerPhone).toBe('+998909998877');
      expect(data.phoneVerifiedAt).toBeNull();
      await expect(
        HashingHelper.isMatch('NewSecret99', data.passwordHash as string),
      ).resolves.toBe(true);
    });

    it('clears the INN and the comment when sent empty', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(rejected());

      await service.update(ID, TOKEN, { inn: '', comment: '' });

      const { data } = prisma.storeApplication.updateMany.mock.calls[0][0];
      expect(data.inn).toBeNull();
      expect(data.comment).toBeNull();
    });

    it('409 when the application was taken by someone else meanwhile (count 0)', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(rejected());
      prisma.storeApplication.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.update(ID, TOKEN, { address: 'x' }),
      ).rejects.toMatchObject({
        response: { code: APPLICATION_ERROR.NOT_EDITABLE },
      });
    });

    it('409 when the phone now has another PENDING application', async () => {
      prisma.storeApplication.findUnique.mockResolvedValue(rejected());
      prisma.storeApplication.findFirst.mockResolvedValue({ id: 'other' });

      await expect(
        service.update(ID, TOKEN, { address: 'x' }),
      ).rejects.toMatchObject({
        response: { code: APPLICATION_ERROR.PENDING },
      });
      expect(prisma.storeApplication.updateMany).not.toHaveBeenCalled();
      // The check ignores the application itself
      expect(
        prisma.storeApplication.findFirst.mock.calls[0][0].where,
      ).toMatchObject({ id: { not: ID } });
    });
  });
});
