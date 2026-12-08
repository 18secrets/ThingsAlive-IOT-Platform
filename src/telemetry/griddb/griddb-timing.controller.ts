import { Controller, ForbiddenException, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentScope } from '../../auth/decorators/current-scope.decorator';
import { Requires } from '../../auth/guards/capability.guard';
import { RequestScope } from '../../auth/types/request-scope';
import { GriddbTimingService } from './griddb-timing.service';

/** Things Alive's own measure of GridDB (D65): reads every account's busiest device, so never a customer's to call. */
@ApiTags('Platform')
@Controller('platform/telemetry-timings')
export class GriddbTimingController {
  constructor(private readonly timing: GriddbTimingService) {}

  @Get()
  @Requires('platform.admin')
  @ApiOperation({ summary: 'Time the main GridDB reads against the busiest device this month' })
  measure(@CurrentScope() scope: RequestScope) {
    if (!scope.isPlatformRole) throw new ForbiddenException('Only Things Alive can time GridDB.');
    return this.timing.measure();
  }
}
