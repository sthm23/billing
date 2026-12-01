import 'reflect-metadata';
import {
  Global,
  INestApplication,
  Module,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { getLoggerToken } from 'nestjs-pino';
import request from 'supertest';
import { authThrottleOptions } from '@auth/auth-throttle';
import { PrismaService } from '@prisma/prisma.service';
import { StoreApplicationModule } from './store-application.module';
import { StoreApplicationService } from './store-application.service';

/**
 * The public application API through a real Nest app (same global prefix and
 * ValidationPipe as main.ts, real guard and rate limiter); only the database is a stub.
 */
const ID = '11111111-1111-4111-8111-111111111111';
const BASE = '/api/public/store-applications';

const VALID = {
  storeName: 'Ёғоч',
  businessKind: 'BUILDING',
  city: 'tashkent_city',
  address: 'Чиланзар, ул. Бунёдкор 12',
  ownerFullName: 'Тухтамишев Санжар',
  ownerPhone: '+998901234567',
  login: 'sanjar_t',
  password: 'Secret123',
};

async function buildApp() {
  const prisma = {
    storeApplication: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: ID, number: 1042 }),
      updateMany: jest.fn(),
    },
    authAccount: { findMany: jest.fn().mockResolvedValue([]) },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $transaction: jest
      .fn()
      .mockImplementation((cb: (tx: unknown) => unknown) => cb(prisma)),
  };
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

  @Global()
  @Module({
    providers: [
      { provide: PrismaService, useValue: prisma },
      { provide: ConfigService, useValue: { get: () => undefined } },
      {
        provide: getLoggerToken(StoreApplicationService.name),
        useValue: logger,
      },
    ],
    exports: [
      PrismaService,
      ConfigService,
      getLoggerToken(StoreApplicationService.name),
    ],
  })
  class GlobalsStub {}

  const module = await Test.createTestingModule({
    imports: [
      ThrottlerModule.forRoot(authThrottleOptions),
      GlobalsStub,
      StoreApplicationModule,
    ],
  }).compile();
  const app: INestApplication = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe()); // as in main.ts
  app.setGlobalPrefix('api');
  await app.init();

  return { app, prisma };
}

describe('public store applications (HTTP)', () => {
  let app: INestApplication;
  let prisma: Awaited<ReturnType<typeof buildApp>>['prisma'];

  // A fresh app (and rate limiter) per test: invalid requests count against the limit too
  beforeEach(async () => {
    ({ app, prisma } = await buildApp());
  });

  afterEach(() => app.close());

  it('POST creates an application without any login: 201 with the token and the bot link', async () => {
    const res = await request(app.getHttpServer()).post(BASE).send(VALID);

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: ID, number: 1042 });
    expect(typeof res.body.statusToken).toBe('string');
    expect(res.body.botLink).toMatch(/^https:\/\/t\.me\/sthm23_bot\?start=/);
    expect(res.body).not.toHaveProperty('passwordHash');
  });

  it.each([
    ['a phone that is not +998…', { ownerPhone: '+79001234567' }],
    ['a short password', { password: 'short' }],
    ['a login with a space', { login: 'san jar' }],
    ['an unknown region', { city: 'atlantis' }],
    ['an INN of 8 digits', { inn: '12345678' }],
    ['an unknown business kind', { businessKind: 'BANK' }],
    ['no store name', { storeName: '   ' }],
  ])('POST 400 for %s', async (_name, patch) => {
    const before = prisma.storeApplication.create.mock.calls.length;
    const res = await request(app.getHttpServer())
      .post(BASE)
      .send({ ...VALID, ...patch });

    expect(res.status).toBe(400);
    expect(prisma.storeApplication.create.mock.calls.length).toBe(before);
  });

  it('GET 404 without the status token, and the same 404 for an unknown id', async () => {
    const res = await request(app.getHttpServer()).get(`${BASE}/${ID}`);

    expect(res.status).toBe(404);
  });

  it('GET 400 for an id that is not a uuid', async () => {
    await request(app.getHttpServer()).get(`${BASE}/not-a-uuid`).expect(400);
  });

  it('PATCH 404 without the status token', async () => {
    await request(app.getHttpServer())
      .patch(`${BASE}/${ID}`)
      .send({ address: 'x' })
      .expect(404);
  });
});

describe('public store applications: rate limit', () => {
  it('429 after 5 applications from one address within the hour', async () => {
    const { app } = await buildApp();
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await request(app.getHttpServer()).post(BASE).send(VALID);
        statuses.push(res.status);
      }

      expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
    } finally {
      await app.close();
    }
  });
});
