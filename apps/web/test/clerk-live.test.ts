/**
 * The live seam's own rules, around a mocked `@clerk/nextjs/server` (the suite never loads the
 * real one). The mock's `verifyToken` accepts any token, as Clerk itself does when it is given no
 * authorized party (@clerk/backend skips the `azp` check for an empty list), so the seam's guard
 * is the only thing that can refuse: an empty or blank `authorizedParties` must return null
 * without asking Clerk at all.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

type VerifyToken = (token: string, opts: { authorizedParties?: string[]; secretKey?: string }) => Promise<Record<string, unknown>>;
type GetSession = (id: string) => Promise<{ status: string; userId: string }>;
type GetUserList = (params: { emailAddress?: string[]; limit?: number }) => Promise<{ data: unknown[]; totalCount: number }>;
const clerkServer = vi.hoisted(() => ({
  verifyToken: vi.fn<VerifyToken>(async () => ({ sub: 'user_sara', sid: 'sess_1', sts: 'active', azp: 'https://anywhere.example' })),
  getSession: vi.fn<GetSession>(async () => ({ status: 'active', userId: 'user_sara' })),
  getUserList: vi.fn<GetUserList>(async () => ({ data: [], totalCount: 0 })),
}));
vi.mock('@clerk/nextjs/server', () => ({
  verifyToken: clerkServer.verifyToken,
  clerkClient: async () => ({ sessions: { getSession: clerkServer.getSession }, users: { getUserList: clerkServer.getUserList } }),
}));

import { liveClerk } from '@/server/auth/clerk-live';

const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyX3NhcmEifQ.c2lnbmF0dXJl';

afterEach(() => {
  vi.clearAllMocks();
});

describe('the live seam: verifySessionToken', () => {
  it('no authorized party means no token, and Clerk is never asked', async () => {
    const live = liveClerk();
    for (const authorizedParties of [[], [''], [' ', '  ']]) {
      expect(await live.verifySessionToken(TOKEN, { authorizedParties }), JSON.stringify(authorizedParties)).toBeNull();
    }
    expect(clerkServer.verifyToken).not.toHaveBeenCalled();
    expect(clerkServer.getSession).not.toHaveBeenCalled();
  });

  it('with a listed origin, Clerk checks the token for exactly that list, then the session', async () => {
    vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_placeholder');
    try {
      expect(await liveClerk().verifySessionToken(TOKEN, { authorizedParties: [' quart-auth://app ', ''] })).toEqual({
        userId: 'user_sara',
      });
      expect(clerkServer.verifyToken).toHaveBeenCalledWith(TOKEN, {
        secretKey: 'sk_test_placeholder',
        authorizedParties: ['quart-auth://app'],
      });
      expect(clerkServer.getSession).toHaveBeenCalledWith('sess_1');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a token Clerk refuses, or whose session has ended or is someone else’s, is null', async () => {
    const parties = { authorizedParties: ['quart-auth://app'] };
    clerkServer.verifyToken.mockRejectedValueOnce(new Error('azp mismatch'));
    expect(await liveClerk().verifySessionToken(TOKEN, parties)).toBeNull();
    clerkServer.getSession.mockResolvedValueOnce({ status: 'ended', userId: 'user_sara' });
    expect(await liveClerk().verifySessionToken(TOKEN, parties)).toBeNull();
    clerkServer.getSession.mockResolvedValueOnce({ status: 'active', userId: 'user_other' });
    expect(await liveClerk().verifySessionToken(TOKEN, parties)).toBeNull();
    clerkServer.verifyToken.mockResolvedValueOnce({ sub: 'user_sara', sid: 'sess_1', sts: 'pending', azp: 'quart-auth://app' });
    expect(await liveClerk().verifySessionToken(TOKEN, parties)).toBeNull();
    clerkServer.getSession.mockRejectedValueOnce(Object.assign(new Error('not found'), { status: 404 }));
    expect(await liveClerk().verifySessionToken(TOKEN, parties)).toBeNull();
  });
});

describe('the live seam: findUserByEmail (superadmin:grant)', () => {
  it('asks the Backend API for the address, and maps the first user', async () => {
    expect(await liveClerk().findUserByEmail('nadia@quart.app')).toBeNull();
    expect(clerkServer.getUserList).toHaveBeenCalledWith({ emailAddress: ['nadia@quart.app'], limit: 1 });
    clerkServer.getUserList.mockResolvedValueOnce({
      data: [
        {
          id: 'user_nadia',
          firstName: 'Nadia',
          lastName: 'Ben Salah',
          primaryEmailAddress: { emailAddress: 'nadia@quart.app', verification: { status: 'verified' } },
          totpEnabled: false,
          unsafeMetadata: {},
        },
      ],
      totalCount: 1,
    });
    expect(await liveClerk().findUserByEmail('nadia@quart.app')).toEqual({
      id: 'user_nadia',
      primaryEmail: 'nadia@quart.app',
      emailVerified: true,
      name: 'Nadia Ben Salah',
      totpEnabled: false,
      unsafeMetadata: {},
    });
  });
});
