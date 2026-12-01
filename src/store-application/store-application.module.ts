import { Module } from '@nestjs/common';
import { TelegramModule } from '../telegram/telegram.module';
import { PlatformBotConfig } from './platform-bot.config';
import { PlatformBotController } from './platform-bot.controller';
import { PlatformBotService } from './platform-bot.service';
import { PublicStoreApplicationController } from './public-store-application.controller';
import { StoreApplicationService } from './store-application.service';

/**
 * Public self-registration of a store (docs/store-registration/PLAN.md): the public
 * application API and the platform bot (@sthm23_bot).
 */
@Module({
  imports: [TelegramModule],
  controllers: [PublicStoreApplicationController, PlatformBotController],
  providers: [StoreApplicationService, PlatformBotService, PlatformBotConfig],
  exports: [StoreApplicationService, PlatformBotService],
})
export class StoreApplicationModule {}
