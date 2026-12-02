import 'reflect-metadata';
import {
  type CanActivate,
  type ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { UserRole } from '@generated/enums';
import { AuthJWTGuard } from '@auth/guard/auth.guard';
import { AdminStoreApplicationsController } from './admin-store-applications.controller';
import { AdminStoreApplicationsService } from './admin-store-applications.service';

/**
 * The admin routes through a real Nest app: the real `AdminGuard`, the same global prefix and
 * ValidationPipe as main.ts. Only the JWT guard (a header says who is calling) and the service
 * are stubs.
 */
const ID = '11111111-1111-4111-8111-111111111111';
const CATEGORY = '44444444-4444-4444-8444-444444444444';
const BASE = '/api/admin/store-applications';

/** `x-role` header → the user the JWT guard would have put on the request */
const fakeJwt: CanActivate = {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<{
      headers: Record<string, string>;
      user?: unknown;
    }>();
    const role = req.headers['x-role'];
    if (!role) return false;
    req.user = {
      id: 'u1',
      role,
      auth: { isActive: true },
    };

    return true;
  },
};

const FORM = {
  name: 'Ёғоч',
  categoryId: CATEGORY,
  warehouseName: 'Основной склад',
  salesEnabled: true,
  rentalEnabled: false,
};

describe('admin store applications (HTTP)', () => {
  let app: INestApplication;
  const service = {
    list: jest.fn(),
    counts: jest.fn(),
    findOne: jest.fn(),
    approve: jest.fn(),
    reject: jest.fn(),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [AdminStoreApplicationsController],
      providers: [
        { provide: AdminStoreApplicationsService, useValue: service },
      ],
    })
      .overrideGuard(AuthJWTGuard)
      .useValue(fakeJwt)
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe()); // as in main.ts
    app.setGlobalPrefix('api');
    await app.init();
  });

  beforeEach(() => {
    jest.resetAllMocks();
    service.list.mockResolvedValue({ data: [] });
    service.counts.mockResolvedValue({ pending: 1 });
    service.findOne.mockResolvedValue({ id: ID });
    service.approve.mockResolvedValue({ id: ID });
    service.reject.mockResolvedValue({ id: ID });
  });

  afterAll(() => app.close());

  const asAdmin = (r: request.Test) => r.set('x-role', UserRole.ADMIN);

  it.each([UserRole.OWNER, UserRole.USER])(
    '403 for a %s on every route, and the service is not called',
    async (role) => {
      const http = app.getHttpServer();
      const as = (r: request.Test) => r.set('x-role', role);

      await as(request(http).get(BASE)).expect(403);
      await as(request(http).get(`${BASE}/counts`)).expect(403);
      await as(request(http).get(`${BASE}/${ID}`)).expect(403);
      await as(request(http).post(`${BASE}/${ID}/approve`).send(FORM)).expect(
        403,
      );
      await as(
        request(http).post(`${BASE}/${ID}/reject`).send({ reason: 'x' }),
      ).expect(403);
      expect(service.list).not.toHaveBeenCalled();
      expect(service.approve).not.toHaveBeenCalled();
      expect(service.reject).not.toHaveBeenCalled();
    },
  );

  it('refused when nobody is signed in', async () => {
    await request(app.getHttpServer()).get(BASE).expect(403);
  });

  it('GET /counts is its own route (not taken for an :id)', async () => {
    await asAdmin(request(app.getHttpServer()).get(`${BASE}/counts`)).expect(
      200,
      { pending: 1 },
    );
    expect(service.findOne).not.toHaveBeenCalled();
  });

  it('GET list passes the filters as numbers', async () => {
    await asAdmin(
      request(app.getHttpServer()).get(
        `${BASE}?status=PENDING&pageSize=10&currentPage=2&search=A-1042`,
      ),
    ).expect(200);

    expect(service.list).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'PENDING',
        pageSize: 10,
        currentPage: 2,
        search: 'A-1042',
      }),
    );
  });

  it('GET list 400 for an unknown status', async () => {
    await asAdmin(
      request(app.getHttpServer()).get(`${BASE}?status=DONE`),
    ).expect(400);
  });

  it('GET :id 400 for an id that is not a uuid', async () => {
    await asAdmin(request(app.getHttpServer()).get(`${BASE}/nope`)).expect(400);
  });

  describe('approve', () => {
    it('200 with a valid form; the login may be sent', async () => {
      await asAdmin(
        request(app.getHttpServer())
          .post(`${BASE}/${ID}/approve`)
          .send({ ...FORM, login: ' sanjar_t2 ' }),
      ).expect(201);

      expect(service.approve).toHaveBeenCalledWith(
        ID,
        expect.objectContaining({ name: 'Ёғоч', login: 'sanjar_t2' }),
        expect.objectContaining({ id: 'u1' }),
      );
    });

    it.each([
      ['no direction (category)', { categoryId: undefined }],
      ['no warehouse name', { warehouseName: '' }],
      ['neither sales nor rental decided', { salesEnabled: undefined }],
      ['a login with a space', { login: 'san jar' }],
    ])('400 for %s', async (_name, patch) => {
      await asAdmin(
        request(app.getHttpServer())
          .post(`${BASE}/${ID}/approve`)
          .send({ ...FORM, ...patch }),
      ).expect(400);
      expect(service.approve).not.toHaveBeenCalled();
    });

    it('the applicant’s owner data cannot be injected: an `owner` in the body is ignored', async () => {
      await asAdmin(
        request(app.getHttpServer())
          .post(`${BASE}/${ID}/approve`)
          .send({
            ...FORM,
            owner: { fullName: 'x', phone: '+998900000000', login: 'evil' },
          }),
      ).expect(201);

      // The service never reads `dto.owner`: the owner comes from the application, and the
      // login stays the applicant's unless the admin sends `login` itself
      expect(service.approve.mock.calls[0][1].login).toBeUndefined();
    });
  });

  describe('reject', () => {
    it('201 with a reason and known fields', async () => {
      await asAdmin(
        request(app.getHttpServer())
          .post(`${BASE}/${ID}/reject`)
          .send({ reason: 'Нужен точный адрес', fields: ['address', 'inn'] }),
      ).expect(201);

      expect(service.reject).toHaveBeenCalledWith(
        ID,
        expect.objectContaining({ reason: 'Нужен точный адрес' }),
        expect.anything(),
      );
    });

    it.each([
      ['no reason', {}],
      ['an empty reason', { reason: '   ' }],
      ['a reason over 500 characters', { reason: 'a'.repeat(501) }],
      ['an unknown field', { reason: 'x', fields: ['passwordHash'] }],
    ])('400 for %s', async (_name, body) => {
      await asAdmin(
        request(app.getHttpServer()).post(`${BASE}/${ID}/reject`).send(body),
      ).expect(400);
      expect(service.reject).not.toHaveBeenCalled();
    });
  });
});
