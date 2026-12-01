import { Module } from '@nestjs/common';
import { PublicStoreApplicationController } from './public-store-application.controller';
import { StoreApplicationService } from './store-application.service';

/** Public self-registration of a store (docs/store-registration/PLAN.md). */
@Module({
  controllers: [PublicStoreApplicationController],
  providers: [StoreApplicationService],
  exports: [StoreApplicationService],
})
export class StoreApplicationModule {}
