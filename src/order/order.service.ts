import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  Injectable,
} from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import {
  CreateOrderDto,
  CreateOrderItemDto,
  CreateOrderPaymentDto,
} from './dto/create-order.dto';
import { PrismaService } from '@prisma/prisma.service';
import { CurrentUser } from '@auth/models/auth.model';
import {
  CashStatus,
  CashTransactionCategory,
  CashTransactionType,
  OrderStatus,
  PaymentType,
  ReturnOrderStatus,
  ReturnReason,
  StaffRole,
  StockMovementReason,
  StockMovementType,
  UserRole,
  UserType,
} from '@generated/enums';
import { OrderItem, Prisma } from '@generated/client';
import { ATTRIBUTE_LABEL_SELECT } from '@shared/helper/attribute.helper';
import { CreateReturnOrderDto, ReturnItemDto } from './dto/create-return.dto';
import { OrderQueryParams, OrderSummaryParams } from './entities/order.entity';
import { DateRangeParams, resolveDateRange } from '@shared/dto/date-range.dto';
import {
  assertReturnAccess,
  canSeeCost,
  canOpenCashbox,
  isStoreOwner,
  staffWarehouseIds,
} from '@shared/helper/role.helper';
import { resolvePaymentCashbox } from '../cashbox/payment-cashbox';
import { OnlineOrderNotifier } from '../telegram/online-order-notifier.service';
import { SOLD_ORDER_FILTER } from './entities/sold-order.filter';
import { assertWarehouseAccess } from '@shared/helper/warehouse-access.helper';

@Injectable()
export class OrderService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectPinoLogger(OrderService.name) private readonly logger: PinoLogger,
    private readonly onlineNotifier: OnlineOrderNotifier,
  ) {}
  async create(createOrderDto: CreateOrderDto, user: CurrentUser) {
    this.logger.debug(
      {
        storeId: createOrderDto.storeId,
        warehouseId: createOrderDto.warehouseId,
        userId: user?.id,
      },
      'Creating order',
    );
    try {
      if (!user || !user.staff) {
        throw new BadRequestException('Staff not found');
      }

      const warehouseIds = user.staff.warehouse.map((w) => w.warehouseId);
      if (
        user.staff.storeId !== createOrderDto.storeId ||
        !warehouseIds.includes(createOrderDto.warehouseId)
      ) {
        throw new BadRequestException(
          'Staff does not belong to the store or warehouse',
        );
      }
      if (user.auth && !user.auth.isActive) {
        throw new BadRequestException('User is not active');
      }

      const cashBox = await this.prisma.cashbox.findFirst({
        where: {
          storeId: createOrderDto.storeId,
          warehouseId: createOrderDto.warehouseId,
          sellerId: user.staff.id,
          status: CashStatus.OPEN,
        },
      });
      const order = await this.prisma.$transaction(async (prisma) => {
        // Owner / manager / cashier get their cashbox opened on the first
        // order; a seller has none and pays into an open cashbox of the warehouse
        if (!cashBox && canOpenCashbox(user)) {
          await prisma.cashbox.create({
            data: {
              status: CashStatus.OPEN,
              storeId: createOrderDto.storeId,
              warehouseId: createOrderDto.warehouseId,
              sellerId: user.staff.id,
            },
          });
        }
        return await prisma.order.create({
          data: {
            storeId: createOrderDto.storeId,
            warehouseId: createOrderDto.warehouseId,
            cashierId: user.staff.id,
            customerId: createOrderDto?.customerId ?? null,
            channel: createOrderDto.channel,
            status: OrderStatus.CREATED,
            totalAmount: 0,
          },
        });
      });
      this.logger.info(
        { orderId: order.id, storeId: order.storeId, cashierId: user.staff.id },
        'Order created',
      );
      return order;
    } catch (error: any) {
      this.logger.error(
        {
          storeId: createOrderDto.storeId,
          userId: user?.id,
          err: error.message,
        },
        'Failed to create order',
      );
      throw new BadRequestException(error.response || error.message);
    }
  }

  private validateReturnItems(
    returnItems: ReturnItemDto[],
    orderItemsById: Map<string, OrderItem>,
  ) {
    const seen = new Set<string>();
    for (const returnItem of returnItems) {
      const orderItem = orderItemsById.get(returnItem.itemId);
      if (!orderItem) {
        throw new BadRequestException(
          `Order item not found: ${returnItem.itemId}`,
        );
      }
      if (seen.has(returnItem.itemId)) {
        throw new BadRequestException(
          `Duplicate return item: ${returnItem.itemId}`,
        );
      }
      seen.add(returnItem.itemId);
      if (returnItem.quantity > orderItem.quantity) {
        throw new BadRequestException(
          `Return quantity exceeds purchased quantity for item: ${returnItem.itemId}`,
        );
      }
    }
  }

  /**
   * Money given to the customer now. `payoutMethod` — the backend pays out
   * the whole amount owed by that method: the refund, or for a DEBT order the
   * part of the refund above the debt (nothing when the debt absorbs it).
   * Otherwise the client's `returnPayments` (web); empty = pay out later.
   */
  private resolveReturnPayments(
    dto: CreateReturnOrderDto,
    orderStatus: OrderStatus,
    refundAmount: number,
    debt: number,
  ): { type: PaymentType; amount: number }[] {
    if (!dto.payoutMethod) return dto.returnPayments;
    if (dto.returnPayments.length > 0) {
      throw new BadRequestException(
        'Send either payoutMethod or returnPayments, not both',
      );
    }
    const owed =
      orderStatus === OrderStatus.DEBT
        ? Math.max(0, refundAmount - Math.max(0, debt))
        : refundAmount;
    return owed > 0 ? [{ type: dto.payoutMethod, amount: owed }] : [];
  }

  private validateReturnPayments(
    orderStatus: OrderStatus,
    refundAmount: number, // полная сумма возврата
    cashierTotalPayment: number, // сумма возврата который внес кассир
    orderTotalAmount: number, //обшая сумма заказа
    customerTotalPaid: number, // общая оплата клиента,
    additionalServiceAmount: number, // общая сумма доп услуг,
  ): ReturnOrderStatus {
    if (refundAmount > orderTotalAmount) {
      throw new BadRequestException(
        `Total return amount cannot exceed original order total amount`,
      );
    }
    if (cashierTotalPayment > refundAmount) {
      throw new BadRequestException(
        `Total amount returned by cashier cannot be more than total return amount`,
      );
    }

    switch (orderStatus) {
      case OrderStatus.COMPLETED:
        if (refundAmount === orderTotalAmount - additionalServiceAmount) {
          if (cashierTotalPayment === refundAmount) {
            return ReturnOrderStatus.COMPLETED;
          } else if (cashierTotalPayment < refundAmount) {
            return ReturnOrderStatus.CREDIT;
          } else {
            throw new BadRequestException(
              `Total amount returned by cashier cannot be more than total return amount for COMPLETED orders`,
            );
          }
        } else if (refundAmount < orderTotalAmount - additionalServiceAmount) {
          if (refundAmount > cashierTotalPayment) {
            return ReturnOrderStatus.CREDIT;
          } else if (refundAmount === cashierTotalPayment) {
            return ReturnOrderStatus.COMPLETED;
          } else {
            throw new BadRequestException(
              `Total amount returned by cashier cannot be more than total return amount for COMPLETED orders`,
            );
          }
        } else {
          throw new BadRequestException(
            'Total amount returned by cashier cannot be more than total return amount for COMPLETED orders',
          );
        }
      case OrderStatus.DEBT:
        const debt = orderTotalAmount - customerTotalPaid;
        const newRefound = refundAmount - debt;

        if (newRefound === 0) {
          if (cashierTotalPayment > 0) {
            throw new BadRequestException(
              'Refund amount equal to debt for DEBT orders cannot have cashier payments',
            );
          } else {
            return ReturnOrderStatus.COMPLETED;
          }
        } else if (newRefound > 0) {
          // ReturnOrderStatus.CREDIT
          if (cashierTotalPayment - newRefound === 0) {
            return ReturnOrderStatus.COMPLETED;
          } else if (cashierTotalPayment - newRefound < 0) {
            return ReturnOrderStatus.CREDIT;
          } else if (cashierTotalPayment - newRefound > 0) {
            throw new BadRequestException(
              'Total amount returned by cashier cannot be more than total return amount for DEBT orders with refund amount more than debt',
            );
          } else {
            throw new BadRequestException(
              'Invalid return payments for DEBT orders',
            );
          }
        } else {
          // ReturnOrderStatus.DEBT
          if (cashierTotalPayment > 0) {
            throw new BadRequestException(
              'Refund amount less than or equal to debt for DEBT orders cannot have cashier payments',
            );
          } else {
            return ReturnOrderStatus.DEBT;
          }
        }
      default:
        throw new BadRequestException(
          'Only completed or debt orders can be returned',
        );
    }
  }

  private returnInitialStatus(
    orderStatus: OrderStatus,
    orderTotalAmount: number,
    refundAmount: number,
    customerTotalPaid: number,
  ): ReturnOrderStatus {
    switch (orderStatus) {
      case OrderStatus.COMPLETED:
        return ReturnOrderStatus.CREDIT;

      case OrderStatus.DEBT:
        const newTotalAmount = orderTotalAmount - refundAmount;
        const result = newTotalAmount - customerTotalPaid;
        if (result > 0) {
          return ReturnOrderStatus.DEBT;
        } else if (result === 0) {
          return ReturnOrderStatus.COMPLETED;
        } else {
          return ReturnOrderStatus.CREDIT;
        }
      default:
        throw new BadRequestException(
          'Only completed or debt orders can be returned',
        );
    }
  }

  /**
   * A rental order (booking) is handled only by the rental module: the sale
   * flow would deduct stock and treat it as a sale.
   */
  private assertNotRental(order: { rental: { id: string } | null }) {
    if (order.rental) {
      throw new BadRequestException(
        'This is a rental order; manage it via the /rental endpoints',
      );
    }
  }

  /** New sales: the store must sell, and every variant must be sellable. */
  private assertCanSell(
    store: { salesEnabled: boolean },
    variants: { id: string; canSell: boolean }[],
  ) {
    if (!store.salesEnabled) {
      throw new BadRequestException('Sales are disabled for this store');
    }
    const notForSale = variants.find((v) => !v.canSell);
    if (notForSale) {
      throw new BadRequestException(
        `Product variant is not for sale: ${notForSale.id}`,
      );
    }
  }

  async createReturn(createOrderDto: CreateReturnOrderDto, user: CurrentUser) {
    this.logger.debug(
      {
        orderId: createOrderDto.orderId,
        itemCount: createOrderDto.items.length,
      },
      'Processing order return',
    );
    const order = await this.prisma.order.findUnique({
      where: { id: createOrderDto.orderId },
      include: {
        items: true,
        payments: true,
        services: true,
        rental: { select: { id: true } },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }
    if (!user.staff || order.storeId !== user.staff.storeId) {
      throw new ForbiddenException('No access to this order');
    }
    // Store owner, or a manager of the order's warehouse
    assertReturnAccess(user, order.warehouseId);
    this.assertNotRental(order);

    if (order.isReturned) {
      throw new BadRequestException('Order is already returned');
    }

    if (
      order.status !== OrderStatus.COMPLETED &&
      order.status !== OrderStatus.DEBT
    ) {
      throw new BadRequestException(
        'Only completed or debt orders can be returned',
      );
    }
    const customerPayments = order.payments.reduce(
      (sum, p) => sum + +p.amount,
      0,
    );
    const orderItemsById = new Map(order.items.map((item) => [item.id, item]));
    this.validateReturnItems(createOrderDto.items, orderItemsById);

    // Prices come from the order lines, never from the request
    const refundAmount = createOrderDto.items.reduce((sum, item) => {
      const orderItem = orderItemsById.get(item.itemId)!;
      return sum + (+orderItem.retailPrice - +orderItem.sale) * item.quantity;
    }, 0);
    const returnPayments = this.resolveReturnPayments(
      createOrderDto,
      order.status,
      refundAmount,
      +order.totalAmount - customerPayments,
    );
    const cashierPayments = returnPayments.reduce(
      (sum, p) => sum + +p.amount,
      0,
    );
    const servicesAmount = order.services.reduce(
      (sum, s) => sum + +s.price - +s.sale,
      0,
    );

    const initialReturnStatus = this.returnInitialStatus(
      order.status,
      +order.totalAmount,
      refundAmount,
      customerPayments,
    );

    // A cashbox only when money is paid out now: reducing a debt or paying out
    // later (CREDIT) moves no money. Same rule as a debt repayment.
    const cashBox =
      cashierPayments > 0
        ? await resolvePaymentCashbox(this.prisma, user, {
            cashboxId: createOrderDto.cashboxId,
            warehouseId: order.warehouseId,
          })
        : null;
    try {
      return await this.prisma.$transaction(async (prisma) => {
        const returnOrder = await prisma.returnedOrder.create({
          data: {
            orderId: createOrderDto.orderId,
            createdBy: user.staff.id,
            status: initialReturnStatus,
            totalAmount: refundAmount,
            reason: createOrderDto.reason ?? ReturnReason.OTHER,
            comment: createOrderDto.comment ?? null,
          },
        });

        const returnItemsData = createOrderDto.items.map((item) => {
          return {
            returnId: returnOrder.id,
            itemId: item.itemId,
            quantity: item.quantity,
          };
        });

        await prisma.returnItem.createMany({
          data: returnItemsData,
        });

        const stockMovementsData = createOrderDto.items.map((returnedItem) => {
          const orderItem = orderItemsById.get(returnedItem.itemId)!;
          return {
            type: StockMovementType.IN,
            reason: StockMovementReason.RETURN,
            quantity: returnedItem.quantity,
            unitCost: orderItem.costAtSale,
            variantId: orderItem.variantId,
            warehouseId: order.warehouseId,
            createdById: user.staff.id,
          };
        });
        await prisma.stockMovement.createMany({
          data: stockMovementsData,
        });

        // Returned goods go back to the order's warehouse
        const qtyByVariantId = new Map<string, number>();
        for (const movement of stockMovementsData) {
          qtyByVariantId.set(
            movement.variantId,
            (qtyByVariantId.get(movement.variantId) ?? 0) + movement.quantity,
          );
        }
        for (const [variantId, quantity] of qtyByVariantId.entries()) {
          await prisma.inventory.upsert({
            where: {
              warehouseId_variantId: {
                warehouseId: order.warehouseId,
                variantId,
              },
            },
            update: { quantity: { increment: quantity } },
            create: { warehouseId: order.warehouseId, variantId, quantity },
          });
        }

        const createdPayments = returnPayments.map((payment) => {
          return {
            returnOrderId: returnOrder.id,
            type: payment.type,
            amount: payment.amount,
            createdBy: user.staff.id,
          };
        });
        if (cashBox) {
          await prisma.cashTransaction.createMany({
            data: createdPayments.map((p) => ({
              cashboxId: cashBox.id,
              amount: p.amount,
              type: CashTransactionType.EXPENSE,
              createdById: user.staff.id,
              orderId: order.id,
              category: CashTransactionCategory.RETURN,
              paymentType: p.type as PaymentType,
            })),
          });
        }

        const returnStatus = this.validateReturnPayments(
          order.status, // статус заказа
          refundAmount, // полная сумма возврата, которая считается на основе возвращаемых товаров
          cashierPayments, // сумма возврата который внес кассир
          +order.totalAmount, //обшая сумма заказа
          customerPayments, // общая оплата клиента
          servicesAmount, // общая сумма доп услуг
        );

        await prisma.returnPayment.createMany({
          data: createdPayments,
        });

        await prisma.order.update({
          where: { id: order.id },
          data: {
            status:
              returnStatus === ReturnOrderStatus.DEBT
                ? OrderStatus.DEBT
                : OrderStatus.REFUNDED,
            returnedAmount: refundAmount,
            returnedAt: new Date().toISOString(),
            isReturned: true,
          },
        });

        await prisma.returnedOrder.update({
          where: { id: returnOrder.id },
          data: {
            status: returnStatus,
          },
        });

        if (cashBox) {
          await prisma.cashbox.update({
            where: { id: cashBox.id },
            data: {
              balance: { increment: new Prisma.Decimal(-cashierPayments) },
            },
          });
        }

        this.logger.info(
          {
            orderId: createOrderDto.orderId,
            returnOrderId: returnOrder.id,
            refundAmount,
            returnStatus,
          },
          'Order return completed',
        );
        return {
          message: 'Order returned successfully',
          returnId: returnOrder.id,
          status: returnStatus,
          totalAmount: refundAmount,
          paidOut: cashierPayments,
          cashboxId: cashBox?.id ?? null,
        };
      });
    } catch (error: any) {
      this.logger.error(
        { orderId: createOrderDto.orderId, err: error.message },
        'Failed to process order return',
      );
      throw new BadRequestException(error.response || error.message);
    }
  }

  /** Owner/manager (or admin) may lower prices and work with any order of their store. */
  private canManageStore(user: CurrentUser) {
    return (
      user.role === UserRole.ADMIN ||
      user.role === UserRole.OWNER ||
      user.staff?.role === StaffRole.OWNER ||
      user.staff?.role === StaffRole.MANAGER
    );
  }

  /** Write access (items, customer): own store; owner/manager any order, others only orders they created. Viewing (findOne) is wider. */
  private async assertOrderAccess(orderId: string, user: CurrentUser) {
    if (user.role === UserRole.ADMIN) return;
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { storeId: true, cashierId: true },
    });
    if (!order) throw new BadRequestException('Order not found');
    if (!user.staff || order.storeId !== user.staff.storeId) {
      throw new ForbiddenException('No access to this order');
    }
    if (!this.canManageStore(user) && order.cashierId !== user.staff.id) {
      throw new ForbiddenException('No access to this order');
    }
  }

  async createOrderItems(dto: CreateOrderItemDto, user: CurrentUser) {
    this.logger.debug(
      { orderId: dto.orderId, itemCount: dto.items.length },
      'Updating order items',
    );
    await this.assertOrderAccess(dto.orderId, user);
    const canLowerPrice = this.canManageStore(user);
    try {
      await this.prisma.$transaction(async (prisma) => {
        const order = await prisma.order.findUnique({
          where: { id: dto.orderId },
          include: {
            items: true,
            services: true,
            rental: { select: { id: true } },
            store: { select: { salesEnabled: true } },
          },
        });

        if (!order) throw new BadRequestException('Order not found');
        this.assertNotRental(order);
        if (
          order.status !== OrderStatus.CREATED &&
          order.status !== OrderStatus.HOLD
        ) {
          throw new BadRequestException(
            'Cannot add items to an order that is not in CREATED or HOLD status',
          );
        }

        // 1) Суммируем входящие количества по variantId
        const incomingQuantityByVariant = new Map<string, number>();
        const variantIds: string[] = [];

        for (const item of dto.items) {
          if (item.quantity >= 1) {
            const stock = incomingQuantityByVariant.get(item.variantId) ?? 0;
            incomingQuantityByVariant.set(
              item.variantId,
              stock + item.quantity,
            );
            variantIds.push(item.variantId);
          }
        }

        // 2) Проверяем, что варианты существуют и принадлежат магазину заказа
        const variants = await prisma.productVariant.findMany({
          where: {
            id: {
              in: Array.from(
                new Set([...variantIds, ...dto.items.map((i) => i.variantId)]),
              ),
            },
          },
          select: {
            id: true,
            storeId: true,
            price: true,
            canSell: true,
            product: { select: { isArchived: true } },
          },
        });
        this.assertCanSell(order.store, variants);

        const variantById = new Map(variants.map((v) => [v.id, v]));
        for (const variantId of incomingQuantityByVariant.keys()) {
          const variant = variantById.get(variantId);
          if (!variant)
            throw new BadRequestException(
              `Product variant not found: ${variantId}`,
            );
          if (variant.storeId !== order.storeId) {
            throw new BadRequestException(
              `Variant ${variantId} does not belong to this store`,
            );
          }
          // An archived product cannot be added; lines already in the order stay.
          if (
            variant.product.isArchived &&
            !order.items.some((i) => i.variantId === variantId)
          ) {
            throw new BadRequestException(
              `Product of variant ${variantId} is archived`,
            );
          }
        }

        // 2.1) Цена: скидка не больше цены; ниже цены варианта может ставить только владелец/менеджер.
        // Уже сохранённую позицию с той же ценой пропускаем (её мог снизить менеджер).
        for (const item of dto.items) {
          if (+item.sale > +item.retailPrice) {
            throw new BadRequestException(
              'Discount cannot exceed the item price',
            );
          }
          if (canLowerPrice) continue;
          const variant = variantById.get(item.variantId);
          if (!variant || +item.retailPrice - +item.sale >= +variant.price) {
            continue;
          }
          const saved = item.itemId
            ? order.items.find((i) => i.id === item.itemId)
            : undefined;
          const unchanged =
            !!saved &&
            saved.variantId === item.variantId &&
            +saved.retailPrice === +item.retailPrice &&
            +saved.sale === +item.sale;
          if (!unchanged) {
            throw new ForbiddenException(
              'Only an owner or a manager can lower the price',
            );
          }
        }

        // 3) Берем остатки ТОЛЬКО по складу заказа
        const inventories = await prisma.inventory.findMany({
          where: {
            warehouseId: order.warehouseId,
            variantId: { in: Array.from(incomingQuantityByVariant.keys()) },
          },
          select: { variantId: true, quantity: true },
        });

        const invQtyByVariant = new Map(
          inventories.map((i) => [i.variantId, i.quantity]),
        );

        // 4) Валидация: после добавления позиций в заказ, не превышаем остаток на складе
        for (const [
          variantId,
          incomingQty,
        ] of incomingQuantityByVariant.entries()) {
          const invQty = invQtyByVariant.get(variantId);
          if (invQty === undefined) {
            throw new BadRequestException(
              `Inventory row not found for variant: ${variantId}`,
            );
          }

          if (invQty < incomingQty) {
            this.logger.warn(
              { variantId, available: invQty, requested: incomingQty },
              'Insufficient stock for order item',
            );
            throw new BadRequestException(
              `Insufficient stock for variant: ${variantId} (available: ${invQty}, requested total in order: ${incomingQty})`,
            );
          }
        }

        // 4.1) Себестоимость — последний приход варианта (любой склад), не из запроса
        const latestReceipts = await prisma.stockMovement.findMany({
          where: {
            variantId: { in: Array.from(variantById.keys()) },
            type: StockMovementType.IN,
            unitCost: { not: null },
          },
          orderBy: { createdAt: 'desc' },
          distinct: ['variantId'],
          select: { variantId: true, unitCost: true },
        });
        const costByVariant = new Map(
          latestReceipts.map((m) => [m.variantId, m.unitCost!]),
        );

        // 5) Создаем позиции и пересчитываем сумму добавления
        let totalAmountToAdd = 0;

        for (const item of dto.items) {
          const retailPrice = +item.retailPrice;
          const sale = +item.sale;
          const priceAtSale = sale > 0 ? retailPrice - sale : retailPrice;

          totalAmountToAdd += priceAtSale * item.quantity;

          // только позиции этого заказа
          const existingItem = item.itemId
            ? order.items.find((i) => i.id === item.itemId)
            : undefined;
          // A saved line keeps its cost unless the variant changed
          const costAtSale =
            existingItem && existingItem.variantId === item.variantId
              ? existingItem.costAtSale
              : (costByVariant.get(item.variantId) ?? 0);

          if (existingItem) {
            await prisma.orderItem.update({
              where: { id: existingItem.id },
              data: {
                variantId: item.variantId,
                quantity: item.quantity,
                retailPrice: item.retailPrice,
                sale: item.sale,
                costAtSale,
              },
            });
          } else {
            await prisma.orderItem.create({
              data: {
                orderId: dto.orderId,
                variantId: item.variantId,
                quantity: item.quantity,
                retailPrice: item.retailPrice,
                sale: item.sale,
                costAtSale,
              },
            });
          }
        }

        let additionalServicesAmount = 0;

        for (const service of dto.additionalServices) {
          if (+(service.sale ?? 0) > +service.price) {
            throw new BadRequestException(
              'Discount cannot exceed the service price',
            );
          }
        }

        if (dto.additionalServices.length > 0) {
          const removedIds = order.services
            .filter((s) => !dto.additionalServices.some((as) => as.id === s.id))
            .map((s) => s.id);
          if (removedIds.length > 0) {
            await prisma.additionalService.deleteMany({
              where: { id: { in: removedIds } },
            });
          }
          for (const service of dto.additionalServices) {
            additionalServicesAmount += +service.price - +(service.sale ?? 0);
            if (service.id) {
              const existing = order.services.find((s) => s.id === service.id);
              if (existing) {
                await prisma.additionalService.update({
                  where: { id: service.id },
                  data: {
                    name: service.name,
                    price: +service.price,
                    sale: +(service.sale ?? 0),
                    description: service.description ?? null,
                  },
                });
              }
            } else {
              await prisma.additionalService.create({
                data: {
                  orderId: dto.orderId,
                  name: service.name,
                  price: +service.price,
                  sale: +(service.sale ?? 0),
                  description: service.description ?? null,
                },
              });
            }
          }
        }

        const existingItemIds = dto.items
          .filter((i) => i.itemId)
          .map((i) => i.itemId) as string[];
        const removedItemIds = order.items
          .filter((existingItem) => !existingItemIds.includes(existingItem.id))
          .map((i) => i.id);
        if (removedItemIds.length > 0) {
          await prisma.orderItem.deleteMany({
            where: { id: { in: removedItemIds } },
          });
        }

        await prisma.order.update({
          where: { id: dto.orderId },
          data: {
            totalAmount: totalAmountToAdd + additionalServicesAmount,
            // undefined — оставить клиента; null — убрать
            customerId:
              dto.customerId !== undefined ? dto.customerId : order.customerId,
            status: OrderStatus.HOLD,
          },
        });
      });

      this.logger.info({ orderId: dto.orderId }, 'Order items updated');
      return Promise.resolve({ message: 'Order items created successfully' });
    } catch (error: any) {
      this.logger.error(
        { orderId: dto.orderId, err: error.message },
        'Failed to update order items',
      );
      if (error instanceof ForbiddenException) throw error;
      throw new BadRequestException(error.response || error.message);
    }
  }

  async createPayment(
    orderId: string,
    dto: CreateOrderPaymentDto,
    user: CurrentUser,
  ) {
    this.logger.debug(
      { orderId, paymentCount: dto.payments.length },
      'Processing order payment',
    );
    try {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: {
          payments: true,
          items: { include: { variant: { select: { canSell: true } } } },
          rental: { select: { id: true } },
          store: { select: { salesEnabled: true } },
        },
      });
      if (!order) {
        throw new BadRequestException('Order not found');
      }
      if (!user.staff || order.storeId !== user.staff.storeId) {
        throw new ForbiddenException('No access to this order');
      }
      // Any employee may take the payment of a colleague's order — of their
      // own warehouses (the owner: any)
      const payWarehouses = staffWarehouseIds(user);
      if (payWarehouses && !payWarehouses.includes(order.warehouseId)) {
        throw new ForbiddenException('No access to this warehouse');
      }
      // Paying a rental order here would deduct its items from stock
      this.assertNotRental(order);
      this.assertCanSell(
        order.store,
        order.items.map((i) => ({
          id: i.variantId,
          canSell: i.variant.canSell,
        })),
      );
      // Only the sale itself: it deducts stock. A DEBT order is repaid via
      // POST /payment, otherwise the stock would be deducted a second time.
      if (order.status !== OrderStatus.HOLD) {
        throw new BadRequestException(
          'Cannot pay an order that is not in HOLD status; repay a debt via POST /payment',
        );
      }

      const totalPaidBefore = order.payments.reduce(
        (sum, payment) => sum + +payment.amount,
        0,
      );
      const newPaid = dto.payments.reduce(
        (sum, payment) => sum + +payment.amount,
        0,
      );
      const totalPaid = totalPaidBefore + newPaid;

      if (totalPaid > +order.totalAmount) {
        throw new BadRequestException('Payment amount exceeds order total');
      }
      // Клиент из запроса, иначе уже привязанный к заказу; без клиента долг не создаём
      const customerId = dto.customerId ?? order.customerId ?? null;
      if (totalPaid < +order.totalAmount && !customerId) {
        throw new BadRequestException(
          'A customer is required to leave part of the order as debt',
        );
      }
      const leavesDebt = totalPaid < +order.totalAmount;
      const debtDueAt =
        leavesDebt && dto.debtDueAt ? new Date(dto.debtDueAt) : null;
      if (debtDueAt && debtDueAt.getTime() < Date.now()) {
        throw new BadRequestException('Debt due date cannot be in the past');
      }
      // Own open cashbox (preferably on the order's warehouse) or the chosen
      // open cashbox of the employee's warehouse — a seller has no own one.
      // A sale fully on debt moves no money and needs no cashbox.
      const cashBox =
        newPaid > 0
          ? await resolvePaymentCashbox(this.prisma, user, {
              cashboxId: dto.cashboxId,
              warehouseId: order.warehouseId,
            })
          : null;
      await this.prisma.$transaction(async (prisma) => {
        // A zero amount (sale fully on debt) leaves no payment or cash record
        const paymentsData = dto.payments
          .filter((payment) => +payment.amount > 0)
          .map((payment) => ({
            orderId: orderId,
            amount: payment.amount,
            type: payment.type,
            createdBy: user.staff.id,
          }));

        await prisma.payment.createMany({
          data: paymentsData,
        });

        await prisma.cashTransaction.createMany({
          data: paymentsData.map((p) => ({
            cashboxId: cashBox!.id,
            amount: p.amount,
            type: CashTransactionType.INCOME,
            createdById: user.staff.id,
            orderId: orderId,
            category: CashTransactionCategory.SALE,
            paymentType: p.type as PaymentType,
          })),
        });

        // Суммируем количество по variantId, чтобы списывать один раз на вариант
        const qtyByVariantId = new Map<string, number>();
        for (const item of order.items) {
          qtyByVariantId.set(
            item.variantId,
            (qtyByVariantId.get(item.variantId) ?? 0) + item.quantity,
          );
        }

        const stockMovementsData = order.items.map((item) => ({
          variantId: item.variantId,
          quantity: item.quantity,
          reason: StockMovementReason.SALE,
          type: StockMovementType.OUT,
          createdById: user.staff.id,
          warehouseId: order.warehouseId,
          unitCost: item.costAtSale,
        }));
        await prisma.stockMovement.createMany({
          data: stockMovementsData,
        });

        // А списание делаем атомарно и с валидацией "не уйти в минус"
        for (const [variantId, needQty] of qtyByVariantId.entries()) {
          const updated = await prisma.inventory.updateMany({
            where: {
              warehouseId: order.warehouseId,
              variantId,
              quantity: { gte: needQty },
            },
            data: {
              quantity: { decrement: needQty },
            },
          });

          if (updated.count !== 1) {
            this.logger.warn(
              { variantId, warehouseId: order.warehouseId },
              'Insufficient stock during payment — inventory update failed',
            );
            throw new BadRequestException(
              `Insufficient stock for variant: ${variantId}`,
            );
          }
        }

        const status =
          totalPaid >= +order.totalAmount
            ? OrderStatus.COMPLETED
            : OrderStatus.DEBT;
        const customer = customerId
          ? await prisma.customer.findUnique({ where: { id: customerId } })
          : null;
        if (customerId && !customer) {
          throw new BadRequestException('Customer not found');
        }
        await prisma.order.update({
          where: { id: orderId },
          data: {
            status,
            customerId: customer?.id ?? null,
            paidAmount:
              status === OrderStatus.COMPLETED ? +order.totalAmount : totalPaid,
            debtDueAt,
            // The sale moment; a later debt payment keeps it
            ...(order.soldAt ? {} : { soldAt: new Date() }),
          },
        });

        if (cashBox) {
          await prisma.cashbox.update({
            where: { id: cashBox.id },
            data: {
              balance: { increment: new Prisma.Decimal(newPaid) },
            },
          });
        }
      });

      this.logger.info(
        { orderId, newPaid, cashboxId: cashBox?.id ?? null },
        'Order payment processed',
      );
      return Promise.resolve({ message: 'Payment created successfully' });
    } catch (error: any) {
      this.logger.error(
        { orderId, err: error.message },
        'Failed to process order payment',
      );
      if (error instanceof ForbiddenException) throw error;
      throw new BadRequestException(error.response || error.message);
    }
  }

  async findAll(
    {
      pageSize = 10,
      currentPage = 1,
      status,
      fromDate,
      toDate,
      warehouseId,
      dateBy,
      customerId,
      owedToCustomer,
    }: OrderQueryParams,
    user: CurrentUser,
  ) {
    const skip = (currentPage - 1) * pageSize;
    const storeId = this.storeScope(user);
    if (warehouseId) {
      await assertWarehouseAccess(this.prisma, user, warehouseId);
    }
    try {
      const params = {};

      if (storeId) {
        params['storeId'] = storeId;
      }
      if (warehouseId) {
        params['warehouseId'] = warehouseId;
      }

      if (status) {
        params['status'] = {
          in: status.split(',') as OrderStatus[],
        };
      }

      if (fromDate || toDate) {
        // Sold orders by the sale date (as «Продажи сегодня»), others by creation
        const dateField = dateBy === 'sold' ? 'soldAt' : 'createdAt';
        params[dateField] = {};
        if (fromDate) {
          params[dateField]['gte'] = new Date(fromDate);
        }
        if (toDate) {
          params[dateField]['lte'] = new Date(toDate);
        }
      }
      // Combined with the store scope: another store's customer finds nothing
      if (customerId) {
        params['customerId'] = customerId;
      }
      if (owedToCustomer) {
        params['returns'] = { is: { status: ReturnOrderStatus.CREDIT } };
      }

      const orders = await this.prisma.order.findMany({
        where: {
          ...params,
        },
        include: {
          cashier: {
            include: {
              user: true,
            },
          },
          customer: {
            include: {
              user: true,
            },
          },
          store: true,
          warehouse: true,
          // Clients open a rental order in the rental screens, not in the cart
          rental: { select: { id: true, status: true } },
          // «Должны клиенту» badge: a return whose refund is not paid out yet
          returns: { select: { status: true } },
        },
        skip: skip,
        take: +pageSize,
        orderBy: { createdAt: 'desc' },
      });
      const totalOrders = await this.prisma.order.count({
        where: params,
        orderBy: { createdAt: 'desc' },
      });
      return {
        currentPage,
        pageSize,
        total: totalOrders,
        data: orders.map((order) => ({
          id: order.id,
          store: order.store,
          warehouse: order.warehouse,
          cashier: order.cashier,
          customer: order.customer,
          channel: order.channel,
          status: order.status,
          totalAmount: order.totalAmount,
          paidAmount: order.paidAmount,
          createdAt: order.createdAt,
          rental: order.rental,
          isReturned: order.isReturned,
          returnedAmount: order.returnedAmount,
          returnStatus: order.returns?.status ?? null,
        })),
      };
    } catch (error: any) {
      throw new BadRequestException(error.response || error.message);
    }
  }

  /**
   * Orders sold in `[from, to)`: COMPLETED, DEBT or REFUNDED with `soldAt` in
   * the period; `total` is net of returns, `debt` what DEBT orders still owe.
   * A rental counts from its issue (`soldAt`) even while the order is still HOLD.
   * Owner/admin — the whole store; manager — their warehouses; seller/cashier — own sales.
   */
  /**
   * Store filter for order lists: the caller's store; `undefined` only for
   * ADMIN (all stores). A user without staff (not ADMIN) gets 403.
   * Call it before a `try` that wraps errors into 400.
   */
  private storeScope(user: CurrentUser): string | undefined {
    if (user.role === UserRole.ADMIN) return undefined;
    if (!user.staff) throw new ForbiddenException('Staff only');
    return user.staff.storeId;
  }

  async getSummary(range: OrderSummaryParams, user: CurrentUser) {
    if (range.warehouseId) {
      await assertWarehouseAccess(this.prisma, user, range.warehouseId);
    }
    const { from, to } = resolveDateRange(range);
    const where: Prisma.OrderWhereInput = {
      soldAt: { gte: from, lt: to },
      ...SOLD_ORDER_FILTER,
    };
    if (user.role !== UserRole.ADMIN) {
      if (!user.staff) throw new ForbiddenException('Staff only');
      where.storeId = user.staff.storeId;
      if (user.role !== UserRole.OWNER && user.staff.role !== StaffRole.OWNER) {
        if (user.staff.role === StaffRole.MANAGER) {
          where.warehouseId = {
            in: user.staff.warehouse.map((w) => w.warehouseId),
          };
        } else {
          where.cashierId = user.staff.id;
        }
      }
    }
    // Narrows the role scope to one warehouse (access checked above)
    if (range.warehouseId) where.warehouseId = range.warehouseId;
    try {
      const [result, debtOrders] = await Promise.all([
        this.prisma.order.aggregate({
          where,
          _count: { _all: true },
          _sum: { totalAmount: true, returnedAmount: true },
        }),
        // Still owed on the period's sales (after their returns): DEBT orders
        // and active rentals (HOLD) not fully paid yet
        this.prisma.order.aggregate({
          where: {
            AND: [
              where,
              {
                OR: [
                  { status: OrderStatus.DEBT },
                  { status: OrderStatus.HOLD, rental: { isNot: null } },
                ],
              },
            ],
          },
          _sum: { totalAmount: true, returnedAmount: true, paidAmount: true },
        }),
      ]);
      // Net sales: returned goods are not sold
      const total =
        Number(result._sum.totalAmount ?? 0) -
        Number(result._sum.returnedAmount ?? 0);
      const debt = Math.max(
        0,
        Number(debtOrders._sum.totalAmount ?? 0) -
          Number(debtOrders._sum.returnedAmount ?? 0) -
          Number(debtOrders._sum.paidAmount ?? 0),
      );
      return {
        from,
        to,
        count: result._count._all,
        total,
        paid: total - debt,
        debt,
      };
    } catch (error: any) {
      throw new BadRequestException(error.response || error.message);
    }
  }

  async searchOrders(search: string, user: CurrentUser, warehouseId?: string) {
    const storeId = this.storeScope(user);
    if (warehouseId) {
      await assertWarehouseAccess(this.prisma, user, warehouseId);
    }
    try {
      const params = {};
      if (storeId) {
        params['storeId'] = storeId;
      }
      if (warehouseId) {
        params['warehouseId'] = warehouseId;
      }
      if (search) {
        params['customer'] = {
          OR: [
            {
              user: {
                OR: [
                  {
                    fullName: { contains: search, mode: 'insensitive' },
                  },
                  {
                    phone: { contains: search, mode: 'insensitive' },
                  },
                ],
              },
            },
          ],
        };
      }

      return this.prisma.order.findMany({
        where: params,
        include: {
          customer: {
            include: {
              user: true,
            },
          },
          rental: { select: { id: true, status: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
    } catch (error: any) {
      throw new BadRequestException(error.response || error.message);
    }
  }

  async findOne(id: string, user: CurrentUser) {
    try {
      // Seller / cashier / warehouse staff see (read-only) every order of their
      // warehouses; editing someone else's order stays with assertOrderAccess
      const restrictToWarehouses =
        user.type === UserType.STAFF &&
        user.staff.role !== StaffRole.OWNER &&
        user.staff.role !== StaffRole.MANAGER;
      const params = {
        id,
        storeId: user.role !== UserRole.ADMIN ? user.staff.storeId : undefined,
        ...(restrictToWarehouses
          ? {
              warehouseId: {
                in: user.staff.warehouse.map((w) => w.warehouseId),
              },
            }
          : {}),
      } as Prisma.OrderFindUniqueArgs['where'];
      this.logger.debug({ orderId: id, params }, 'Finding order');
      const order = await this.prisma.order.findUnique({
        where: params,
        include: {
          items: {
            include: {
              variant: {
                include: {
                  inventory: true,
                  product: { select: { id: true, name: true } },
                  attributes: {
                    include: {
                      value: {
                        include: {
                          attribute: { select: ATTRIBUTE_LABEL_SELECT },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          customer: {
            include: {
              user: true,
            },
          },
          warehouse: { select: { id: true, name: true } },
          cashier: {
            select: { id: true, user: { select: { fullName: true } } },
          },
          payments: {
            include: {
              cashier: { select: { user: { select: { fullName: true } } } },
            },
            orderBy: { createdAt: 'asc' },
          },
          services: true,
          returns: {
            include: {
              items: { select: { itemId: true, quantity: true } },
              payments: {
                include: {
                  cashier: { select: { user: { select: { fullName: true } } } },
                },
                orderBy: { createdAt: 'asc' },
              },
            },
          },
        },
      });
      if (!order) {
        throw new BadRequestException('Order not found');
      }
      this.logger.debug({ orderId: id, order }, 'Order found');
      const showCost = canSeeCost(user);
      // Settlement after the return, computed here so clients only display it
      const customerPaid = order.payments.reduce(
        (sum, p) => sum + +p.amount,
        0,
      );
      const netTotal = +order.totalAmount - +order.returnedAmount;
      const refundedOut = (order.returns?.payments ?? []).reduce(
        (sum, p) => sum + +p.amount,
        0,
      );
      const settlement = {
        /** What the customer still owes on this order */
        debt: Math.max(0, netTotal - customerPaid),
        /** What the store still owes the customer after a return (CREDIT) */
        owedToCustomer: Math.max(0, customerPaid - netTotal - refundedOut),
        /** Refund already paid out */
        refundedOut,
      };
      return Promise.resolve({
        ...order,
        settlement,
        items: order.items.map(({ costAtSale, ...item }) => ({
          ...item,
          // Units of this line taken back by the order's return
          returnedQuantity:
            order.returns?.items.find((r) => r.itemId === item.id)?.quantity ??
            0,
          // Purchase cost only for those who enter it (owner/manager)
          ...(showCost ? { costAtSale } : {}),
          variant: {
            ...item.variant,
            quantity: item.variant.inventory.reduce(
              (sum, inv) => sum + inv.quantity,
              0,
            ),
          },
        })),
      });
    } catch (error: any) {
      this.logger.error(
        { orderId: id, err: error.message },
        'Failed to find order',
      );
      throw new BadRequestException(error.response || error.message);
    }
  }

  async clearCustomerFromOrder(id: string, user: CurrentUser) {
    await this.assertOrderAccess(id, user);
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: { rental: { select: { id: true } } },
    });
    if (!order) {
      throw new BadRequestException('Order not found');
    }
    // A rental requires a customer (booking, collateral, debt)
    this.assertNotRental(order);
    if (
      order.status === OrderStatus.COMPLETED ||
      order.status === OrderStatus.DEBT ||
      order.status === OrderStatus.REFUNDED
    ) {
      throw new BadRequestException(
        'Cannot clear customer from a completed, debt, or refunded order',
      );
    }
    return this.prisma.order.update({
      where: { id },
      data: { customerId: null },
    });
  }

  async remove(id: string, user: CurrentUser) {
    this.logger.debug({ orderId: id }, 'Cancelling order');
    const storeId = this.storeScope(user);
    try {
      const params = {};
      if (storeId) {
        params['storeId'] = storeId;
      }
      // Owner — any order; manager — orders of their warehouses; others —
      // only orders they created
      if (user.type === UserType.STAFF && !isStoreOwner(user)) {
        if (user.staff.role === StaffRole.MANAGER) {
          params['warehouseId'] = {
            in: user.staff.warehouse.map((w) => w.warehouseId),
          };
        } else {
          params['cashierId'] = user.staff.id;
        }
      }
      const order = await this.prisma.order.findUnique({
        where: {
          id,
          ...params,
        },
        include: {
          items: true,
          payments: true,
          rental: { select: { id: true } },
        },
      });
      if (!order) {
        throw new BadRequestException('Order not found');
      }
      // A booking is cancelled via /rental/:id/cancel (prepayment refund)
      this.assertNotRental(order);
      if (
        order.status === OrderStatus.COMPLETED ||
        order.status === OrderStatus.DEBT ||
        order.status === OrderStatus.REFUNDED
      ) {
        throw new BadRequestException(
          'Cannot cancel a completed, debt, or refunded order',
        );
      }
      if (order.payments.length > 0) {
        throw new BadRequestException('Cannot cancel an order with payments');
      }
      if (order.status === OrderStatus.CANCELLED) {
        throw new BadRequestException('Order is already cancelled');
      }
      const result = await this.prisma.order.update({
        where: { id },
        data: { status: OrderStatus.CANCELLED },
      });
      this.logger.info({ orderId: id }, 'Order cancelled');
      // A Telegram-shop order: the bot tells the customer (never fails the cancel)
      await this.onlineNotifier.orderCancelled(id);
      return result;
    } catch (error: any) {
      this.logger.error(
        { orderId: id, err: error.message },
        'Failed to cancel order',
      );
      throw new BadRequestException(error.response || error.message);
    }
  }
}
