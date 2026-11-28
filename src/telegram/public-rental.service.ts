import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@generated/client';
import { PrismaService } from '@prisma/prisma.service';
import { FileHelper } from '@shared/helper/file.helper';
import {
  peakOccupancy,
  RentalAvailabilityService,
} from '../rental/rental-availability.service';
import {
  addLocalDays,
  rentalBoundary,
  todayLocalDate,
} from '../rental/rental-days';
import { RentalErrorCode } from '../rental/rental.service';
import {
  RentalCalendarQueryDto,
  RentalPeriodQueryDto,
  RentalProductsQueryDto,
} from './dto/public-shop.dto';
import {
  mapVariantAttributes,
  pageOf,
  productFilters,
  type ShopVariantAttribute,
  VARIANT_ATTRIBUTES_SELECT,
} from './public-shop.helpers';
import { RENTABLE_VARIANT, rentableProducts } from './public-shop.service';
import {
  boundaryOrThrow,
  invalidPeriod,
  type RentalPeriod,
  resolveRentalPeriod,
} from './rental-period';
import type { ShopContext } from './shop-context';
import { PUBLIC_SHOP, RENTAL_SHOP } from './telegram.constants';

interface Label {
  name: string;
  nameUz: string | null;
  nameEn: string | null;
}

const LABEL_SELECT = { name: true, nameUz: true, nameEn: true } as const;

/** The period of a request, as the customer sees it (days come from the server). */
export interface RentalPeriodInfo {
  startDate: string;
  endDate: string;
  days: number;
}

export interface RentalProductListItem {
  id: string;
  name: string;
  brand: string | null;
  category: Label | null;
  imageUrl: string | null;
  pricePerDayFrom: Prisma.Decimal;
  pricePerDayTo: Prisma.Decimal;
  /** Price of one unit for the whole period; `null` without a period */
  periodPriceFrom: Prisma.Decimal | null;
  periodPriceTo: Prisma.Decimal | null;
  /** Free units of all variants on the period, all warehouses together; `null` without a period */
  available: number | null;
  isAvailable: boolean | null;
}

export interface RentalProductList {
  currentPage: number;
  pageSize: number;
  total: number;
  period: RentalPeriodInfo | null;
  data: RentalProductListItem[];
}

export interface RentalVariant {
  id: string;
  pricePerDay: Prisma.Decimal;
  periodPrice: Prisma.Decimal | null;
  available: number | null;
  isAvailable: boolean | null;
  attributes: ShopVariantAttribute[];
}

export interface RentalProduct {
  id: string;
  name: string;
  brand: string | null;
  category: Label | null;
  description: string | null;
  images: string[];
  period: RentalPeriodInfo | null;
  variants: RentalVariant[];
}

export interface RentalCalendar {
  from: string;
  to: string;
  variants: {
    variantId: string;
    days: { date: string; available: number }[];
  }[];
}

const periodInfo = (period: RentalPeriod | null): RentalPeriodInfo | null =>
  period
    ? {
        startDate: period.startDate,
        endDate: period.endDate,
        days: period.days,
      }
    : null;

/**
 * Rental catalog of the store's Telegram shop (docs/telegram-shop/RENTAL-PLAN.md, stage 1):
 * rentable variants, the price for a period and free units on its dates. Prices, days and
 * availability are computed here by the rental rules (`RentalAvailabilityService`); the client
 * only shows them. Free units are summed over the active warehouses of the store: a booking
 * lives on one warehouse, so the figure is information and the employee checks it on
 * confirmation. Nothing is written.
 */
@Injectable()
export class PublicRentalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: RentalAvailabilityService,
  ) {}

  async listProducts(
    shop: ShopContext,
    query: RentalProductsQueryDto,
  ): Promise<RentalProductList> {
    await this.assertRentalEnabled(shop.storeId);
    const period = resolveRentalPeriod(query.startDate, query.endDate);
    const { pageSize, currentPage } = pageOf(query, {
      size: PUBLIC_SHOP.DEFAULT_PAGE_SIZE,
      max: PUBLIC_SHOP.MAX_PAGE_SIZE,
    });
    const where: Prisma.ProductWhereInput = {
      AND: [rentableProducts(shop.storeId), ...productFilters(query)],
    };

    const [total, rows] = await Promise.all([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({
        where,
        skip: (currentPage - 1) * pageSize,
        take: pageSize,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        select: {
          id: true,
          name: true,
          brand: { select: { name: true } },
          category: { select: LABEL_SELECT },
          images: {
            orderBy: [{ isMain: 'desc' }, { order: 'asc' }],
            take: 1,
            select: { key: true },
          },
          variants: {
            where: RENTABLE_VARIANT,
            select: { id: true, rentPricePerDay: true },
          },
        },
      }),
    ]);

    const free = period
      ? await this.freeUnits(
          shop.storeId,
          rows.flatMap((p) => p.variants.map((v) => v.id)),
          period,
        )
      : null;

    return {
      currentPage,
      pageSize,
      total,
      period: periodInfo(period),
      data: rows.map((product) => {
        const prices = product.variants.map(dayPrice);
        const from = Prisma.Decimal.min(...prices);
        const to = Prisma.Decimal.max(...prices);
        const available = free
          ? product.variants.reduce((sum, v) => sum + (free.get(v.id) ?? 0), 0)
          : null;

        return {
          id: product.id,
          name: product.name,
          brand: product.brand?.name ?? null,
          category: product.category,
          imageUrl: product.images[0]
            ? FileHelper.toPublicUrl(product.images[0].key)
            : null,
          pricePerDayFrom: from,
          pricePerDayTo: to,
          periodPriceFrom: period ? from.mul(period.days) : null,
          periodPriceTo: period ? to.mul(period.days) : null,
          available,
          isAvailable: available === null ? null : available > 0,
        };
      }),
    };
  }

  async getProduct(
    shop: ShopContext,
    id: string,
    query: RentalPeriodQueryDto,
  ): Promise<RentalProduct> {
    await this.assertRentalEnabled(shop.storeId);
    const period = resolveRentalPeriod(query.startDate, query.endDate);
    const product = await this.prisma.product.findFirst({
      where: { id, ...rentableProducts(shop.storeId) },
      select: {
        id: true,
        name: true,
        description: true,
        brand: { select: { name: true } },
        category: { select: LABEL_SELECT },
        images: {
          orderBy: [{ isMain: 'desc' }, { order: 'asc' }],
          select: { key: true },
        },
        variants: {
          where: RENTABLE_VARIANT,
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            rentPricePerDay: true,
            attributes: VARIANT_ATTRIBUTES_SELECT,
          },
        },
      },
    });
    if (!product) throw new NotFoundException('Product not found');

    const free = period
      ? await this.freeUnits(
          shop.storeId,
          product.variants.map((v) => v.id),
          period,
        )
      : null;

    return {
      id: product.id,
      name: product.name,
      brand: product.brand?.name ?? null,
      category: product.category,
      description: product.description,
      images: product.images.map((i) => FileHelper.toPublicUrl(i.key)),
      period: periodInfo(period),
      variants: product.variants.map((variant) => {
        const available = free ? (free.get(variant.id) ?? 0) : null;

        return {
          id: variant.id,
          pricePerDay: dayPrice(variant),
          periodPrice: period ? dayPrice(variant).mul(period.days) : null,
          available,
          isAvailable: available === null ? null : available > 0,
          attributes: mapVariantAttributes(variant.attributes),
        };
      }),
    };
  }

  /**
   * Free units per variant and per day, for the date picker: day `d` is the window
   * `[d 12:00, d+1 12:00)` (as `GET /rental/calendar`), summed over the store's warehouses.
   */
  async getCalendar(
    shop: ShopContext,
    id: string,
    query: RentalCalendarQueryDto,
  ): Promise<RentalCalendar> {
    await this.assertRentalEnabled(shop.storeId);
    const { from, to } = query;
    boundaryOrThrow(from);
    boundaryOrThrow(to);
    if (from < todayLocalDate())
      throw invalidPeriod('Start date is in the past');
    if (to < from) throw invalidPeriod('End date is before the start date');
    if (addLocalDays(from, RENTAL_SHOP.CALENDAR_MAX_DAYS) <= to) {
      throw invalidPeriod(
        `The calendar covers at most ${RENTAL_SHOP.CALENDAR_MAX_DAYS} days`,
      );
    }

    const product = await this.prisma.product.findFirst({
      where: { id, ...rentableProducts(shop.storeId) },
      select: { variants: { where: RENTABLE_VARIANT, select: { id: true } } },
    });
    if (!product) throw new NotFoundException('Product not found');
    const variantIds = product.variants.map((v) => v.id);

    const dates: string[] = [];
    for (let d = from; d <= to; d = addLocalDays(d, 1)) dates.push(d);

    const inventories = await this.prisma.inventory.findMany({
      where: {
        variantId: { in: variantIds },
        warehouse: { storeId: shop.storeId, isActive: true },
      },
      select: { warehouseId: true, variantId: true, quantity: true },
    });
    const warehouseIds = [...new Set(inventories.map((i) => i.warehouseId))];
    const range = {
      from: rentalBoundary(from),
      to: rentalBoundary(addLocalDays(to, 1)),
    };
    const occupancies = await Promise.all(
      warehouseIds.map((warehouseId) =>
        this.availability.findOccupancy(this.prisma, {
          warehouseId,
          variantIds,
          range,
        }),
      ),
    );

    const days = new Map(
      variantIds.map((v) => [v, new Array<number>(dates.length).fill(0)]),
    );
    warehouseIds.forEach((warehouseId, w) => {
      for (const inv of inventories.filter(
        (i) => i.warehouseId === warehouseId,
      )) {
        const intervals = occupancies[w].filter(
          (o) => o.variantId === inv.variantId,
        );
        const perDay = days.get(inv.variantId);
        if (!perDay) continue;
        dates.forEach((date, i) => {
          const busy = peakOccupancy(intervals, {
            from: rentalBoundary(date),
            to: rentalBoundary(addLocalDays(date, 1)),
          });
          perDay[i] += Math.max(0, inv.quantity - busy);
        });
      }
    });

    return {
      from,
      to,
      variants: variantIds.map((variantId) => ({
        variantId,
        days: dates.map((date, i) => ({
          date,
          available: days.get(variantId)?.[i] ?? 0,
        })),
      })),
    };
  }

  /** Same answer as `RENTAL_DISABLED` of the staff rental API. */
  private async assertRentalEnabled(storeId: string): Promise<void> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { rentalEnabled: true },
    });
    if (!store?.rentalEnabled) {
      throw new BadRequestException({
        code: RentalErrorCode.RENTAL_DISABLED,
        message: 'Rental is disabled for this store',
      });
    }
  }

  /** Free units per variant on the period, summed over the active warehouses of the store. */
  private async freeUnits(
    storeId: string,
    variantIds: string[],
    period: RentalPeriod,
  ): Promise<Map<string, number>> {
    const total = new Map(variantIds.map((id) => [id, 0]));
    if (variantIds.length === 0) return total;
    const warehouses = await this.prisma.warehouse.findMany({
      where: { storeId, isActive: true },
      select: { id: true },
    });
    const perWarehouse = await Promise.all(
      warehouses.map((w) =>
        this.availability.getAvailability(this.prisma, {
          warehouseId: w.id,
          variantIds,
          range: period.range,
        }),
      ),
    );
    for (const rows of perWarehouse) {
      for (const row of rows) {
        total.set(
          row.variantId,
          (total.get(row.variantId) ?? 0) + row.available,
        );
      }
    }

    return total;
  }
}

/** Variants are selected with `rentPricePerDay: { not: null }`, so the price is there. */
function dayPrice(variant: {
  rentPricePerDay: Prisma.Decimal | null;
}): Prisma.Decimal {
  return variant.rentPricePerDay as Prisma.Decimal;
}
