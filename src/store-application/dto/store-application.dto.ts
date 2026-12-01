import { BusinessKind } from '@generated/enums';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { REGION_CODES } from '../../telegram/uz-regions';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Empty strings of optional fields become undefined */
const trimOptional = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const v = value.trim();

  return v === '' ? undefined : v;
};

/** «307 845 120» → «307845120» */
const digitsOnly = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const v = value.replace(/\s/g, '');

  return v === '' ? undefined : v;
};

/** «+998 (90) 123-45-67» → «+998901234567» */
const phoneNumber = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/[\s()-]/g, '') : value;

const PHONE_PATTERN = /^\+998\d{9}$/;
const LOGIN_PATTERN = /^[A-Za-z0-9._]{3,40}$/;
const LOGIN_MESSAGE = 'login may contain only latin letters, digits, dot and _';

/**
 * POST /public/store-applications. The same field rules as the admin form
 * (`CreateAdminStoreDto`). NOTE: the global ValidationPipe has no `transform`, so the
 * service normalizes the values again (see `StoreApplicationService`).
 */
export class CreateStoreApplicationDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  storeName!: string;

  @IsEnum(BusinessKind)
  businessKind!: BusinessKind;

  /** Region code, see `uz-regions.ts` */
  @IsIn([...REGION_CODES])
  city!: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(250)
  address!: string;

  @IsOptional()
  @Transform(digitsOnly)
  @IsString()
  @Matches(/^\d{9}$/, { message: 'inn must be exactly 9 digits' })
  inn?: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  ownerFullName!: string;

  /** +998 and 9 digits */
  @Transform(phoneNumber)
  @IsString()
  @Matches(PHONE_PATTERN, { message: 'phone must be +998 and 9 digits' })
  ownerPhone!: string;

  @Transform(trim)
  @IsString()
  @Matches(LOGIN_PATTERN, { message: LOGIN_MESSAGE })
  login!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(100)
  password!: string;

  @IsOptional()
  @Transform(trimOptional)
  @IsString()
  @MaxLength(500)
  comment?: string;
}

/**
 * PATCH /public/store-applications/:id — fix a rejected application. Every field is
 * optional; no `password` = keep the old one. An empty `inn` / `comment` clears it.
 */
export class UpdateStoreApplicationDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  storeName?: string;

  @IsOptional()
  @IsEnum(BusinessKind)
  businessKind?: BusinessKind;

  @IsOptional()
  @IsIn([...REGION_CODES])
  city?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(250)
  address?: string;

  /** `''` removes the INN */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/\s/g, '') : value,
  )
  @IsString()
  @Matches(/^(\d{9})?$/, { message: 'inn must be exactly 9 digits' })
  inn?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  ownerFullName?: string;

  @IsOptional()
  @Transform(phoneNumber)
  @IsString()
  @Matches(PHONE_PATTERN, { message: 'phone must be +998 and 9 digits' })
  ownerPhone?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Matches(LOGIN_PATTERN, { message: LOGIN_MESSAGE })
  login?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  password?: string;

  /** `''` removes the comment */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  comment?: string;
}
