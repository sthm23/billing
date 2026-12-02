import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { AuthJWTGuard } from '@auth/guard/auth.guard';
import type { CurrentUser as UserInfo } from '@auth/models/auth.model';
import { CurrentUser } from '@shared/decorators/user.decorator';
import { AdminGuard } from '@shared/guards/admin.guard';
import { AdminStoreApplicationsService } from './admin-store-applications.service';
import {
  AdminApplicationListParams,
  ApproveStoreApplicationDto,
  RejectStoreApplicationDto,
} from './dto/admin-store-application.dto';

/** Review of store applications — platform ADMIN only (mobile: Profile → «Магазины» → «Заявки»). */
@UseGuards(AuthJWTGuard, AdminGuard)
// Same as `admin/stores`: the global ValidationPipe has no `transform`
@UsePipes(new ValidationPipe({ transform: true }))
@Controller('admin/store-applications')
export class AdminStoreApplicationsController {
  constructor(private readonly service: AdminStoreApplicationsService) {}

  @Get()
  list(@Query() params: AdminApplicationListParams) {
    return this.service.list(params);
  }

  // Before `:id`
  @Get('counts')
  counts() {
    return this.service.counts();
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(id);
  }

  @Post(':id/approve')
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveStoreApplicationDto,
    @CurrentUser() admin: UserInfo,
  ) {
    return this.service.approve(id, dto, admin);
  }

  @Post(':id/reject')
  reject(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectStoreApplicationDto,
    @CurrentUser() admin: UserInfo,
  ) {
    return this.service.reject(id, dto, admin);
  }
}
