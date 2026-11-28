import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@generated/client';
import type { PrismaService } from '@prisma/prisma.service';
import type { RentalAvailabilityService } from '../rental/rental-availability.service';
import {
  RentalCalendarQueryDto,
  RentalPeriodQueryDto,
  RentalProductsQueryDto,
} from './dto/public-shop.dto';
import { PublicRentalService } from './public-rental.service';
import type { ShopContext } from './shop-context';
import { INVALID_RENTAL_PERIOD } from './telegram.constants';

const STORE = 'store-1';
const V1 = '11111111-1111-4111-8111-111111111111';
const V2 = '22222222-2222-4222-8222-222222222222';
const P1 = '33333333-3333-4333-8333-333333333333';
const D = (value: string | number) => new Prisma.Decimal(value);

const shop: ShopContext = {
  storeId: STORE,
  storeName: 'Salon',
  slug: 'salon',
  botTokenEnc: 'v1:enc',
  notifyChatId: null,
  telegramUserId: '4242',
  languageCode: 'ru',
};

const query = <T extends object>(Dto: new () => T, values: Partial<T>): T =>
  Object.assign(new Dto(), values);

/** Noon in Asia/Tashkent (UTC+5) of a date */
const noon = (date: string) => new Date(`${date}T07:00:00.000Z`);

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BadRequestException) {
      return (error.getResponse() as { code?: string }).code;
    }
    throw error;
  }

  return undefined;
}

describe('PublicRentalService', () => {
  let prisma: {
    store: { findUnique: jest.Mock };
    product: { count: jest.Mock; findMany: jest.Mock; findFirst: jest.Mock };
    warehouse: { findMany: jest.Mock };
    inventory: { findMany: jest.Mock };
  };
  let availability: { getAvailability: jest.Mock; findOccupancy: jest.Mock };
  let service: PublicRentalService;

  beforeAll(() => {
    process.env.S3_PUBLIC_URL = 'https://s3.example/sthm-media';
    // 2026-11-28 13:00 in Tashkent
    jest.useFakeTimers({ now: new Date('2026-11-28T08:00:00Z') });
  });
  afterAll(() => jest.useRealTimers());

  beforeEach(() => {
    prisma = {
      store: {
        findUnique: jest.fn().mockResolvedValue({ rentalEnabled: true }),
      },
      product: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      warehouse: {
        findMany: jest.fn().mockResolvedValue([{ id: 'w1' }, { id: 'w2' }]),
      },
      inventory: { findMany: jest.fn().mockResolvedValue([]) },
    };
    availability = {
      getAvailability: jest.fn().mockResolvedValue([]),
      findOccupancy: jest.fn().mockResolvedValue([]),
    };
    service = new PublicRentalService(
      prisma as unknown as PrismaService,
      availability as unknown as RentalAvailabilityService,
    );
  });

  describe('when rental is off for the store', () => {
    beforeEach(() => {
      prisma.store.findUnique.mockResolvedValue({ rentalEnabled: false });
    });

    it('answers RENTAL_DISABLED everywhere and reads no products', async () => {
      const calls = [
        service.listProducts(shop, new RentalProductsQueryDto()),
        service.getProduct(shop, P1, new RentalPeriodQueryDto()),
        service.getCalendar(
          shop,
          P1,
          query(RentalCalendarQueryDto, {
            from: '2026-12-01',
            to: '2026-12-05',
          }),
        ),
      ];

      for (const call of calls) {
        expect(await codeOf(call)).toBe('RENTAL_DISABLED');
      }
      expect(prisma.product.findMany).not.toHaveBeenCalled();
      expect(prisma.product.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('listProducts', () => {
    const row = {
      id: P1,
      name: 'Платье Белла',
      brand: { name: 'Bella' },
      category: { name: 'Платья', nameUz: null, nameEn: null },
      images: [{ key: 'products/store-1/a.jpg' }],
      variants: [
        { id: V1, rentPricePerDay: D('400000') },
        { id: V2, rentPricePerDay: D('600000') },
      ],
    };

    it('shows only this store, not archived, with a rentable variant that has a day price', async () => {
      await service.listProducts(shop, new RentalProductsQueryDto());

      const args = prisma.product.findMany.mock.calls[0][0];
      expect(args.where.AND[0]).toEqual({
        storeId: STORE,
        isArchived: false,
        variants: { some: { canRent: true, rentPricePerDay: { not: null } } },
      });
      expect(args.select.variants.where).toEqual({
        canRent: true,
        rentPricePerDay: { not: null },
      });
    });

    it('without dates: day prices only, no availability work', async () => {
      prisma.product.count.mockResolvedValue(1);
      prisma.product.findMany.mockResolvedValue([row]);

      const list = await service.listProducts(
        shop,
        new RentalProductsQueryDto(),
      );

      expect(list.period).toBeNull();
      expect(list.data[0]).toMatchObject({
        id: P1,
        brand: 'Bella',
        imageUrl: 'https://s3.example/sthm-media/products/store-1/a.jpg',
        available: null,
        isAvailable: null,
        periodPriceFrom: null,
        periodPriceTo: null,
      });
      expect(list.data[0].pricePerDayFrom.toString()).toBe('400000');
      expect(list.data[0].pricePerDayTo.toString()).toBe('600000');
      expect(availability.getAvailability).not.toHaveBeenCalled();
    });

    it('with dates: the server prices the period and sums free units over the warehouses', async () => {
      prisma.product.count.mockResolvedValue(1);
      prisma.product.findMany.mockResolvedValue([row]);
      availability.getAvailability.mockImplementation(
        (_db: unknown, p: { warehouseId: string }) =>
          Promise.resolve(
            p.warehouseId === 'w1'
              ? [
                  { variantId: V1, owned: 1, available: 1 },
                  { variantId: V2, owned: 0, available: 0 },
                ]
              : [
                  { variantId: V1, owned: 2, available: 1 },
                  { variantId: V2, owned: 1, available: 0 },
                ],
          ),
      );

      const list = await service.listProducts(
        shop,
        query(RentalProductsQueryDto, {
          startDate: '2026-12-01',
          endDate: '2026-12-03',
        }),
      );

      expect(list.period).toEqual({
        startDate: '2026-12-01',
        endDate: '2026-12-03',
        days: 2,
      });
      expect(list.data[0].periodPriceFrom?.toString()).toBe('800000');
      expect(list.data[0].periodPriceTo?.toString()).toBe('1200000');
      expect(list.data[0].available).toBe(2);
      expect(list.data[0].isAvailable).toBe(true);
      expect(availability.getAvailability).toHaveBeenCalledTimes(2);
      expect(availability.getAvailability.mock.calls[0][1]).toEqual({
        warehouseId: 'w1',
        variantIds: [V1, V2],
        range: { from: noon('2026-12-01'), to: noon('2026-12-03') },
      });
    });

    it('a product with no free unit on the dates is marked unavailable', async () => {
      prisma.product.count.mockResolvedValue(1);
      prisma.product.findMany.mockResolvedValue([row]);
      availability.getAvailability.mockResolvedValue([
        { variantId: V1, owned: 1, available: 0 },
        { variantId: V2, owned: 1, available: 0 },
      ]);

      const list = await service.listProducts(
        shop,
        query(RentalProductsQueryDto, {
          startDate: '2026-12-01',
          endDate: '2026-12-03',
        }),
      );

      expect(list.data[0]).toMatchObject({ available: 0, isAvailable: false });
    });

    it('refuses a period outside the shop limits before reading anything', async () => {
      expect(
        await codeOf(
          service.listProducts(
            shop,
            query(RentalProductsQueryDto, { startDate: '2026-12-01' }),
          ),
        ),
      ).toBe(INVALID_RENTAL_PERIOD);
      expect(
        await codeOf(
          service.listProducts(
            shop,
            query(RentalProductsQueryDto, {
              startDate: '2026-11-20',
              endDate: '2026-11-22',
            }),
          ),
        ),
      ).toBe(INVALID_RENTAL_PERIOD);
      expect(prisma.product.findMany).not.toHaveBeenCalled();
    });

    it('treats a page size from the raw query string', async () => {
      await service.listProducts(
        shop,
        query(RentalProductsQueryDto, {
          pageSize: '5' as unknown as number,
          currentPage: '3' as unknown as number,
        }),
      );

      const args = prisma.product.findMany.mock.calls[0][0];
      expect(args.take).toBe(5);
      expect(args.skip).toBe(10);
    });
  });

  describe('getProduct', () => {
    it('is scoped to the store; a missing or non-rentable product is 404', async () => {
      await expect(
        service.getProduct(shop, P1, new RentalPeriodQueryDto()),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(prisma.product.findFirst.mock.calls[0][0].where).toEqual({
        id: P1,
        storeId: STORE,
        isArchived: false,
        variants: { some: { canRent: true, rentPricePerDay: { not: null } } },
      });
    });

    it('returns variants with the period price and free units', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: P1,
        name: 'Платье Белла',
        description: null,
        brand: null,
        category: null,
        images: [],
        variants: [
          {
            id: V1,
            rentPricePerDay: D('400000'),
            attributes: [
              {
                value: {
                  attributeId: 'a1',
                  valueString: 'M',
                  valueNumber: null,
                  valueBool: null,
                  attribute: {
                    name: 'Размер',
                    nameUz: 'Oʻlcham',
                    nameEn: null,
                    unit: null,
                  },
                },
              },
            ],
          },
        ],
      });
      availability.getAvailability.mockResolvedValue([
        { variantId: V1, owned: 1, available: 1 },
      ]);

      const product = await service.getProduct(
        shop,
        P1,
        query(RentalPeriodQueryDto, {
          startDate: '2026-12-01',
          endDate: '2026-12-04',
        }),
      );

      expect(product.period?.days).toBe(3);
      expect(product.variants[0]).toMatchObject({
        id: V1,
        available: 2,
        isAvailable: true,
        attributes: [{ name: 'Размер', nameUz: 'Oʻlcham', value: 'M' }],
      });
      expect(product.variants[0].pricePerDay.toString()).toBe('400000');
      expect(product.variants[0].periodPrice?.toString()).toBe('1200000');
    });
  });

  describe('getCalendar', () => {
    beforeEach(() => {
      prisma.product.findFirst.mockResolvedValue({ variants: [{ id: V1 }] });
    });

    it('free units per day: a booking holds a unit from its start noon to its end noon', async () => {
      prisma.inventory.findMany.mockResolvedValue([
        { warehouseId: 'w1', variantId: V1, quantity: 2 },
      ]);
      availability.findOccupancy.mockResolvedValue([
        {
          variantId: V1,
          rentalId: 'r1',
          cleaningId: null,
          from: noon('2026-12-02'),
          to: noon('2026-12-04'),
          quantity: 1,
        },
      ]);

      const calendar = await service.getCalendar(
        shop,
        P1,
        query(RentalCalendarQueryDto, { from: '2026-12-01', to: '2026-12-05' }),
      );

      expect(calendar.variants).toHaveLength(1);
      expect(calendar.variants[0].days).toEqual([
        { date: '2026-12-01', available: 2 },
        { date: '2026-12-02', available: 1 },
        { date: '2026-12-03', available: 1 },
        { date: '2026-12-04', available: 2 },
        { date: '2026-12-05', available: 2 },
      ]);
    });

    it('sums over warehouses and never goes below zero', async () => {
      prisma.inventory.findMany.mockResolvedValue([
        { warehouseId: 'w1', variantId: V1, quantity: 1 },
        { warehouseId: 'w2', variantId: V1, quantity: 1 },
      ]);
      availability.findOccupancy.mockImplementation(
        (_db: unknown, p: { warehouseId: string }) =>
          Promise.resolve(
            p.warehouseId === 'w1'
              ? [
                  {
                    variantId: V1,
                    rentalId: 'r1',
                    cleaningId: null,
                    from: noon('2026-12-01'),
                    to: noon('2026-12-02'),
                    quantity: 3,
                  },
                ]
              : [],
          ),
      );

      const calendar = await service.getCalendar(
        shop,
        P1,
        query(RentalCalendarQueryDto, { from: '2026-12-01', to: '2026-12-02' }),
      );

      // day 1: w1 is overbooked (0), w2 is free (1); day 2: both free
      expect(calendar.variants[0].days.map((d) => d.available)).toEqual([1, 2]);
    });

    it('reads inventory of this store only', async () => {
      await service.getCalendar(
        shop,
        P1,
        query(RentalCalendarQueryDto, { from: '2026-12-01', to: '2026-12-02' }),
      );

      expect(prisma.inventory.findMany.mock.calls[0][0].where).toEqual({
        variantId: { in: [V1] },
        warehouse: { storeId: STORE, isActive: true },
      });
    });

    it.each([
      ['a past start', '2026-11-27', '2026-12-02'],
      ['an end before the start', '2026-12-05', '2026-12-01'],
      ['more than 93 days', '2026-12-01', '2027-03-05'],
      ['a date that does not exist', '2026-02-31', '2026-03-03'],
    ])('refuses %s', async (_name, from, to) => {
      expect(
        await codeOf(
          service.getCalendar(
            shop,
            P1,
            query(RentalCalendarQueryDto, { from, to }),
          ),
        ),
      ).toBe(INVALID_RENTAL_PERIOD);
    });

    it('allows exactly 93 days', async () => {
      await expect(
        service.getCalendar(
          shop,
          P1,
          query(RentalCalendarQueryDto, {
            from: '2026-12-01',
            to: '2027-03-03',
          }),
        ),
      ).resolves.toBeDefined();
    });

    it('404 for a missing product', async () => {
      prisma.product.findFirst.mockResolvedValue(null);

      await expect(
        service.getCalendar(
          shop,
          P1,
          query(RentalCalendarQueryDto, {
            from: '2026-12-01',
            to: '2026-12-02',
          }),
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
