import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UseGuards, ValidationPipe } from '@nestjs/common'
import { AuthGuard } from '../common/guards/auth.guard'
import { RolesGuard } from '../common/guards/roles.guard'
import { DemoAccountsService } from './demo-accounts.service'
import { AnalyseBusinessDto } from './dto/analyse-business.dto'
import { CreateDemoAccountDto } from './dto/create-demo-account.dto'
import { ListDemoAccountsDto } from './dto/list-demo-accounts.dto'
import { UpdateKeywordsDto } from '../website-watcher/dto/update-keywords.dto'

@Controller('admin/demo-accounts')
@UseGuards(AuthGuard, new RolesGuard(['SUPERADMIN']))
export class DemoAccountsController {
  constructor(private readonly demoAccounts: DemoAccountsService) {}

  // Email and password are made here; the password is returned only this once.
  @Post()
  create(@Req() req, @Body(new ValidationPipe({ whitelist: true })) dto: CreateDemoAccountDto) {
    return this.demoAccounts.create(dto, { id: req.user.id, email: req.user.email }, req.ip)
  }

  @Get()
  list(@Query(new ValidationPipe({ whitelist: true, transform: true })) query: ListDemoAccountsDto) {
    return this.demoAccounts.list(query)
  }

  // Sets or replaces the keywords, until the demo's one search is used.
  @Put(':id/keywords')
  setKeywords(
    @Req() req,
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateKeywordsDto,
  ) {
    return this.demoAccounts.setKeywords(id, dto.keywords, { id: req.user.id, email: req.user.email }, req.ip)
  }

  // Website Analysis for the client, saved in their account. Same limits as keywords.
  @Post(':id/analysis')
  analyse(
    @Req() req,
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: AnalyseBusinessDto,
  ) {
    return this.demoAccounts.analyse(id, dto, { id: req.user.id, email: req.user.email }, req.ip)
  }

  @Delete(':id')
  remove(@Req() req, @Param('id') id: string) {
    return this.demoAccounts.remove(id, { id: req.user.id, email: req.user.email }, req.ip)
  }
}
