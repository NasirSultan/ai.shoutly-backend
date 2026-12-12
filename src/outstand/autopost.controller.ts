import {
  Controller,
  Post,
  Body,
  Req,
  UseGuards,
  Get,
  Query,
  Delete,
  Param,
  UploadedFile,
  UseInterceptors,
  HttpCode,
  HttpStatus,
  Headers,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Express } from 'express';
import { AutopostService } from './autopost.service';
import { ConnectAccountDto } from './dto/connect-account.dto';
import { ConnectBlueskyDto } from './dto/connect-bluesky.dto';
import { PublishPostDto } from './dto/publish-post.dto';
import { SchedulePostDto } from './dto/schedule-post.dto';
import { AuthGuard } from '../common/guards/auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import {
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';

// Networks that don't need OAuth-app credentials passed explicitly (e.g. Bluesky
// uses handle + app password instead) can be added here with empty defaults.
const metaAppKey = process.env.FB_APP_ID || process.env.META_APP_ID;
const metaAppSecret = process.env.FB_APP_SECRET || process.env.META_APP_SECRET;

const NETWORK_ENV_CREDENTIALS: Record<string, { key?: string; secret?: string }> = {
  x: { key: process.env.X_CLIENT_ID || process.env.X_CONSUMER_KEY, secret: process.env.X_CLIENT_SECRET || process.env.X_SECRET_KEY },
  twitter: { key: process.env.X_CLIENT_ID || process.env.X_CONSUMER_KEY, secret: process.env.X_CLIENT_SECRET || process.env.X_SECRET_KEY },
  facebook: { key: metaAppKey, secret: metaAppSecret },
  instagram: { key: metaAppKey, secret: metaAppSecret },
  threads: { key: metaAppKey, secret: metaAppSecret },
};

@Controller('autopost')
export class AutopostController {
  constructor(private readonly autopostService: AutopostService) {}

  @Post('connect')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard)
  connectAccount(@Req() req, @Body() dto: ConnectAccountDto) {
    const userId = req.user.id;
    return this.autopostService.getConnectUrl(userId, dto);
  }

  // Bluesky-only: no OAuth redirect, the handle + app password go straight
  // through in one call instead of the connect/callback dance every other
  // platform uses.
  @Post('connect/bluesky')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard)
  connectBluesky(@Req() req, @Body() dto: ConnectBlueskyDto) {
    return this.autopostService.connectBlueskyDirect(req.user.id, dto.handle, dto.appPassword);
  }

  // Facebook (and other multi-page platforms) two-step flow, part 1: list
  // the pages available for this session WITHOUT connecting any of them,
  // so the frontend can show the user a real picker. Call this when the
  // OAuth callback arrives with ?session=<token> instead of account_id.
  @Get('pending/:sessionToken')
  @UseGuards(AuthGuard)
  getPendingConnection(
    @Req() req,
    @Param('sessionToken') sessionToken: string,
    @Query('state') state: string,
  ) {
    return this.autopostService.getPendingConnection(req.user.id, sessionToken, state);
  }

  @Post('accounts')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard)
  getMyAccounts(@Req() req) {
    return this.autopostService.getUserAccounts(req.user.id);
  }

  // Lets the compose form upload a file directly (e.g. a video for
  // YouTube) instead of requiring the caller to already have a public URL.
  // Returns { url, filename } — drop `url` straight into publish/schedule's
  // mediaUrls.
  @Post('media/upload')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard)
  @UseInterceptors(FileInterceptor('file'))
  async uploadMedia(@UploadedFile() file?: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('No file provided — send it as multipart field "file".');
    }
    return this.autopostService.uploadMedia(file);
  }

  @Get('analytics')
  @UseGuards(AuthGuard)
  async getDashboardAnalytics(
    @Req() req,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const userId = req.user.id;
    return this.autopostService.calculateUserDashboardMetrics(userId, from, to);
  }

  @Get('analytics/v2')
  @UseGuards(AuthGuard)
  async getDashboardAnalyticsV2(
    @Req() req,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('platform') platform?: string,
  ) {
    const userId = req.user.id;
    return this.autopostService.calculateUserDashboardMetricsV2(userId, from, to, platform);
  }

  @Get('connection-status')
  @UseGuards(AuthGuard)
  getConnectionStatus(@Req() req) {
    return this.autopostService.getConnectionStatus(req.user.id);
  }

  // Benchmark posting-time suggestions per connected platform for the Smart
  // Scheduling page — see AutopostService.getBestTimes for why these are
  // industry-benchmark times rather than a per-account AI confidence score.
  @Get('best-times')
  @UseGuards(AuthGuard)
  getBestTimes(@Req() req) {
    return this.autopostService.getBestTimes(req.user.id);
  }

  @Delete('accounts/:id')
  @UseGuards(AuthGuard)
  disconnectAccount(@Req() req, @Param('id') id: string) {
    return this.autopostService.disconnectAccount(req.user.id, id);
  }

  // Pinterest requires every Pin to belong to a board — these let the
  // frontend list a connected account's existing boards (to populate a
  // picker) or create a new one, before calling /autopost/publish with
  // pinterest.boardId. :id is our internal SocialAccount.id, scoped to the
  // logged-in user, same as disconnectAccount above.
  @Get('accounts/:id/pinterest/boards')
  @UseGuards(AuthGuard)
  listPinterestBoards(@Req() req, @Param('id') id: string) {
    return this.autopostService.listPinterestBoards(req.user.id, id);
  }

  @Post('accounts/:id/pinterest/boards')
  @UseGuards(AuthGuard)
  createPinterestBoard(
    @Req() req,
    @Param('id') id: string,
    @Body() body: { name: string; privacy?: string; description?: string },
  ) {
    return this.autopostService.createPinterestBoard(req.user.id, id, body);
  }

  // Sets an existing board (from the GET above) as the account's default —
  // used automatically on every future publish/schedule call unless a post
  // explicitly overrides it with its own pinterest.boardId.
  @Post('accounts/:id/pinterest/default-board')
  @UseGuards(AuthGuard)
  selectPinterestBoard(
    @Req() req,
    @Param('id') id: string,
    @Body() body: { boardId: string; boardName?: string },
  ) {
    return this.autopostService.selectPinterestBoard(req.user.id, id, body);
  }

  @Delete('posts/:id')
  @UseGuards(AuthGuard)
  deletePost(@Req() req, @Param('id') id: string) {
    return this.autopostService.deletePost(req.user.id, id);
  }

  @Get('accounts-overview')
  @UseGuards(AuthGuard)
  getAccountsOverview(@Req() req) {
    return this.autopostService.getAccountsOverviewAnalytics(req.user.id);
  }

  @Post('fix-accounts')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard, new RolesGuard(['SUPERADMIN']))
  async fixAccountPlatforms() {
    return this.autopostService.fixAccountPlatforms();
  }

  @Post('publish')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard)
  publishPost(@Req() req, @Body() dto: PublishPostDto) {
    const userId = req.user.id;
    return this.autopostService.publishImmediately(userId, dto);
  }

  @Post('schedule')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard)
  schedulePost(@Req() req, @Body() dto: SchedulePostDto) {
    const userId = req.user.id;
    // These posts are handed to the platform now, so a demo account's must fit
    // inside the demo: they can't be stopped when it expires.
    const demoEnd: Date | undefined = req.user.isDemo ? req.user.demoExpiresAt : undefined;
    if (demoEnd && dto.posts.some((p) => new Date(p.scheduledAt) > demoEnd)) {
      throw new BadRequestException('Demo accounts can only schedule posts before the demo ends.');
    }
    return this.autopostService.scheduleForLater(userId, dto);
  }

  // Clear public route for Outstand to hit directly via webhook configurations
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async webhookReceiver(
    @Req() req,
    @Headers('x-outstand-signature') signature: string | undefined,
    @Body() payload: any,
  ) {
    const replayKey = await this.autopostService.verifyWebhookSignature(
      req.rawBody || Buffer.from(JSON.stringify(payload)),
      signature,
    );
    try {
      const result = await this.autopostService.handleIncomingWebhook(payload);
      await this.autopostService.markWebhookProcessed(replayKey);
      return result;
    } catch (error) {
      await this.autopostService.releaseWebhook(replayKey);
      throw error;
    }
  }

  // Legacy standalone endpoint — kept for backward compatibility, but does
  // NOT save anything to our database (unlike handle-callback below), so
  // an account "connected" through this path won't show up anywhere in
  // our app. Prefer POST /autopost/handle-callback with a sessionToken for
  // any new integration work.
  @Post('finalize-connection')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard, new RolesGuard(['SUPERADMIN']))
  async finalizeSocial(@Body() body: { sessionToken: string; selectedPageIds?: string[] }) {
    if (!body.sessionToken) {
      throw new BadRequestException('Missing session token');
    }
    // Must come from the user's actual choice (call GET pending/:sessionToken
    // first) — previously this silently connected every page Facebook
    // granted, with no selection step at all.
    if (!body.selectedPageIds || body.selectedPageIds.length === 0) {
      throw new BadRequestException('selectedPageIds is required — call GET pending/:sessionToken first and let the user choose.');
    }

    const outstandApiKey = process.env.OUTSTAND_API_KEY ?? '';
    const outstandBaseUrl = process.env.OUTSTAND_BASE_URL ?? 'https://api.outstand.so/v1';
    const selectedPageIds = body.selectedPageIds;

    try {
      const finalizeUrl = `${outstandBaseUrl}/social-accounts/pending/${body.sessionToken}/finalize`;
      const finalizeResponse = await fetch(finalizeUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${outstandApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          selectedPageIds: selectedPageIds, // Send the flat array of strings
        }),
      });

      const rawText = await finalizeResponse.text().catch(() => '');
      let finalizeData: any = {};

      try {
        finalizeData = JSON.parse(rawText);
      } catch {
        finalizeData = { success: finalizeResponse.ok, message: rawText };
      }

      if (!finalizeResponse.ok || finalizeData.success === false) {
        console.error(
          'Outstand Finalize Submission Error Content:',
          finalizeData,
        );
        throw new BadRequestException(
          finalizeData.message ||
            'Outstand rejected the account activation payload.',
        );
      }

      return { success: true, data: finalizeData };
    } catch (error) {
      console.error('Error finalizing Outstand account:', error);
      if (error instanceof BadRequestException) throw error;
      throw new InternalServerErrorException(
        'Handshake failed during account selection assembly',
      );
    }
  }

  @Post('handle-callback')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard)
  async handlePlatformCallback(
    @Req() req,
    @Body()
    body: {
      sessionToken?: string;
      selectedPageIds?: string[];
      account_id?: string;
      network_unique_id?: string;
      username?: string;
      network?: string;
      connectionState?: string;
    },
  ) {
    const userId = req.user.id;

    // 🅰️ FLOW A: TWO-STEP HANDSHAKE (Facebook). selectedPageIds must come
    // from the user's actual choice — call GET pending/:sessionToken first
    // to list the options, then send back only what they picked.
    if (body.sessionToken) {
      return this.autopostService.finalizeTwoStepConnection(
        userId,
        body.sessionToken,
        body.selectedPageIds ?? [],
        body.connectionState ?? '',
      );
    }

    // 🅱️ FLOW B: IMMEDIATE CONNECTION (Instagram, X, LinkedIn, etc.)
    if (body.account_id) {
      // No silent platform default here anymore — saveDirectConnection()
      // verifies the real network against Outstand directly. `body.network`
      // is passed through only as a hint for that mismatch check; if it's
      // missing and Outstand verification also fails, saveDirectConnection
      // will reject rather than guess.
      return this.autopostService.completeDirectConnection(userId, body.connectionState ?? '', {
        outstandAccountId: body.account_id,
        networkUniqueId: body.network_unique_id ?? '',
        username: body.username ?? 'Unknown Account',
        platform: body.network ?? '',
      });
    }

    // 🅲 FLOW C: USERNAME-ONLY (Threads) — Outstand's redirect for Threads
    // doesn't include an account_id, only a human-readable success message
    // with the username embedded in it. The frontend extracts that username
    // and sends it here instead.
    if (body.username && body.network) {
      return this.autopostService.resolveAndSaveByUsername(
        userId,
        body.network,
        body.username,
        body.connectionState ?? '',
      );
    }

    throw new BadRequestException(
      'Invalid callback state parameters provided.',
    );
  }

  // 🔬 TEMPORARY TESTING ENDPOINT: Get all connected social accounts
  @Post('test-fetch-accounts')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard, new RolesGuard(['SUPERADMIN']))
  async getAllAccountsForTesting() {
    return this.autopostService.getAllAccountsDebug();
  }

  // ── Admin-only: one-time per-network setup. Registers a network's OAuth
  // app credentials with Outstand so users can start connecting that
  // platform. Falls back to env vars (see NETWORK_ENV_CREDENTIALS) when the
  // request body omits key/secret.
  @Post('networks/configure')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard, new RolesGuard(['SUPERADMIN']))
  configureNetwork(@Body() body: { network: string; key?: string; secret?: string }) {
    const network = body.network?.toLowerCase();
    if (!network) {
      throw new BadRequestException('network is required');
    }

    const fromEnv = NETWORK_ENV_CREDENTIALS[network] || {};
    const clientKey = body.key || fromEnv.key;
    const clientSecret = body.secret || fromEnv.secret;

    if (!clientKey || !clientSecret) {
      throw new BadRequestException(
        `Missing credentials for "${network}". Pass key/secret in the body, or set env vars for that network.`,
      );
    }

    return this.autopostService.configureNetwork(network, clientKey, clientSecret);
  }

  @Get('networks')
  @UseGuards(AuthGuard, new RolesGuard(['SUPERADMIN']))
  listNetworks() {
    return this.autopostService.listNetworks();
  }
}
