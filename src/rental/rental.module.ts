import { Module } from '@nestjs/common';
import { RentalController } from './rental.controller';
import { RentalService } from './rental.service';
import { RentalAvailabilityService } from './rental-availability.service';
import { RentalCleaningService } from './rental-cleaning.service';
import { TelegramNotifyModule } from '../telegram/telegram-notify.module';

@Module({
  // Cancelling a booking made from a Telegram request tells the customer
  imports: [TelegramNotifyModule],
  controllers: [RentalController],
  providers: [RentalService, RentalAvailabilityService, RentalCleaningService],
  // The Telegram shop shows free units for a period (docs/telegram-shop/RENTAL-PLAN.md)
  // …and confirms a rental request into a booking
  exports: [RentalAvailabilityService, RentalService],
})
export class RentalModule {}
