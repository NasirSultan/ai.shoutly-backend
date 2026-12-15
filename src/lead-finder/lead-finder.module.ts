import { Module } from '@nestjs/common'
import { AuthModule } from '../auth/auth.module'
import { RedisModule } from '../common/redis/redis.module'
import { AiUsageLogModule } from '../ai-usage/ai-usage-log.module'
import { ApifyModule } from '../lib/apify/apify.module'
import { SearchProfilesModule } from '../search-profiles/search-profiles.module'
import { LeadClassifierService } from './lead-classifier.service'
import { LeadFetchQueue } from './lead-fetch.queue'
import { LeadFetchWorker } from './lead-fetch.worker'
import { LeadFinderController } from './lead-finder.controller'
import { LeadFinderLimitsService } from './lead-finder-limits.service'
import { LeadFinderRetentionService } from './lead-finder-retention.service'
import { LeadFinderAutoSearchService } from './lead-finder-auto-search.service'
import { LeadFinderService } from './lead-finder.service'
import { LeadReplyService } from './lead-reply.service'
import { FacebookSource } from './sources/facebook.source'
import { LinkedinSource } from './sources/linkedin.source'
import { RedditSource } from './sources/reddit.source'
import { XSource } from './sources/x.source'

// Lead Finder: public Reddit, Facebook, LinkedIn and X posts from people looking to hire.
// The fetch worker runs inside the API process, like the post publishing worker.
@Module({
  imports: [AuthModule, RedisModule, AiUsageLogModule, ApifyModule, SearchProfilesModule],
  controllers: [LeadFinderController],
  providers: [
    LeadFinderService,
    LeadFinderLimitsService,
    LeadFetchQueue,
    LeadFetchWorker,
    LeadClassifierService,
    LeadReplyService,
    LeadFinderRetentionService,
    LeadFinderAutoSearchService,
    RedditSource,
    FacebookSource,
    LinkedinSource,
    XSource,
  ],
  // Used by the demo accounts list to count finished demo searches.
  exports: [LeadFinderService],
})
export class LeadFinderModule {}
