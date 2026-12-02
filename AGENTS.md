# Billing Backend — NestJS API

> **Context**: Backend API for my-billing retail POS system

---

## Technology Stack

- **Framework**: NestJS 10+
- **ORM**: Prisma 6
- **Database**: PostgreSQL 17
- **Auth**: JWT (access + refresh tokens) via Passport; access token bound to its `RefreshSession` (`sid`)
- **Rate limiting**: `@nestjs/throttler` ^6.7.1 — auth routes, order assistant, the public Telegram shop routes and the public store application routes (`src/auth/auth-throttle.ts`)
- **File Storage**: Uztelecom Object Storage (S3-compatible, `@aws-sdk/client-s3` with `S3_ENDPOINT`); product photos only, presigned PUT — see `docs/security.md` → File Uploads and S3
- **Container**: Docker Compose for PostgreSQL

---

## Responsibility

This application is the **source of truth for business logic**.

**What backend does**:
- Enforce business rules (inventory, payments, debt)
- Authenticate and authorize users
- Validate all operations
- Maintain data integrity
- Provide REST API for clients (`billing_ui`, `billing_mobile`)

**What backend does NOT do**:
- UI/UX logic (that's for clients)
- Client-side validation (only server-side validation matters)
- Client state management

---

## Module Structure

```
src/
├── auth/              # JWT authentication (login, refresh, logout)
├── user/              # User management (CUSTOMER, STAFF)
├── admin/             # Admin operations (only ADMIN role); admin-stores.* — /admin/stores (store list/card, create with new owner, suspend/resume, connect/disconnect brands and attributes; `AdminStoresService.assertStoreInput(dto)` + `createStoreForOwner(tx, dto, ownerId, admin)` hold the shared store-creation logic, DTO split `NewStoreDetailsDto` ← `CreateAdminStoreDto` (+ `owner`)), admin-store-applications.* (+ `dto/admin-store-application.dto.ts`, 2026-12-02) — /admin/store-applications (list / counts / card, approve = one transaction: claim → account by phone → `createStoreForOwner`, reject; registered in `AdminModule` BEFORE `AdminController` so `admin/store-applications` is not caught by `admin/:id`; imports `StoreApplicationModule` for `PlatformBotService`), admin-catalog.* — /admin/catalog (brand/attribute dictionary search; `findOrCreateBrand` / `findAttributeByName` shared with store create)
├── store/             # Store management
├── warehouse/         # Warehouse management, inventory movements
├── product/           # Products and variants (SKU)
├── order/             # Order creation, payment, returns; `OrderModule` exports `OrderService` (used by `telegram/` to create orders from shop requests)
├── payment/           # Payment to DEBT orders
├── cashbox/           # Cashbox (cash register) operations
├── debt/              # Manual debt tracking (CustomerDebt)
├── category-attributes/ # Categories, brands, attributes, tags
├── order-assistant/   # Voice / text order assistant: audio → text (stt.client → local STT service), text → candidate variants, learned aliases, voice samples kept with store consent (voice-sample.service: private bucket, daily 12-month sweep) (docs/voice-order/); engine/ is pure TS
├── dashboard/         # Owner dashboard (GET /dashboard/summary · team · activity): store owner only, read-only live aggregation, event-dated (docs/dashboard/PLAN.md, ../docs/features/dashboard.md)
├── telegram/          # Telegram shop, stages 2–4: staff requests /online-orders (OWNER / MANAGER / SELLER, JWT; online-orders.controller + online-order.service: list, card with per-warehouse availability, confirm → normal HOLD sale order, channel ONLINE, via `OrderService` + `UserService.ensureStoreCustomer`, atomic NEW→CONFIRMED claim; reject; customer told through the shop's bot); /telegram-shop/bot (OWNER + ADMIN, JWT), the PUBLIC webhook /telegram-shop/webhook/:slug (secret header, not JWT) and the PUBLIC shop API /public/tg/:slug/* (catalog + create request; `Authorization: tma <initData>` verified by telegram-shop.guard with the shop's bot token, store from the slug only; public-shop.*, init-data.ts, uz-regions.ts; rental catalog `/public/tg/:slug/rental/*` — public-rental.service, rental-period.ts, uses `RentalAvailabilityService` from `RentalModule`); bot tokens encrypted AES-256-GCM (token-crypto.service), Bot API client (telegram-bot.client); `TelegramNotifyModule` (2026-12-01, leaf module: `TelegramConfig`, `TokenCryptoService`, `TelegramBotClient`, `OnlineOrderNotifier`; imported by `OrderModule` / `RentalModule` and re-exported by `TelegramModule` — avoids an Order/Rental ↔ Telegram cycle); `OnlineOrderNotifier.orderCancelled(orderId)` tells an ONLINE order's customer about a cancel (best effort, called by `OrderService.remove` and `RentalService.cancel`) (docs/telegram-shop/PLAN.md, ../docs/api-map.md → Telegram Shop Module)
├── store-application/ # Store self-registration applications, stages 1–3 (2026-12-01 / 2026-12-02; approval / rejection lives in `admin/`, stage 3 — `PlatformBotService.notifyApproved` / `notifyRejected` tell the applicant, ru/uz by `telegramLanguage`, return SENT / NO_CHAT / FAILED, never throw): PUBLIC `/public/store-applications` (POST create, GET status + PATCH fix-a-REJECTED, both with `X-Status-Token`; no JWT); writes only `StoreApplication`, never a User/Store/Staff — those appear only on admin approval (`admin/admin-store-applications.service.ts`). Platform bot `@sthm23_bot` (stage 2): platform-bot.config / .service / .controller / .texts — PUBLIC webhook `POST /api/telegram-platform/webhook` (secret header, not JWT; binds the chat by `/start <startCode>`, confirms the phone from the applicant's own contact, notifies the admin chat); imports `TelegramModule` for `TelegramBotClient` (docs/store-registration/PLAN.md, ../docs/api-map.md → Store Applications)
├── file/              # File upload (S3)
├── prisma/            # PrismaService, S3Service
└── shared/            # Guards, decorators, helpers
```

---

## Architecture Layers

### 1. Controller Layer

**Responsibility**:
- HTTP endpoints
- DTO validation via `class-validator`
- Apply guards (`AuthJWTGuard`, `RolesGuard`)
- Extract user context via `@User()` decorator
- Call service methods
- Return responses

**Example**:
```typescript
@Controller('order')
@UseGuards(AuthJWTGuard)
export class OrderController {
  @Post()
  async create(
    @Body() dto: CreateOrderDto,
    @User() user: CurrentUser
  ) {
    return this.orderService.create(dto, user);
  }
}
```

---

### 2. Service Layer

**Responsibility**:
- **Business logic** (calculations, validations, state transitions)
- Database operations via Prisma
- Transaction management (`prisma.$transaction`)
- Error handling (throw `BadRequestException`)

**Example**:
```typescript
@Injectable()
export class OrderService {
  async create(dto: CreateOrderDto, user: CurrentUser) {
    // Business validation
    if (user.staff.storeId !== dto.storeId) {
      throw new BadRequestException('Staff does not belong to store');
    }

    // Database operation
    return this.prisma.order.create({
      data: { ... }
    });
  }
}
```

---

### 3. Data Layer (Prisma)

**Location**: `prisma/schema.prisma`

**Generated client**: `generated/prisma/` (NOT `node_modules/.prisma`)

**Important**:
- Always run `npm run prisma:generate` after schema changes
- Use `@generated/enums` for enum imports (NOT `@prisma/client`)
- Use `Prisma.Decimal` for monetary values

---

## Path Aliases

Configure in `tsconfig.json`:

```typescript
@auth/*          → src/auth
@user/*          → src/user
@product/*       → src/product
@warehouse/*     → src/warehouse
@order/*         → src/order
@payment/*       → src/payment
@admin/*         → src/admin
@report/*        → src/report
@seller/*        → src/seller
@shared/*        → src/shared
@utils/*         → src/utils
@prisma/*        → src/prisma
@generated/*     → generated/prisma
```

There are **no** `@cashbox`, `@debt` or `@store` aliases — import those modules relatively.

**Always use path aliases** where they exist. A new alias must also be added to `moduleNameMapper` in the `jest` section of `package.json`, otherwise tests can't resolve it.

---

## Authentication & Authorization

### CurrentUser Type

Available in controllers via `@User()` decorator:

```typescript
type CurrentUser = User & {
  auth: AuthAccount;
  staff: Staff & {
    warehouse: { warehouseId: string }[];
    store: Pick<Store, 'name' | 'status' | 'suspendedAt' | 'suspendReason'>; // for SubscriptionGuard
  };
};
```

**Key Fields**:
- `user.id` — User ID
- `user.role` — ADMIN | OWNER | USER
- `user.type` — CUSTOMER | STAFF
- `user.staff.id` — Staff ID (use as `cashierId`, `createdBy`)
- `user.staff.storeId` — Staff's store
- `user.staff.role` — OWNER | MANAGER | SELLER | CASHIER | WAREHOUSE
- `user.staff.warehouse[]` — Assigned warehouses

---

### Guards

**AuthJWTGuard** — Validates JWT token
```typescript
@UseGuards(AuthJWTGuard)  // Per controller / route — NOT global
```

**SubscriptionGuard** (`src/shared/guards/subscription.guard.ts`) — runs **inside** `AuthJWTGuard` (no separate `@UseGuards` needed): a user of a store with `status = SUSPENDED` (owner included) gets 403 `{ code: 'STORE_SUSPENDED', ... }`; ADMIN always passes. Mark a route that must work for a suspended store with `@AllowSuspendedStore()` (`src/shared/decorators/allow-suspended-store.decorator.ts`) — currently only `GET /auth/me`. See `docs/features/authentication.md` → «Suspended Store».

**AdminGuard** (`src/shared/guards/admin.guard.ts`) — platform ADMIN only
```typescript
@UseGuards(AuthJWTGuard, AdminGuard)  // e.g. /admin/stores
```

**RolesGuard** — Checks staff role
```typescript
@Roles(StaffRole.OWNER, StaffRole.MANAGER)
@UseGuards(AuthJWTGuard, RolesGuard)
```

**JwtStrategy** (`src/auth/strategy/jwt-access.strategy.ts`) reloads the user on every request **and** requires the token's `sid` session to be active (not revoked, not expired); otherwise 401. Logout and refresh rotation therefore invalidate the old access token at once.

**ThrottlerGuard** (`@nestjs/throttler`, config `src/auth/auth-throttle.ts`, `ThrottlerModule.forRoot` in `AuthModule`) — **not global**, only on `POST /login` (`ip` 30/min + `login` 5/min per IP+login), `GET /refresh` (`@SkipThrottle({ login: true })`, `ip` only) and `/order-assistant/*` (`ip` overridden to 30/min per user id, 2026-11-23). 429 `Too many attempts, try again later`. In-memory counters (single PM2 instance); `main.ts` sets `trust proxy: 'loopback'` so `req.ip` is the client behind local nginx. Do not add it to other routes without a decision. **Approved exception (2026-11-27)**: the public shop routes `/public/tg/:slug/*` (`PublicShopController`) use it **per customer** — `TelegramShopGuard` runs first, then `ThrottlerGuard` with the `ip` throttler overridden by a tracker `slug:telegramUserId` (`src/telegram/public-shop.throttle.ts`; 120 / min reads, 10 / min `POST orders`; `login` skipped). **Approved exception (2026-12-01)**: the public store application routes `public/store-applications` (`StoreApplicationController`) use it **per IP** with the `ip` throttler overridden and `login` skipped: `POST` 5 / hour, `PATCH` 10 / hour, `GET` 60 / min.

**Public Routes**: a route without `@UseGuards(AuthJWTGuard)` is public (the guard is not global). `@Public()` is only a marker — no guard reads it. There is no `POST /signup` (removed 2026-11-13).

---

### Authorization Patterns

**In Controller** (declarative):
```typescript
@Roles(StaffRole.OWNER, StaffRole.MANAGER)
@UseGuards(AuthJWTGuard, RolesGuard)
async updatePrice(@Body() dto: UpdatePriceDto) { ... }
```

**In Service** (imperative):
```typescript
// Check store membership
if (user.staff.storeId !== order.storeId) {
  throw new BadRequestException('Staff does not belong to store');
}

// Check warehouse access
const hasAccess = user.staff.warehouse.some(w => w.warehouseId === dto.warehouseId);
if (!hasAccess) {
  throw new BadRequestException('Staff does not have access to warehouse');
}

// Check role
if (user.role !== UserRole.OWNER && user.staff.role !== StaffRole.MANAGER) {
  throw new ForbiddenException('Insufficient permissions');
}
```

---

## Transaction Safety

**CRITICAL**: Use Prisma transactions for multi-step operations.

### Order Payment Example

```typescript
await this.prisma.$transaction(async (tx) => {
  // 1. Create payments
  await tx.payment.createMany({ data: payments });

  // 2. Create cash transactions
  await tx.cashTransaction.createMany({ data: cashTransactions });

  // 3. Deduct inventory (atomic check)
  for (const [variantId, quantity] of qtyByVariant) {
    const updated = await tx.inventory.updateMany({
      where: {
        warehouseId: order.warehouseId,
        variantId: variantId,
        quantity: { gte: quantity }  // Prevents negative stock
      },
      data: {
        quantity: { decrement: quantity }
      }
    });

    if (updated.count !== 1) {
      throw new BadRequestException('Insufficient stock');
      // Transaction automatically rolls back
    }
  }

  // 4. Create stock movements
  await tx.stockMovement.createMany({ data: movements });

  // 5. Update order
  await tx.order.update({
    where: { id: orderId },
    data: { status: newStatus, paidAmount: totalPaid }
  });

  // 6. Update cashbox
  await tx.cashbox.update({
    where: { id: cashboxId },
    data: { balance: { increment: totalPaid } }
  });
});
```

**Rule**: If ANY step fails, ENTIRE transaction rolls back.

---

## Business Rules (Critical!)

### Inventory

1. ✅ **Inventory is deducted ONLY when payment is processed** (not when items added to order)
2. ✅ **Cannot sell more than available stock** (use `updateMany` with `quantity: { gte: needed }`)
3. ✅ **Every inventory change creates StockMovement** (audit trail)
4. ✅ **Returned items restore inventory** to original warehouse

### Payment

1. ✅ **Total payments cannot exceed order total**
2. ✅ **Order can have multiple payments** (split payment: 500 cash + 300 card)
3. ✅ **Every payment creates CashTransaction** and updates Cashbox
4. ✅ **Payment to CustomerDebt uses DEBT_PAYMENT category** (not SALE)
5. ✅ **Order debt due date** (`debtDueAt`) — optional, only at `POST /orders/payment/:id` when a debt remains, not in the past, never edited

### Returns (2026-11-15, `docs/order-return/PLAN.md`, rules `../docs/features/returns.md`)

1. ✅ **OWNER (any warehouse) or MANAGER (own warehouses) only** — `assertReturnAccess()` (`src/shared/helper/role.helper.ts`), also for `POST /payment/return/:id`
2. ✅ **One return per order**; goods always go back to the order's warehouse (no write-off); `reason` / `comment` are information only
3. ✅ **`payoutMethod`** → the backend computes the payout (full refund for COMPLETED, part above the debt for DEBT); not combined with `returnPayments` (400); nothing → CREDIT, paid later
4. ✅ **Cashbox only when money is paid out now** — `resolvePaymentCashbox()`; debt reduction / pay later needs none
5. ✅ **Defect compensation** = manual cashbox EXPENSE `DEFECT_COMPENSATION` linked by `orderId` (order of the cashbox's store), no StockMovement

### Reporting

There are **two** reporting rules. Do not mix them in one report.

1. ✅ **Sales are net of returns, in the sale period** (older rule): `SOLD_ORDER_FILTER` (`src/order/entities/sold-order.filter.ts`) includes REFUNDED, sums use `totalAmount − returnedAmount` (`GET /orders/summary`, staff card stats). A return reduces the period of the **sale**. Applies to `GET /orders/summary` and the staff stats, and to any new report that must match them (a «today's sales» figure beside an order list).
2. ✅ **Event-dated** (owner dashboard, 2026-11-24, `src/dashboard/`, `../docs/features/dashboard.md`): a sale counts on `soldAt`, a return on its own date (`ReturnedOrder.createdAt`) as a minus in the **return's** period, cash on its `CashTransaction` date — so a closed period never changes. Revenue = sales − returns of the period; debt orders are in sales; rental orders are never sales (own card); collateral is never income. Sold orders = the same statuses as `SOLD_ORDER_FILTER` minus rentals (raw SQL in `dashboard.service.ts`), **without** netting `returnedAmount`. Applies to `/dashboard/*` and to any new period report that must not change after the period closes.

Example: sale 10 Oct 1 000 000, return 5 Nov 300 000 → rule 1: October 700 000, November 0; rule 2: October 1 000 000, November −300 000. When unsure which one a new report needs, ask.

### CashBox

1. ✅ **Only OWNER, MANAGER, CASHIER have their own cashbox** (per warehouse + store; `canOpenCashbox` in `src/shared/helper/role.helper.ts`). A SELLER / WAREHOUSE cannot open one (`POST /cashbox` → 403) and gets none on `POST /orders` (2026-11-15)
2. ✅ **Multiple cashboxes can be open simultaneously** (different employees)
3. ✅ **Payment money → `resolvePaymentCashbox`** (`src/cashbox/payment-cashbox.ts`; sale payment, debt repayment, return payout, rental): chosen `cashboxId` = an OPEN cashbox on one of the employee's warehouses (owner: any), else own open cashbox; no money moved → no cashbox
4. ✅ **Visibility** (`cashboxScope`): owner — store; manager — their warehouses; others — own + OPEN cashboxes of their warehouses. `GET /cashbox/open`: owner — store, others — their warehouses
5. ✅ **Manual transaction**: any cashbox of the store on the employee's warehouses (owner: any); EXPENSE into someone else's cashbox — owner / MANAGER only (403). **Close**: own cashbox or the store owner
6. ✅ **Cannot add transactions to closed cashbox**
7. ✅ **Balance = INCOME - EXPENSE** (calculated automatically)

### SKU & Barcode

1. ✅ **SKU is unique per store** (`@@unique([storeId, sku])`)
2. ✅ **Barcode is unique per store** (`@@unique([storeId, barCode])`, 2026-11-14 — was global)
3. ✅ **Barcode is manual or auto-generated**: an optional own (factory) code in `POST /product/variants` (`variants[].barCode`, 8–14 digits, `BARCODE_PATTERN`; taken in the store → 409), otherwise `BarcodeService` (global `BarcodeSequence` counter + EAN-13 check digit), re-drawn while taken in the store (`ProductService.generateStoreBarcode`)

### Products (2026-11-14, `billing/docs/product-create/PLAN.md`)

1. ✅ **`POST /product` — store OWNER + ADMIN only**; MANAGER edits the card (`PATCH /product/:id`) and adds variants
2. ✅ **A product without variants is a draft** (`isDraft` in `GET /product`), hidden from non-managers and from «Мало»
3. ✅ **Variant `quantity = 0` → Inventory 0, no StockMovement**; `> 0` → StockMovement PURCHASE
4. ✅ **Attributes cannot change once the product has variants**; attribute values are find-or-create by store OWNER / ADMIN

### Multi-Tenancy

1. ✅ **Staff can only access their own store's data**
2. ✅ **Staff must have warehouse access** via `StaffOnWarehouse`
3. ✅ **Products belong to warehouse** → implicitly to store
4. ✅ **Orders are scoped to store + warehouse**

---

## Common Patterns

### Creating Records with Staff Context

```typescript
async create(dto: CreateDto, user: CurrentUser) {
  // Validate staff belongs to store
  if (user.staff.storeId !== dto.storeId) {
    throw new BadRequestException('Invalid store');
  }

  return this.prisma.entity.create({
    data: {
      ...dto,
      createdById: user.staff.id,  // Use staff.id, not user.id
    }
  });
}
```

---

### Inventory Deduction (Atomic)

```typescript
// Group by variantId
const qtyByVariant = new Map<string, number>();
for (const item of orderItems) {
  const current = qtyByVariant.get(item.variantId) || 0;
  qtyByVariant.set(item.variantId, current + item.quantity);
}

// Deduct atomically
for (const [variantId, quantity] of qtyByVariant) {
  const updated = await tx.inventory.updateMany({
    where: {
      warehouseId: order.warehouseId,
      variantId: variantId,
      quantity: { gte: quantity }  // Atomic check
    },
    data: {
      quantity: { decrement: quantity }
    }
  });

  if (updated.count !== 1) {
    throw new BadRequestException(`Insufficient stock for variant ${variantId}`);
  }
}
```

---

### Error Handling

**Always throw descriptive exceptions**:

```typescript
// ✅ Good
throw new BadRequestException('Insufficient stock for variant: nike-tshirt-m-red');

// ❌ Bad
throw new BadRequestException('Invalid input');
```

**Standard exceptions**:
- `BadRequestException` — Validation errors, business rule violations
- `NotFoundException` — Entity not found
- `ForbiddenException` — Insufficient permissions
- `UnauthorizedException` — Authentication failed

---

## Development Workflow

### 1. Database Schema Changes

```bash
# Edit prisma/schema.prisma
npm run prisma:generate           # Generate Prisma client
npm run prisma:migrate            # Create and run migration
```

---

### 2. Adding New Module

**Example**: Adding a "Reports" module

1. Create module directory:
   ```bash
   mkdir src/reports
   ```

2. Create files:
   ```
   src/reports/
   ├── reports.module.ts
   ├── reports.controller.ts
   ├── reports.service.ts
   └── dto/
       └── create-report.dto.ts
   ```

3. Register in `app.module.ts`:
   ```typescript
   @Module({
     imports: [
       // ...
       ReportsModule,
     ],
   })
   ```

4. Add path alias in `tsconfig.json`:
   ```json
   "@reports/*": ["src/reports/*"]
   ```

---

### 3. Before Creating New Functionality

**Always check existing implementation first**:

1. Search for similar endpoints:
   ```bash
   grep -r "POST /order" src/
   ```

2. Find existing service methods:
   ```bash
   grep -r "createPayment" src/
   ```

3. Check existing DTOs:
   ```bash
   ls src/order/dto/
   ```

4. **Follow existing patterns** — don't introduce new architectural patterns.

---

## API Documentation

All API endpoints are documented in: `../docs/api-map.md`

**When adding/changing endpoints**:
1. Implement in backend
2. Test with Postman/curl
3. Update `../docs/api-map.md`
4. Update clients (web, mobile) if needed

---

## Testing

### Unit Tests

```bash
npm test                          # Run all tests
npm run test:watch                # Watch mode
npm run test:cov                  # Coverage report
```

**Test Files**: `*.spec.ts` co-located with source

**Current state**: most specs are generated "should be defined" stubs that don't provide their dependencies and fail. Working examples with mocked `PrismaService` and Pino logger (`getLoggerToken`): `src/store/store.service.spec.ts`, `src/order/order.service.spec.ts` (`$transaction` mocked as `cb => cb(prisma)`; store-scope tests), `src/product/product.service.spec.ts` (store / warehouse access tests), `src/user/user.service.spec.ts`, `src/auth/auth.service.spec.ts` (logout), `src/auth/strategy/jwt-access.strategy.spec.ts` (session check).

**Error wrapping**: most services catch everything and rethrow `BadRequestException(error.response)`, which turns a 403 into a 400. Run access checks before the `try`, or rethrow `ForbiddenException` in the `catch` (see `OrderService.createOrderItems`, `ProductService.search`). Run a subset with `npx jest src/<module>`.

**ValidationPipe pitfall**: the global `new ValidationPipe()` in `main.ts` has **no `transform: true`**, so handlers receive the **raw** request body / query — `@Transform` and `@Type` only affect validation, not the value the handler gets. Normalize explicitly in the service: trim, lower-case, phone, string → number for query params (they arrive as strings). See `PublicShopService` and the bot connection in `src/telegram/`.

---

### E2E Tests

```bash
npm run test:e2e                  # End-to-end tests
```

**Test Files**: `test/*.e2e-spec.ts`

---

## Environment Variables

Required in `.env`:

```bash
DATABASE_URL=postgresql://user:password@localhost:5432/billing
JWT_ACCESS_SECRET=your-secret
JWT_ACCESS_EXPIRE=15m
JWT_REFRESH_SECRET=your-refresh-secret
JWT_REFRESH_EXPIRE=7d
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=<storage-access-key>
AWS_SECRET_ACCESS_KEY=<storage-secret-key>
AWS_S3_BUCKET_NAME=sthm-media-dev            # prod: sthm-media; created by hand, not on startup
AWS_S3_FORCE_PATH_STYLE=true
S3_ENDPOINT=https://s3.uztelecom.uz          # omit → AWS
S3_PUBLIC_URL=https://s3.uztelecom.uz/sthm-media-dev   # public base INCLUDING the bucket
PORT=4000
STT_URL=http://127.0.0.1:8090              # order assistant speech-to-text (billing/stt-service, docs/voice-order/STT_SERVICE.md); default if unset
VOICE_S3_BUCKET_NAME=sthm-voice             # PRIVATE bucket for voice samples (store consent); created by hand; unset → never kept
TELEGRAM_TOKEN_KEY=<64 hex chars or base64 of 32 bytes>   # AES-256 key for stores' bot tokens; generate once and keep (lost → owners re-paste tokens)
TELEGRAM_WEBHOOK_BASE_URL=https://sthm23.uz               # public HTTPS address of this API (Telegram calls <base>/api/telegram-shop/webhook/:slug)
TELEGRAM_MINIAPP_URL=https://shop.sthm23.uz               # shared Mini App; a shop is <url>/<slug>
TELEGRAM_API_URL=                                         # optional Bot API server; default https://api.telegram.org
```

Platform bot (store applications, stage 2; all optional for start-up — without token + secret the bot does not answer, applications are still accepted):

```bash
TELEGRAM_PLATFORM_BOT_TOKEN=<BotFather token of @sthm23_bot>
TELEGRAM_PLATFORM_WEBHOOK_SECRET=<A-Za-z0-9_-, 1–256>     # must match X-Telegram-Bot-Api-Secret-Token
PLATFORM_ADMIN_CHAT_ID=-100...                            # private admin group; the bot must be a member
TELEGRAM_PLATFORM_BOT_USERNAME=sthm23_bot                 # default; used in the application `botLink` (https://t.me/<username>?start=<startCode>)
```

`TELEGRAM_WEBHOOK_BASE_URL` is shared with the store bots. The platform webhook is **not** set at API start-up: `deploy.sh` runs `npm run platform-bot:webhook` after the health check of every deploy (skipped when the token / secret are missing in the server `.env`; never fails the deploy). Template of all variables: `.env.example`.

The three required `TELEGRAM_*` variables are optional for startup: when one is missing the API still starts and the Telegram shop answers 503 `TELEGRAM_NOT_CONFIGURED`.

---

## Important Notes

### Prisma Client

- **Location**: `generated/prisma/` (not `node_modules/.prisma`)
- **Import enums**: `import { OrderStatus } from '@generated/enums'`
- **Never import from**: `@prisma/client` for enums

### Decimal Type

```typescript
import { Prisma } from '@generated/client';

const price = new Prisma.Decimal('1234.56');
```

### Staff Authorization

Most operations validate:
1. Staff belongs to correct store
2. Staff has access to warehouse (if applicable)
3. AuthAccount is active

### Inventory Safety

```typescript
// ✅ Correct — atomic check
await prisma.inventory.updateMany({
  where: { variantId, quantity: { gte: needed } },
  data: { quantity: { decrement: needed } }
});

// ❌ Wrong — race condition
const current = await prisma.inventory.findFirst({ where: { variantId } });
if (current.quantity >= needed) {
  await prisma.inventory.update({ 
    data: { quantity: current.quantity - needed }
  });
}
```

---

## Related Documentation

- **Root entry point**: `../AGENTS.md`
- **Business concepts**: `../docs/business-domain.md`
- **API map**: `../docs/api-map.md`
- **Database schema**: `docs/DATABASE.md`
- **Workflows**: `../docs/workflows/`
- **Detailed backend docs**: `docs/` (legacy, for reference)

---

## Quick Commands

```bash
# Development
npm run start:dev                 # Hot reload

# Database
docker-compose up -d              # Start PostgreSQL
npm run prisma:generate           # Generate client
npm run prisma:migrate            # Run migrations
npm run prisma:seed               # Seed database
npm run prisma:studio             # Open Prisma Studio

# Deploy
npm run platform-bot:webhook      # Set the @sthm23_bot webhook (deploy.sh does it on every deploy; by hand only to debug)

# Code Quality
npm run lint                      # ESLint
npm run format                    # Prettier
npm test                          # Tests
```

---

**Remember**: This backend is the **single source of truth**. Clients should never implement business logic that belongs here.
