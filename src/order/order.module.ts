import { Module } from '@nestjs/common';
import { OrderService } from './order.service';
import { OrderController } from './order.controller';
import { TelegramNotifyModule } from '../telegram/telegram-notify.module';

@Module({
  // Cancelling an order made from a Telegram request tells the customer
  imports: [TelegramNotifyModule],
  controllers: [OrderController],
  providers: [OrderService],
  // Confirming a Telegram shop request creates the order through it (TelegramModule)
  exports: [OrderService],
})
export class OrderModule {}
