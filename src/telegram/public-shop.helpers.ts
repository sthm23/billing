import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@generated/client';
import type { PrismaService } from '@prisma/prisma.service';
import { RentalErrorCode } from '../rental/rental.service';

/** 400 `RENTAL_DISABLED` unless the store switched rental on. */
export async function assertRentalEnabled(
  prisma: PrismaService,
  storeId: string,
): Promise<void> {
  const store = await prisma.store.findUnique({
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

/** «+998 90 123-45-67», «998901234567», «901234567» → «+998901234567»; anything else → null. */
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 9) return `+998${digits}`;
  if (digits.length === 12 && digits.startsWith('998')) return `+${digits}`;

  return null;
}

/** 1234567 → «1 234 567» (plain spaces, so the text is the same on every device). */
export function formatAmount(value: string | number): string {
  const [whole, fraction] = String(value).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

  return fraction && Number(fraction) !== 0
    ? `${grouped}.${fraction}`
    : grouped;
}

/** Attribute value as a person reads it: «6», «Красный», «да». */
export function attributeValueText(value: {
  valueString: string | null;
  valueNumber: { toString(): string } | null;
  valueBool: boolean | null;
}): string {
  if (value.valueString !== null) return value.valueString;
  if (value.valueNumber !== null) return value.valueNumber.toString();
  if (value.valueBool !== null) return value.valueBool ? 'да' : 'нет';

  return '';
}

/** Name / brand search and category (a direction includes its subcategories) as product filters. */
export function productFilters(query: {
  search?: string;
  categoryId?: string;
}): Prisma.ProductWhereInput[] {
  const and: Prisma.ProductWhereInput[] = [];
  const search = query.search?.trim();
  if (search) {
    and.push({
      OR: [
        { name: { contains: search, mode: 'insensitive' } },
        { brand: { name: { contains: search, mode: 'insensitive' } } },
      ],
    });
  }
  if (query.categoryId) {
    // A direction includes the products of its subcategories (two levels only)
    and.push({
      OR: [
        { categoryId: query.categoryId },
        { category: { parentId: query.categoryId } },
      ],
    });
  }

  return and;
}

/** Page size and number from raw query values (the global pipe leaves strings). */
export function pageOf(
  query: { pageSize?: number | string; currentPage?: number | string },
  defaults: { size: number; max: number },
): { pageSize: number; currentPage: number } {
  return {
    pageSize: Math.min(
      Math.max(Number(query.pageSize) || defaults.size, 1),
      defaults.max,
    ),
    currentPage: Math.max(Number(query.currentPage) || 1, 1),
  };
}

/** Prisma `select` of a variant's attribute values, as the shop shows them. */
export const VARIANT_ATTRIBUTES_SELECT = {
  select: {
    value: {
      select: {
        attributeId: true,
        valueString: true,
        valueNumber: true,
        valueBool: true,
        attribute: {
          select: { name: true, nameUz: true, nameEn: true, unit: true },
        },
      },
    },
  },
} as const;

export interface ShopVariantAttribute {
  attributeId: string;
  name: string;
  nameUz: string | null;
  nameEn: string | null;
  unit: string | null;
  value: string | number | boolean | null;
}

/** Rows selected with `VARIANT_ATTRIBUTES_SELECT` → what the API returns. */
export function mapVariantAttributes(
  rows: {
    value: {
      attributeId: string;
      valueString: string | null;
      valueNumber: { toString(): string } | null;
      valueBool: boolean | null;
      attribute: {
        name: string;
        nameUz: string | null;
        nameEn: string | null;
        unit: string | null;
      };
    };
  }[],
): ShopVariantAttribute[] {
  return rows.map(({ value }) => ({
    attributeId: value.attributeId,
    name: value.attribute.name,
    nameUz: value.attribute.nameUz,
    nameEn: value.attribute.nameEn,
    unit: value.attribute.unit,
    value:
      value.valueString ??
      (value.valueNumber !== null ? Number(value.valueNumber) : null) ??
      value.valueBool,
  }));
}

/** «Strapela 6», «Футболка M Красный»: product name and the variant's attribute values. */
export function variantLabel(
  productName: string,
  attributes: {
    value: {
      valueString: string | null;
      valueNumber: { toString(): string } | null;
      valueBool: boolean | null;
    };
  }[],
): string {
  const options = attributes
    .map((a) => attributeValueText(a.value))
    .filter(Boolean)
    .join(' ');

  return [productName, options].filter(Boolean).join(' ');
}
