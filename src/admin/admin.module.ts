import { Module } from '@nestjs/common';
import { AdminService } from './admin.service';
import { AdminController } from './admin.controller';
import { AdminStoresController } from './admin-stores.controller';
import { AdminStoresService } from './admin-stores.service';
import { AdminCatalogController } from './admin-catalog.controller';
import { AdminCatalogService } from './admin-catalog.service';
import { AdminStoreApplicationsController } from './admin-store-applications.controller';
import { AdminStoreApplicationsService } from './admin-store-applications.service';
import { OrderAssistantModule } from '../order-assistant/order-assistant.module';
import { StoreApplicationModule } from '../store-application/store-application.module';

@Module({
  imports: [OrderAssistantModule, StoreApplicationModule],
  // The specific controllers first: `admin/stores`, `admin/catalog`, `admin/store-applications`
  // must not be caught by `admin/:id`
  controllers: [
    AdminStoresController,
    AdminCatalogController,
    AdminStoreApplicationsController,
    AdminController,
  ],
  providers: [
    AdminService,
    AdminStoresService,
    AdminCatalogService,
    AdminStoreApplicationsService,
  ],
})
export class AdminModule {}
