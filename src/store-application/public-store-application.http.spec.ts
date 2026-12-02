import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { getLoggerToken } from 'nestjs-pino';
import request from 'supertest';
import { authThrottleOptions } from '@auth/auth-throttle';
import { PrismaService } from '@prisma/prisma.service';
import { TelegramBotClient } from '../telegram/telegram-bot.client';
import { PlatformBotConfig } from './platform-bot.config';
import { PlatformBotController } from './platform-bot.controller';
import { PlatformBotService } from './platform-bot.service';
import { PublicStoreApplicationController } from './public-store-application.controller';
import { StoreApplicationService } from './store-application.service';

/**
 * The public application API through a real Nest app (same global prefix and
 * ValidationPipe as main.ts, real guard and rate limiter); only the database is a stub.
 */
const ID = '11111111-1111-4111-8111-111111111111';
const BASE = '/api/public/store-applications';
const HOOK = '/api/telegram-platform/webhook';
const SECRET = 'webhook-secret';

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

async function buildApp(extraEnv: Record<string, string> = {}) {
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
  const client = { sendWithMarkup: jest.fn().mockResolvedValue(undefined) };
  const env: Record<string, string> = {
    TELEGRAM_PLATFORM_BOT_TOKEN: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
    TELEGRAM_PLATFORM_WEBHOOK_SECRET: SECRET,
    PLATFORM_ADMIN_CHAT_ID: '-100123',
    ...extraEnv,
  };

  const module = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot(authThrottleOptions)],
    controllers: [PublicStoreApplicationController, PlatformBotController],
    providers: [
      StoreApplicationService,
      PlatformBotService,
      PlatformBotConfig,
      { provide: PrismaService, useValue: prisma },
      { provide: TelegramBotClient, useValue: client },
      { provide: ConfigService, useValue: { get: (n: string) => env[n] } },
      { provide: getLoggerToken(StoreApplicationService.name), useValue: logger },
      { provide: getLoggerToken(PlatformBotService.name), useValue: logger },
    ],
  }).compile();
  const app: INestApplication = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe()); // as in main.ts
  app.setGlobalPrefix('api');
  await app.init();

  return { app, prisma, client };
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

describe('platform bot webhook (HTTP)', () => {
  const update = {
    message: {
      text: '/start code',
      chat: { id: 5, type: 'private' },
      from: { id: 5, language_code: 'ru' },
    },
  };

  it('403 without or with a wrong secret header, and nothing is sent', async () => {
    const { app, client, prisma } = await buildApp();
    try {
      await request(app.getHttpServer()).post(HOOK).send(update).expect(403);
      await request(app.getHttpServer())
        .post(HOOK)
        .set('X-Telegram-Bot-Api-Secret-Token', 'nope')
        .send(update)
        .expect(403);
      expect(client.sendWithMarkup).not.toHaveBeenCalled();
      expect(prisma.storeApplication.findUnique).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('200 with the right secret; an unknown link gets a reply', async () => {
    const { app, client } = await buildApp();
    try {
      await request(app.getHttpServer())
        .post(HOOK)
        .set('X-Telegram-Bot-Api-Secret-Token', SECRET)
        .send(update)
        .expect(200, { ok: true });
      expect(client.sendWithMarkup).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('200 for an empty body (Telegram never sends one, but nothing may crash)', async () => {
    const { app } = await buildApp();
    try {
      await request(app.getHttpServer())
        .post(HOOK)
        .set('X-Telegram-Bot-Api-Secret-Token', SECRET)
        .send({})
        .expect(200);
    } finally {
      await app.close();
    }
  });

  it('404 when the bot is not configured (the route does not exist for outsiders)', async () => {
    const { app } = await buildApp({
      TELEGRAM_PLATFORM_BOT_TOKEN: '',
      TELEGRAM_PLATFORM_WEBHOOK_SECRET: '',
    });
    try {
      await request(app.getHttpServer())
        .post(HOOK)
        .set('X-Telegram-Bot-Api-Secret-Token', SECRET)
        .send(update)
        .expect(404);
    } finally {
      await app.close();
    }
  });
});
