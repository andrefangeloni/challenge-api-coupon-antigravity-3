import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { openDatabase } from '../src/db';
import { CouponService } from '../src/coupon-service';

const FIXED_NOW = new Date('2026-12-24T12:00:00.000Z');

describe('Coupons REST API', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cupons-api-test-'));
    dbPath = join(tempDir, 'test.sqlite');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function createTestApp(now: () => Date = () => FIXED_NOW) {
    const app = buildApp({ dbPath, now });
    await app.ready();
    return app;
  }

  async function createCoupon(
    app: ReturnType<typeof buildApp>,
    overrides: Partial<{
      code: string;
      type: 'percentage' | 'fixed';
      value: number;
      expiresAt: string;
      maxUses: number;
      maxUsesPerUser: number;
    }> = {},
  ) {
    return app.inject({
      method: 'POST',
      url: '/coupons',
      payload: {
        code: 'save10',
        type: 'percentage',
        value: 10,
        expiresAt: '2027-01-31T23:59:59.000Z',
        maxUses: 5,
        maxUsesPerUser: 2,
        ...overrides,
      },
    });
  }

  it('cria, normaliza código, lista e consulta cupom por código', async () => {
    const app = await createTestApp();
    try {
      const created = await createCoupon(app, { code: '  natal20  ', value: 20 });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({
        code: 'NATAL20',
        type: 'percentage',
        value: 20,
        maxUses: 5,
        maxUsesPerUser: 2,
        usedCount: 0,
        remainingUses: 5,
      });

      const dup = await createCoupon(app, { code: 'NATAL20', value: 15 });
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error).toBe('COUPON_ALREADY_EXISTS');

      const found = await app.inject({ method: 'GET', url: '/coupons/natal20' });
      expect(found.statusCode).toBe(200);
      expect(found.json().code).toBe('NATAL20');

      const list = await app.inject({ method: 'GET', url: '/coupons' });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('valida dados inválidos na criação de cupom', async () => {
    const app = await createTestApp();
    try {
      const pctOver100 = await createCoupon(app, { code: 'BIG', type: 'percentage', value: 101 });
      expect(pctOver100.statusCode).toBe(400);

      const userOverTotal = await createCoupon(app, {
        code: 'BADLIMIT',
        maxUses: 2,
        maxUsesPerUser: 3,
      });
      expect(userOverTotal.statusCode).toBe(400);

      const negativeVal = await createCoupon(app, { code: 'NEG', type: 'fixed', value: -10 });
      expect(negativeVal.statusCode).toBe(400);

      const badDate = await createCoupon(app, { code: 'BADDATE', expiresAt: 'not-a-date' });
      expect(badDate.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('resgata cupom percentual e cupom fixo corretamente', async () => {
    const app = await createTestApp();
    try {
      await createCoupon(app, { code: 'PCT15', type: 'percentage', value: 15 });
      await createCoupon(app, { code: 'FIX25', type: 'fixed', value: 25.5 });

      const r1 = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-1',
          userId: 'user-1',
          orderAmount: 200,
          couponCodes: ['pct15'],
        },
      });
      expect(r1.statusCode).toBe(200);
      expect(r1.json()).toMatchObject({
        orderAmount: 200,
        totalDiscount: 30,
        finalAmount: 170,
      });

      const r2 = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-2',
          userId: 'user-1',
          orderAmount: 100,
          couponCodes: ['FIX25'],
        },
      });
      expect(r2.statusCode).toBe(200);
      expect(r2.json()).toMatchObject({
        orderAmount: 100,
        totalDiscount: 25.5,
        finalAmount: 74.5,
      });
    } finally {
      await app.close();
    }
  });

  it('rejeita cupom expirado (incluindo exatamente na data de expiração)', async () => {
    const app = await createTestApp();
    try {
      await createCoupon(app, {
        code: 'EXPIRED',
        expiresAt: '2026-12-24T11:59:59.000Z',
      });
      await createCoupon(app, {
        code: 'EXACT',
        expiresAt: FIXED_NOW.toISOString(),
      });

      const r1 = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-exp',
          userId: 'user-1',
          orderAmount: 100,
          couponCodes: ['EXPIRED'],
        },
      });
      expect(r1.statusCode).toBe(422);
      expect(r1.json().error).toBe('COUPON_EXPIRED');

      const r2 = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-exact',
          userId: 'user-1',
          orderAmount: 100,
          couponCodes: ['EXACT'],
        },
      });
      expect(r2.statusCode).toBe(422);
      expect(r2.json().error).toBe('COUPON_EXPIRED');
    } finally {
      await app.close();
    }
  });

  it('aplica limite total de usos e limite por usuário', async () => {
    const app = await createTestApp();
    try {
      await createCoupon(app, {
        code: 'LIMIT3',
        type: 'fixed',
        value: 10,
        maxUses: 3,
        maxUsesPerUser: 2,
      });

      // Usuário 1 usa 2 vezes (OK)
      for (const orderId of ['o1', 'o2']) {
        const res = await app.inject({
          method: 'POST',
          url: '/coupons/redeem',
          payload: { orderId, userId: 'u1', orderAmount: 50, couponCodes: ['LIMIT3'] },
        });
        expect(res.statusCode).toBe(200);
      }

      // 3ª tentativa do usuário 1 falha por limite por usuário
      const userLimitRes = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: { orderId: 'o3', userId: 'u1', orderAmount: 50, couponCodes: ['LIMIT3'] },
      });
      expect(userLimitRes.statusCode).toBe(409);
      expect(userLimitRes.json().error).toBe('COUPON_USER_LIMIT_REACHED');

      // Usuário 2 consome o 3º e último uso total (OK)
      const u2Ok = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: { orderId: 'o4', userId: 'u2', orderAmount: 50, couponCodes: ['LIMIT3'] },
      });
      expect(u2Ok.statusCode).toBe(200);

      // Usuário 3 falha por limite total esgotado
      const totalLimitRes = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: { orderId: 'o5', userId: 'u3', orderAmount: 50, couponCodes: ['LIMIT3'] },
      });
      expect(totalLimitRes.statusCode).toBe(409);
      expect(totalLimitRes.json().error).toBe('COUPON_USAGE_LIMIT_REACHED');
    } finally {
      await app.close();
    }
  });

  it('impede combinar dois cupons percentuais na mesma chamada ou em chamadas separadas no mesmo pedido', async () => {
    const app = await createTestApp();
    try {
      await createCoupon(app, { code: 'PCT10', type: 'percentage', value: 10 });
      await createCoupon(app, { code: 'PCT20', type: 'percentage', value: 20 });

      // Mesma requisição
      const combined = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-combo-1',
          userId: 'u1',
          orderAmount: 100,
          couponCodes: ['PCT10', 'PCT20'],
        },
      });
      expect(combined.statusCode).toBe(409);
      expect(combined.json().error).toBe('PERCENTAGE_COUPON_COMBINATION_NOT_ALLOWED');

      // Confirma rollback atômico: nenhum cupom foi consumido
      const pct10After = await app.inject({ method: 'GET', url: '/coupons/PCT10' });
      const pct20After = await app.inject({ method: 'GET', url: '/coupons/PCT20' });
      expect(pct10After.json().usedCount).toBe(0);
      expect(pct20After.json().usedCount).toBe(0);

      // Chamadas separadas para o mesmo orderId
      const first = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-combo-2',
          userId: 'u1',
          orderAmount: 100,
          couponCodes: ['PCT10'],
        },
      });
      expect(first.statusCode).toBe(200);

      const second = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-combo-2',
          userId: 'u1',
          orderAmount: 100,
          couponCodes: ['PCT20'],
        },
      });
      expect(second.statusCode).toBe(409);
      expect(second.json().error).toBe('PERCENTAGE_COUPON_COMBINATION_NOT_ALLOWED');
    } finally {
      await app.close();
    }
  });

  it('permite combinar cupom percentual com cupons fixos e aplica percentual primeiro', async () => {
    const app = await createTestApp();
    try {
      await createCoupon(app, { code: 'PCT10', type: 'percentage', value: 10 });
      await createCoupon(app, { code: 'FIX15', type: 'fixed', value: 15 });
      await createCoupon(app, { code: 'FIX5', type: 'fixed', value: 5 });

      const res = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-mix',
          userId: 'u1',
          orderAmount: 100,
          couponCodes: ['FIX15', 'PCT10', 'FIX5'],
        },
      });

      expect(res.statusCode).toBe(200);
      // 10% de 100 = 10 -> resta 90; menos 15 -> 75; menos 5 -> 70
      expect(res.json()).toMatchObject({
        orderAmount: 100,
        totalDiscount: 30,
        finalAmount: 70,
      });
    } finally {
      await app.close();
    }
  });

  it('nunca deixa o total negativo quando o desconto excede o valor do pedido', async () => {
    const app = await createTestApp();
    try {
      await createCoupon(app, { code: 'BIGFIX', type: 'fixed', value: 250 });
      await createCoupon(app, { code: 'PCT50', type: 'percentage', value: 50 });

      const single = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-neg-1',
          userId: 'u1',
          orderAmount: 80,
          couponCodes: ['BIGFIX'],
        },
      });
      expect(single.statusCode).toBe(200);
      expect(single.json()).toMatchObject({
        orderAmount: 80,
        totalDiscount: 80,
        finalAmount: 0,
      });

      const combo = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-neg-2',
          userId: 'u2',
          orderAmount: 100,
          couponCodes: ['PCT50', 'BIGFIX'],
        },
      });
      expect(combo.statusCode).toBe(200);
      // 50% de 100 = 50 -> resta 50; BIGFIX (250) limitado a 50 -> final 0
      expect(combo.json()).toMatchObject({
        orderAmount: 100,
        totalDiscount: 100,
        finalAmount: 0,
      });
    } finally {
      await app.close();
    }
  });

  it('faz rollback atômico se um cupom da lista falhar e impede cupom duplicado', async () => {
    const app = await createTestApp();
    try {
      await createCoupon(app, { code: 'VALID', type: 'fixed', value: 10 });

      const dupInReq = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-dup',
          userId: 'u1',
          orderAmount: 100,
          couponCodes: ['VALID', 'valid'],
        },
      });
      expect(dupInReq.statusCode).toBe(400);
      expect(dupInReq.json().error).toBe('DUPLICATE_COUPON_IN_REQUEST');

      const partialFail = await app.inject({
        method: 'POST',
        url: '/coupons/redeem',
        payload: {
          orderId: 'order-partial',
          userId: 'u1',
          orderAmount: 100,
          couponCodes: ['VALID', 'DOESNOTEXIST'],
        },
      });
      expect(partialFail.statusCode).toBe(404);

      const coupon = await app.inject({ method: 'GET', url: '/coupons/VALID' });
      expect(coupon.json().usedCount).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('garante apenas 1 resgate em requisições simultâneas disputando o último uso disponível', async () => {
    const app = await createTestApp();
    try {
      await createCoupon(app, {
        code: 'LASTONE',
        type: 'fixed',
        value: 20,
        maxUses: 1,
        maxUsesPerUser: 1,
      });

      const attempts = Array.from({ length: 10 }, (_, idx) =>
        app.inject({
          method: 'POST',
          url: '/coupons/redeem',
          payload: {
            orderId: `order-race-${idx}`,
            userId: `user-race-${idx}`,
            orderAmount: 100,
            couponCodes: ['LASTONE'],
          },
        }),
      );

      const responses = await Promise.all(attempts);
      const ok = responses.filter((r) => r.statusCode === 200);
      const conflicts = responses.filter((r) => r.statusCode === 409);

      expect(ok).toHaveLength(1);
      expect(conflicts).toHaveLength(9);

      const coupon = await app.inject({ method: 'GET', url: '/coupons/LASTONE' });
      expect(coupon.json().usedCount).toBe(1);
      expect(coupon.json().remainingUses).toBe(0);

      const redemptions = await app.inject({
        method: 'GET',
        url: '/coupons/LASTONE/redemptions',
      });
      expect(redemptions.json()).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('garante segurança contra concorrência entre múltiplas conexões SQLite no mesmo arquivo', async () => {
    const setupDb = openDatabase(dbPath);
    const setupService = new CouponService(setupDb, () => FIXED_NOW);
    setupService.createCoupon({
      code: 'MULTICONN',
      type: 'fixed',
      value: 15,
      expiresAt: '2027-01-31T23:59:59.000Z',
      maxUses: 1,
      maxUsesPerUser: 1,
    });
    setupDb.close();

    const connections = Array.from({ length: 5 }, () => openDatabase(dbPath));
    try {
      const results = await Promise.allSettled(
        connections.map(async (conn, idx) => {
          const svc = new CouponService(conn, () => FIXED_NOW);
          return svc.redeemCoupons({
            orderId: `mc-order-${idx}`,
            userId: `mc-user-${idx}`,
            orderAmount: 100,
            couponCodes: ['MULTICONN'],
          });
        }),
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(4);
    } finally {
      for (const conn of connections) conn.close();
    }
  });

  it('persiste dados em SQLite após reiniciar a aplicação', async () => {
    const app1 = await createTestApp();
    await createCoupon(app1, { code: 'PERSIST', type: 'fixed', value: 12, maxUses: 2 });
    const redeemRes = await app1.inject({
      method: 'POST',
      url: '/coupons/redeem',
      payload: {
        orderId: 'p-order-1',
        userId: 'p-user-1',
        orderAmount: 50,
        couponCodes: ['PERSIST'],
      },
    });
    expect(redeemRes.statusCode).toBe(200);
    await app1.close();

    const app2 = await createTestApp();
    try {
      const coupon = await app2.inject({ method: 'GET', url: '/coupons/PERSIST' });
      expect(coupon.statusCode).toBe(200);
      expect(coupon.json().usedCount).toBe(1);
      expect(coupon.json().remainingUses).toBe(1);
    } finally {
      await app2.close();
    }
  });
});
