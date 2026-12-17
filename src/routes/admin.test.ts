import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

// mockConfig must be hoisted so the vi.mock factory can reference it.
const mockConfig = vi.hoisted(() => ({
  ADMIN_API_KEY: undefined as string | undefined,
  NODE_ENV: 'test' as const,
}));

vi.mock('../config.js', () => ({
  config: mockConfig,
}));

vi.mock('../db/client.js', () => {
  const createDefaultChain = () => {
    const chain: Record<string, ReturnType<typeof vi.fn>> = {};
    chain.select = vi.fn(() => chain);
    chain.from = vi.fn(() => chain);
    chain.where = vi.fn(() => chain);
    chain.orderBy = vi.fn(() => chain);
    chain.limit = vi.fn(() => chain);
    chain.offset = vi.fn(() => chain);
    return chain;
  };

  const chain = createDefaultChain();
  return {
    db: {
      select: chain.select,
      from: chain.from,
      where: chain.where,
      orderBy: chain.orderBy,
      limit: chain.limit,
      offset: chain.offset,
    },
  };
});

vi.mock('../services/resourceService.js', () => ({
  adminDelistResource: vi.fn(),
  listVerificationReviewQueue: vi.fn(async () => [{ id: 'r1' }]),
  resolveVerificationReview: vi.fn(async (id: string) =>
    id === 'delisted'
      ? { ok: false, error: 'delisted' }
      : { ok: true, id, status: 'verified' },
  ),
}));

vi.mock('../lib/logger.js', () => {
  const noopLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return {
    logger: noopLogger,
    rootLogger: noopLogger,
    getLogger: () => noopLogger,
  };
});

import adminRouter from './admin.js';
import { db } from '../db/client.js';
import * as resourceService from '../services/resourceService.js';

type HttpError = Error & { status?: number };

function buildApp() {
  const app = express();
  app.use(express.json());
  // Real app mounts adminRouter directly (no prefix) — routes include /admin/* prefix.
  app.use(adminRouter);
  // Mirror src/middleware/errorHandler.ts: map AppError to status code.
  app.use((err: HttpError, _req: Request, res: Response, _next: NextFunction) => {
    const status = typeof err?.status === 'number' ? err.status : 500;
    res.status(status).json({ error: err?.message ?? 'Internal Server Error' });
  });
  return app;
}

function mockPaginatedSelect(rows: unknown[]) {
  const offsetMock = vi.fn().mockResolvedValue(rows);
  const limitMock = vi.fn().mockReturnValue({ offset: offsetMock });
  const orderByMock = vi.fn().mockReturnValue({ limit: limitMock });
  const whereMock = vi.fn().mockReturnValue({ orderBy: orderByMock });
  const fromMock = vi.fn().mockReturnValue({ where: whereMock });
  vi.mocked(db.select).mockReturnValue({ from: fromMock } as never);
  return { offsetMock, limitMock, orderByMock, whereMock, fromMock };
}

describe('admin routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.ADMIN_API_KEY = undefined;
  });

  describe('auth check', () => {
    it('returns 401 when X-Admin-Key header is missing', async () => {
      mockConfig.ADMIN_API_KEY = 'secret-key';
      const res = await request(buildApp()).get('/admin/stats');
      expect(res.status).toBe(401);
    });

    it('returns 401 when X-Admin-Key is wrong', async () => {
      mockConfig.ADMIN_API_KEY = 'secret-key';
      const res = await request(buildApp())
        .get('/admin/stats')
        .set('X-Admin-Key', 'wrong-key');
      expect(res.status).toBe(401);
    });

    it('returns 401 when ADMIN_API_KEY is unset', async () => {
      mockConfig.ADMIN_API_KEY = undefined;
      const res = await request(buildApp())
        .get('/admin/stats')
        .set('X-Admin-Key', 'anything');
      expect(res.status).toBe(401);
    });
  });

  describe('GET /admin/stats', () => {
    it('returns counts from the db plus uptime and timestamp', async () => {
      mockConfig.ADMIN_API_KEY = 'secret-key';

      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn().mockResolvedValue([{ count: 7 }]),
      }) as never);

      const res = await request(buildApp())
        .get('/admin/stats')
        .set('X-Admin-Key', 'secret-key');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        uptime: expect.any(Number),
        timestamp: expect.any(String),
      });
    });

    it('maps downstream errors with numeric status codes', async () => {
      mockConfig.ADMIN_API_KEY = 'secret-key';

      const upstreamErr: HttpError = Object.assign(new Error('Upstream unavailable'), {
        status: 503,
      });
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn().mockRejectedValue(upstreamErr),
      }) as never);

      const res = await request(buildApp())
        .get('/admin/stats')
        .set('X-Admin-Key', 'secret-key');

      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'Upstream unavailable' });
    });
  });

  describe('POST /admin/delist/:id', () => {
    it('returns success when adminDelistResource resolves', async () => {
      mockConfig.ADMIN_API_KEY = 'secret-key';
      vi.mocked(resourceService.adminDelistResource).mockResolvedValue({
        id: 'res-1',
        delisted: true,
      } as never);

      const res = await request(buildApp())
        .post('/admin/delist/res-1')
        .set('X-Admin-Key', 'secret-key');

      expect(res.status).toBe(200);
      // The actor is a digest of the admin key, never the raw key (#50).
      expect(resourceService.adminDelistResource).toHaveBeenCalledWith(
        'res-1',
        expect.objectContaining({ actor: expect.stringMatching(/^admin:[0-9a-f]{12}$/) }),
      );
    });

    it('passes reason from request body to adminDelistResource', async () => {
      mockConfig.ADMIN_API_KEY = 'secret-key';
      vi.mocked(resourceService.adminDelistResource).mockResolvedValue({
        id: 'res-2',
      } as never);

      await request(buildApp())
        .post('/admin/delist/res-2')
        .set('X-Admin-Key', 'secret-key')
        .send({ reason: 'copyright violation' });

      expect(resourceService.adminDelistResource).toHaveBeenCalledWith(
        'res-2',
        expect.objectContaining({ reason: 'copyright violation' }),
      );
    });

    it('returns 404 when adminDelistResource resolves null', async () => {
      mockConfig.ADMIN_API_KEY = 'secret-key';
      vi.mocked(resourceService.adminDelistResource).mockResolvedValue(null as never);

      const res = await request(buildApp())
        .post('/admin/delist/missing')
        .set('X-Admin-Key', 'secret-key');

      expect(res.status).toBe(404);
    });
  });

  describe('GET /admin/audit', () => {
    it('returns paginated entries', async () => {
      mockConfig.ADMIN_API_KEY = 'secret-key';
      const now = new Date().toISOString();
      const entries = [
        { id: 'a1', action: 'delist', createdAt: now },
        { id: 'a2', action: 'delist', createdAt: now },
      ];
      mockPaginatedSelect(entries);

      const res = await request(buildApp())
        .get('/admin/audit')
        .set('X-Admin-Key', 'secret-key');

      expect(res.status).toBe(200);
      expect(res.body.entries).toEqual(entries);
      expect(res.body).toHaveProperty('page');
      expect(res.body).toHaveProperty('limit');
    });

    it('clamps limit to [1,200] and page to >=1', async () => {
      mockConfig.ADMIN_API_KEY = 'secret-key';
      const app = buildApp();

      const chain1 = mockPaginatedSelect([]);
      await request(app)
        .get('/admin/audit?limit=9999&page=0')
        .set('X-Admin-Key', 'secret-key');
      expect(chain1.limitMock).toHaveBeenLastCalledWith(200);
      expect(chain1.offsetMock).toHaveBeenLastCalledWith(0);

      const chain2 = mockPaginatedSelect([]);
      await request(app)
        .get('/admin/audit?limit=1&page=3')
        .set('X-Admin-Key', 'secret-key');
      expect(chain2.limitMock).toHaveBeenLastCalledWith(1);
      expect(chain2.offsetMock).toHaveBeenLastCalledWith(2);
    });
  });

  describe('GET /admin/payments/exceptions', () => {
    const paidAt = new Date(Date.now() - 2 * 3600_000).toISOString();
    const entry = {
      id: 'p1',
      resourceId: 'r1',
      payer: 'GPAYER',
      recipient: 'GRECIP',
      amount: '1.00',
      status: 'pending',
      deliveryStatus: 'undelivered',
      paidAt,
    };
    const summary = {
      total: 3,
      pending: 2,
      settled: 0,
      failed: 1,
      delivered: 2,
      undelivered: 1,
      under1h: 0,
      from1hTo24h: 3,
      from1dTo7d: 0,
      over7d: 0,
      oldestPaidAt: paidAt,
    };

    function setup(entries: unknown[], summaryRows: unknown[]) {
      const limitMock = vi.fn().mockResolvedValue(entries);
      const orderByMock = vi.fn().mockReturnValue({ limit: limitMock });
      const entriesWhere = vi.fn().mockReturnValue({ orderBy: orderByMock });
      const summaryWhere = vi.fn().mockResolvedValue(summaryRows);
      vi.mocked(db.select)
        .mockReset()
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: entriesWhere }) } as never)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: summaryWhere }) } as never);
      return { limitMock, entriesWhere, summaryWhere };
    }

    beforeEach(() => {
      mockConfig.ADMIN_API_KEY = 'secret-key';
    });

    it('requires the admin key', async () => {
      const res = await request(buildApp()).get('/admin/payments/exceptions');
      expect(res.status).toBe(401);
    });

    it('returns bounded entries with ages and whole-set summary counts', async () => {
      const { limitMock } = setup([entry], [summary]);
      const res = await request(buildApp())
        .get(
          '/admin/payments/exceptions?settlement=pending,failed&delivery=undelivered&minAgeMinutes=60&limit=1',
        )
        .set('X-Admin-Key', 'secret-key');

      expect(res.status).toBe(200);
      expect(limitMock).toHaveBeenCalledWith(1);
      expect(res.body.filters).toEqual({
        settlement: ['pending', 'failed'],
        delivery: ['undelivered'],
        minAgeMinutes: 60,
        defaultExceptionSet: false,
      });
      expect(res.body.truncated).toBe(true);
      expect(res.body.entries).toHaveLength(1);
      expect(res.body.entries[0].ageSeconds).toBeGreaterThanOrEqual(7200);
      expect(res.body.summary).toMatchObject({
        total: 3,
        bySettlement: { pending: 2, settled: 0, failed: 1 },
        byDelivery: { delivered: 2, undelivered: 1 },
        byAge: { under1h: 0, from1hTo24h: 3, from1dTo7d: 0, over7d: 0 },
        oldestPaidAt: paidAt,
      });
      expect(res.body.summary.oldestAgeSeconds).toBeGreaterThanOrEqual(7200);
    });

    it('uses the default exception set and clamps limit to 200', async () => {
      const { limitMock } = setup([], [{ ...summary, total: 0, oldestPaidAt: null }]);
      const res = await request(buildApp())
        .get('/admin/payments/exceptions?limit=5000')
        .set('X-Admin-Key', 'secret-key');

      expect(res.status).toBe(200);
      expect(limitMock).toHaveBeenCalledWith(200);
      expect(res.body.filters.defaultExceptionSet).toBe(true);
      expect(res.body.truncated).toBe(false);
      expect(res.body.summary.oldestPaidAt).toBeNull();
      expect(res.body.summary.oldestAgeSeconds).toBeNull();
    });

    it.each([
      { qs: 'settlement=bogus', expectedStatus: 400 },
      { qs: 'delivery=lost', expectedStatus: 400 },
      { qs: 'settlement=', expectedStatus: 200 },
      { qs: 'minAgeMinutes=-5', expectedStatus: 400 },
      { qs: 'minAgeMinutes=abc', expectedStatus: 400 },
      { qs: 'minAgeMinutes=99999999', expectedStatus: 400 },
    ])('handles filter query "$qs" with status $expectedStatus', async ({ qs, expectedStatus }) => {
      setup([], [summary]);
      const res = await request(buildApp())
        .get(`/admin/payments/exceptions?${qs}`)
        .set('X-Admin-Key', 'secret-key');
      expect(res.status).toBe(expectedStatus);
    });
  });
});

describe('GET /admin/moderation-history (#228)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.ADMIN_API_KEY = 'secret-key';
  });

  it('requires the admin key', async () => {
    mockPaginatedSelect([]);
    const res = await request(buildApp()).get('/admin/moderation-history');
    expect(res.status).toBe(401);
  });

  it('rejects a wrong admin key', async () => {
    mockPaginatedSelect([]);
    const res = await request(buildApp())
      .get('/admin/moderation-history')
      .set('X-Admin-Key', 'wrong-key');
    expect(res.status).toBe(401);
  });

  it('returns immutable event details with pagination metadata', async () => {
    const createdAt = new Date().toISOString();
    const entries = [
      { id: 'e1', resourceId: 'r1', action: 'delist', actor: 'admin:abc', reason: 'x', createdAt },
    ];
    mockPaginatedSelect(entries);

    const res = await request(buildApp())
      .get('/admin/moderation-history')
      .set('X-Admin-Key', 'secret-key');

    expect(res.status).toBe(200);
    expect(res.body.entries).toEqual(entries);
    expect(res.body).toMatchObject({ page: 1, limit: 50 });
    expect(res.body).toHaveProperty('hasMore');
  });

  it('applies resource, actor and time filters', async () => {
    const { whereMock } = mockPaginatedSelect([]);
    const from = '2024-01-01T00:00:00.000Z';
    const to = '2024-02-01T00:00:00.000Z';

    const res = await request(buildApp())
      .get('/admin/moderation-history')
      .query({ resourceId: 'r1', actor: 'admin:abc', from, to })
      .set('X-Admin-Key', 'secret-key');

    expect(res.status).toBe(200);
    expect(whereMock).toHaveBeenCalledTimes(1);
    expect(res.body.filters).toMatchObject({
      resourceId: 'r1',
      actor: 'admin:abc',
      from,
      to,
    });
  });

  it('clamps limit to [1,200] and page to >=1 using lookahead row', async () => {
    const app = buildApp();

    const chain1 = mockPaginatedSelect([]);
    await request(app)
      .get('/admin/moderation-history?limit=9999&page=0')
      .set('X-Admin-Key', 'secret-key');
    expect(chain1.limitMock).toHaveBeenLastCalledWith(201);
    expect(chain1.offsetMock).toHaveBeenLastCalledWith(0);

    const chain2 = mockPaginatedSelect([]);
    await request(app)
      .get('/admin/moderation-history?limit=1&page=3')
      .set('X-Admin-Key', 'secret-key');
    expect(chain2.limitMock).toHaveBeenLastCalledWith(2);
    expect(chain2.offsetMock).toHaveBeenLastCalledWith(2);
  });

  it.each(['from=not-a-date', 'to=not-a-date', 'limit=abc', 'page=abc'])(
    'rejects invalid query %s',
    async (qs) => {
      mockPaginatedSelect([]);
      const res = await request(buildApp())
        .get(`/admin/moderation-history?${qs}`)
        .set('X-Admin-Key', 'secret-key');
      expect(res.status).toBe(400);
    },
  );
});

describe('verification review workflow (#188)', () => {
  beforeEach(() => {
    mockConfig.ADMIN_API_KEY = 'k';
  });

  it('requires the admin key', async () => {
    const res = await request(buildApp()).get('/admin/verification-reviews');
    expect(res.status).toBe(401);
  });

  it('lists the queue', async () => {
    const res = await request(buildApp())
      .get('/admin/verification-reviews')
      .set('x-admin-key', 'k');
    expect(res.status).toBe(200);
    expect(res.body.entries).toEqual([{ id: 'r1' }]);
  });

  it.each([
    { payload: { decision: 'approve' }, label: 'missing reason' },
    { payload: { decision: 'approve', reason: '   ' }, label: 'blank reason' },
    { payload: { decision: 'invalid_decision', reason: 'ok' }, label: 'invalid decision' },
  ])('rejects invalid resolve body ($label)', async ({ payload }) => {
    const res = await request(buildApp())
      .post('/admin/verification-reviews/r1/resolve')
      .set('x-admin-key', 'k')
      .send(payload);
    expect(res.status).toBe(400);
  });

  it('resolves, and refuses admin-delisted resources', async () => {
    const ok = await request(buildApp())
      .post('/admin/verification-reviews/r1/resolve')
      .set('x-admin-key', 'k')
      .send({ decision: 'approve', reason: 'looks fine' });
    expect(ok.status).toBe(200);

    const blocked = await request(buildApp())
      .post('/admin/verification-reviews/delisted/resolve')
      .set('x-admin-key', 'k')
      .send({ decision: 'approve', reason: 'x' });
    expect(blocked.status).toBe(403);
  });
});