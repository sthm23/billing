import { Module } from '@nestjs/common';
import { RentalController } from './rental.controller';
import { RentalService } from './rental.service';
import { RentalAvailabilityService } from './rental-availability.service';
import { RentalCleaningService } from './rental-cleaning.service';

@Module({
  controllers: [RentalController],
  providers: [RentalService, RentalAvailabilityService, RentalCleaningService],
  // The Telegram shop shows free units for a period (docs/telegram-shop/RENTAL-PLAN.md)
  exports: [RentalAvailabilityService],
})
export class RentalModule {}
