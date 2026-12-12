import { Module } from '@nestjs/common'
import { AuditLogModule } from '../audit-log/audit-log.module'
import { AuthModule } from '../auth/auth.module'
import { LeadFinderModule } from '../lead-finder/lead-finder.module'
import { AutopostModule } from '../outstand/autopost.module'
import { SearchProfilesModule } from '../search-profiles/search-profiles.module'
import { WebsiteWatcherModule } from '../website-watcher/website-watcher.module'
import { DemoAccountsController } from './demo-accounts.controller'
import { DemoAccountsService } from './demo-accounts.service'

// Logins an admin creates for a client: 3 days, Business features, one lead search.
@Module({
  imports: [AuthModule, AuditLogModule, LeadFinderModule, SearchProfilesModule, AutopostModule, WebsiteWatcherModule],
  controllers: [DemoAccountsController],
  providers: [DemoAccountsService],
})
export class DemoAccountsModule {}
