import axios from 'axios';
import { prisma } from '../../lib/prisma';
import { LinkedInService } from './linkedin.service';

jest.mock('axios');
jest.mock('../../lib/prisma', () => ({
  prisma: { linkedAccount: { findFirst: jest.fn(), updateMany: jest.fn() } },
}));

const http = axios as jest.Mocked<typeof axios>;
const accounts = prisma.linkedAccount as unknown as { findFirst: jest.Mock; updateMany: jest.Mock };
const DAY = 24 * 60 * 60 * 1000;

const account = (expiresInMs: number, refreshToken: string | null = 'refresh-1') => ({
  id: 'acc-1',
  userId: 'user-1',
  platform: 'LINKEDIN',
  platformUserId: 'person-1',
  accessToken: 'old-token',
  refreshToken,
  tokenExpiry: new Date(Date.now() + expiresInMs),
});

describe('LinkedInService login renewal', () => {
  let service: LinkedInService;
  let renewal: { status: number; data: unknown };

  const renewCalls = () => http.post.mock.calls.filter(([url]) => url.includes('/oauth/v2/accessToken'));
  const postCalls = () => http.post.mock.calls.filter(([url]) => url.endsWith('/rest/posts'));
  const postedWith = () => (postCalls()[0][2]?.headers as Record<string, string>).Authorization;
  const publish = () => service.publishForUser('user-1', { commentary: 'hello' });

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.linkedin_client_id = 'id';
    process.env.linkedin_client_secret = 'secret';
    const client = { set: jest.fn().mockResolvedValue('OK'), del: jest.fn().mockResolvedValue(1) };
    service = new LinkedInService({ getClient: () => client } as never);
    renewal = { status: 200, data: { access_token: 'new-token', expires_in: 5184000 } };
    http.post.mockImplementation(async (url) =>
      url.includes('/oauth/v2/accessToken') ? renewal : { status: 201, data: {}, headers: { 'x-restli-id': 'post-1' } },
    );
  });

  it('posts with the current token when it is not close to expiring', async () => {
    accounts.findFirst.mockResolvedValue(account(30 * DAY));
    await expect(publish()).resolves.toBe('post-1');
    expect(renewCalls()).toHaveLength(0);
    expect(postedWith()).toBe('Bearer old-token');
  });

  it('renews an expired token, saves it and posts with the new one', async () => {
    accounts.findFirst.mockResolvedValue(account(-DAY));
    await expect(publish()).resolves.toBe('post-1');
    expect(String(renewCalls()[0][1])).toContain('grant_type=refresh_token&refresh_token=refresh-1');
    expect(postedWith()).toBe('Bearer new-token');
    const { where, data } = accounts.updateMany.mock.calls[0][0];
    expect(where).toEqual({ id: 'acc-1', refreshToken: 'refresh-1' });
    expect(data).toMatchObject({ accessToken: 'new-token', refreshToken: 'refresh-1' });
    expect(data.tokenExpiry.getTime()).toBeGreaterThan(Date.now() + 59 * DAY);
  });

  it('keeps using a still valid token when early renewal fails', async () => {
    renewal = { status: 500, data: {} };
    accounts.findFirst.mockResolvedValue(account(DAY));
    await expect(publish()).resolves.toBe('post-1');
    expect(postedWith()).toBe('Bearer old-token');
  });

  it('uses a token another process renewed while waiting for the lock', async () => {
    accounts.findFirst
      .mockResolvedValueOnce(account(-DAY))
      .mockResolvedValueOnce({ ...account(60 * DAY), accessToken: 'renewed-elsewhere' });
    await publish();
    expect(renewCalls()).toHaveLength(0);
    expect(postedWith()).toBe('Bearer renewed-elsewhere');
  });

  it('asks to reconnect and drops the refresh token when LinkedIn refuses it', async () => {
    renewal = { status: 400, data: { error: 'invalid_grant' } };
    accounts.findFirst.mockResolvedValue(account(-DAY));
    await expect(publish()).rejects.toThrow('LinkedIn expired, please reconnect.');
    expect(accounts.updateMany.mock.calls[0][0].data).toEqual({ refreshToken: null });
    expect(postCalls()).toHaveLength(0);
  });

  it('keeps the refresh token after a temporary failure', async () => {
    renewal = { status: 503, data: {} };
    accounts.findFirst.mockResolvedValue(account(-DAY));
    await expect(publish()).rejects.toThrow('could not be renewed');
    expect(accounts.updateMany).not.toHaveBeenCalled();
  });

  it('reports expired when there is no refresh token', async () => {
    accounts.findFirst.mockResolvedValue(account(-DAY, null));
    await expect(service.status('user-1')).resolves.toMatchObject({ connected: true, expired: true });
  });

  it('renews during the status check and reports the account as working', async () => {
    accounts.findFirst.mockResolvedValue(account(-DAY));
    http.get.mockResolvedValue({ status: 200, data: { sub: 'person-1', name: 'Test' } });
    await expect(service.status('user-1')).resolves.toMatchObject({ connected: true, expired: false, name: 'Test' });
    expect(renewCalls()).toHaveLength(1);
  });
});
