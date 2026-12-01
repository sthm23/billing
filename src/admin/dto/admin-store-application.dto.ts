import { StoreApplicationStatus } from '@generated/enums';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { LOGIN_PATTERN } from '../../store-application/application-secrets';
import { NewStoreDetailsDto } from './admin-store.dto';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** GET /admin/store-applications */
export class AdminApplicationListParams {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(5)
  @Max(30)
  pageSize?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  currentPage?: number;

  /** Part of the store name, owner's name or phone, or the number («A-1042» / «1042») */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsEnum(StoreApplicationStatus)
  status?: StoreApplicationStatus;
}

/**
 * POST /admin/store-applications/:id/approve — the «New store» form filled from the
 * application and completed by the admin. There is no owner here: the owner is the applicant
 * (name, phone and password come from the application); only the login may be changed.
 */
export class ApproveStoreApplicationDto extends NewStoreDetailsDto {
  /** Another login than the one in the application (it is taken, or the admin prefers another) */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Matches(LOGIN_PATTERN, {
    message: 'login may contain only latin letters, digits, dot and _',
  })
  login?: string;
}

/** Form fields the admin can ask the applicant to fix (shown as chips) */
export const REJECT_FIELDS = [
  'storeName',
  'businessKind',
  'city',
  'address',
  'inn',
  'ownerFullName',
  'ownerPhone',
  'login',
  'password',
  'comment',
] as const;

/** POST /admin/store-applications/:id/reject */
export class RejectStoreApplicationDto {
  /** Shown to the applicant (in the app and in Telegram) */
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(REJECT_FIELDS.length)
  @IsIn([...REJECT_FIELDS], { each: true })
  fields?: string[];
}
