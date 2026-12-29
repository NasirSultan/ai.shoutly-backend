import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { SentryGlobalFilter, SentryModule } from '@sentry/nestjs/setup';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import  {CalendarModule } from './calendar/calendar.module';
import { SubscriptionModule } from './subscription/subscription.module';
import { IndustriesModule } from './industries/industries.module'
import { LogoOverlayModule } from './logo-overlay/logo-overlay.module';
import { AuthModule } from './auth/auth.module'
import { ConfigModule } from '@nestjs/config'
import { BrevoModule } from './brevo/brevo.module';
import { JwtModule } from '@nestjs/jwt';
import { UserModule } from './users/user.module';
import { GeminiImageModule } from "./geminiimage/geminiimage.module";
import { FacebookModule } from './social-media/facebook/facebook.module';
import { LinkedInModule } from './social-media/linkedin/linkedin.module';
import { YoutubeModule } from './social-media/youtube/youtube.module';
import { GoogleBusinessModule } from './social-media/google-business/google-business.module';
import { XModule } from './social-media/x/x.module';
import { TiktokModule } from './social-media/tiktok/tiktok.module';
import { BlueskyModule } from './social-media/bluesky/bluesky.module';
import { JobsModule } from './jobs/jobs.module'
import {AutopostModule} from './outstand/autopost.module'
import { RagModule } from './rag/rag.module'
import { ContactModule } from './contact/contact.module'
import { LeadModule } from './lead/lead.module'
import { PostsModule } from './posts/posts.module'
import { FestivalsModule } from './festivals/festivals.module'
import { NotesModule } from './notes/notes.module'
import { DashboardModule } from './dashboard/dashboard.module'
import { NewsletterModule } from './newsletter/newsletter.module'
import { AuditLogModule } from './audit-log/audit-log.module'
import { AiUsageLogModule } from './ai-usage/ai-usage-log.module'
import { AdminDashboardModule } from './admin-dashboard/admin-dashboard.module'
import { IndustryRequestsModule } from './industry-requests/industry-requests.module'
import { BookDemoModule } from './book-demo/book-demo.module'
import { CalendarificModule } from './calendarific/calendarific.module'
import { WebsiteWatcherModule } from './website-watcher/website-watcher.module'
import { MetaModule } from './meta/meta.module'
import { MonitoringCoreModule } from './monitoring/monitoring-core.module'
import { MonitoringModule } from './monitoring/monitoring.module'
import { AdminAgentModule } from './admin-agent/admin-agent.module'
import { SearchProfilesModule } from './search-profiles/search-profiles.module'
import { LeadFinderModule } from './lead-finder/lead-finder.module'
import { DemoAccountsModule } from './demo-accounts/demo-accounts.module'
import { PublicOpinionModule } from './public-opinion/public-opinion.module'

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true }), EventEmitterModule.forRoot(),LogoOverlayModule, FacebookModule, LinkedInModule, YoutubeModule, GoogleBusinessModule, XModule, TiktokModule, BlueskyModule, IndustriesModule, AuthModule,
    UserModule, BrevoModule,
      JwtModule.register({
      secret: process.env.JWT_SECRET, // must be defined in .env
      signOptions: { expiresIn: '8h' },
    }),
  SubscriptionModule,
  CalendarModule,
  GeminiImageModule,
  JobsModule,
  AutopostModule,
  RagModule,
  ContactModule,
  LeadModule,
  PostsModule,
  FestivalsModule,
  NotesModule,
  DashboardModule,
  NewsletterModule,
  AuditLogModule,
  AiUsageLogModule,
  AdminDashboardModule,
  IndustryRequestsModule,
  BookDemoModule,
  CalendarificModule,
  WebsiteWatcherModule,
  MetaModule,
  // Global: provides MonitoringService to BrevoService, crons and workers.
  MonitoringCoreModule,
  MonitoringModule,
  AdminAgentModule,
  // Lead Finder: Reddit, Facebook, LinkedIn and X leads (paid plans)
  SearchProfilesModule,
  LeadFinderModule,
  DemoAccountsModule,
  // Public opinion: X, Reddit, Facebook and LinkedIn posts about a topic, labelled by AI
  PublicOpinionModule,
],
  controllers: [AppController],
  providers: [
    AppService,
    // Reports unexpected (non-HTTP) errors to Sentry, then responds exactly
    // like Nest's default handler. Intentional 4xx/5xx HttpExceptions are not reported.
    { provide: APP_FILTER, useClass: SentryGlobalFilter },
  ],
})
export class AppModule {}
