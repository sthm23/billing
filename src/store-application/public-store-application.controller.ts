import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { AUTH_THROTTLE } from '@auth/auth-throttle';
import {
  CreateStoreApplicationDto,
  UpdateStoreApplicationDto,
} from './dto/store-application.dto';
import {
  type ApplicationStatusView,
  type CreatedApplication,
  StoreApplicationService,
} from './store-application.service';
import {
  APPLICATION_CREATE_THROTTLE,
  APPLICATION_STATUS_THROTTLE,
  APPLICATION_UPDATE_THROTTLE,
} from './store-application.throttle';

/** Header with the secret that the device got when the application was created */
const STATUS_TOKEN_HEADER = 'x-status-token';

/**
 * PUBLIC API of the store self-registration (no JWT, no account yet). Reading or editing an
 * application needs its status token; every miss is a 404.
 */
@UseGuards(ThrottlerGuard)
@SkipThrottle({ [AUTH_THROTTLE.LOGIN]: true })
@Controller('public/store-applications')
export class PublicStoreApplicationController {
  constructor(private readonly service: StoreApplicationService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Throttle(APPLICATION_CREATE_THROTTLE)
  create(@Body() dto: CreateStoreApplicationDto): Promise<CreatedApplication> {
    return this.service.create(dto);
  }

  @Get(':id')
  @Throttle(APPLICATION_STATUS_THROTTLE)
  getStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers(STATUS_TOKEN_HEADER) statusToken: string | undefined,
  ): Promise<ApplicationStatusView> {
    return this.service.getStatus(id, statusToken);
  }

  @Patch(':id')
  @Throttle(APPLICATION_UPDATE_THROTTLE)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers(STATUS_TOKEN_HEADER) statusToken: string | undefined,
    @Body() dto: UpdateStoreApplicationDto,
  ): Promise<ApplicationStatusView> {
    return this.service.update(id, statusToken, dto);
  }
}
