import type { DB } from './db';
import { AppError } from './errors';
import type { CreateCouponInput, RedeemCouponsInput } from './schemas';

export type CouponType = 'percentage' | 'fixed';

interface CouponRow {
  id: number;
  code: string;
  type: CouponType;
  value: number;
  expires_at: string;
  max_uses: number;
  max_uses_per_user: number;
  used_count: number;
  created_at: string;
}

interface RedemptionRow {
  id: number;
  coupon_id: number;
  order_id: string;
  user_id: string;
  order_amount_cents: number;
  discount_cents: number;
  final_amount_cents: number;
  redeemed_at: string;
}

export interface CouponDTO {
  id: number;
  code: string;
  type: CouponType;
  value: number;
  expiresAt: string;
  maxUses: number;
  maxUsesPerUser: number;
  usedCount: number;
  remainingUses: number;
  createdAt: string;
}

export interface RedemptionDTO {
  id: number;
  couponCode: string;
  couponType: CouponType;
  orderId: string;
  userId: string;
  orderAmount: number;
  discountApplied: number;
  finalAmount: number;
  redeemedAt: string;
}

export interface RedeemResult {
  orderId: string;
  userId: string;
  orderAmount: number;
  totalDiscount: number;
  finalAmount: number;
  appliedCoupons: Array<{
    code: string;
    type: CouponType;
    value: number;
    discountApplied: number;
  }>;
  redeemedAt: string;
}

const toCents = (amount: number): number => Math.round(amount * 100);
const fromCents = (cents: number): number => Number((cents / 100).toFixed(2));

function mapCoupon(row: CouponRow): CouponDTO {
  return {
    id: row.id,
    code: row.code,
    type: row.type,
    value: row.value,
    expiresAt: row.expires_at,
    maxUses: row.max_uses,
    maxUsesPerUser: row.max_uses_per_user,
    usedCount: row.used_count,
    remainingUses: Math.max(0, row.max_uses - row.used_count),
    createdAt: row.created_at,
  };
}

export class CouponService {
  private readonly db: DB;
  private readonly now: () => Date;

  constructor(db: DB, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  createCoupon(input: CreateCouponInput): CouponDTO {
    const normalizedExpiresAt = new Date(input.expiresAt).toISOString();
    const createdAt = this.now().toISOString();

    const insert = this.db.prepare(`
      INSERT INTO coupons (code, type, value, expires_at, max_uses, max_uses_per_user, used_count, created_at)
      VALUES (@code, @type, @value, @expiresAt, @maxUses, @maxUsesPerUser, 0, @createdAt)
    `);

    try {
      const info = insert.run({
        code: input.code,
        type: input.type,
        value: input.type === 'fixed' ? fromCents(toCents(input.value)) : input.value,
        expiresAt: normalizedExpiresAt,
        maxUses: input.maxUses,
        maxUsesPerUser: input.maxUsesPerUser,
        createdAt,
      });

      const created = this.db
        .prepare('SELECT * FROM coupons WHERE id = ?')
        .get(info.lastInsertRowid) as CouponRow;

      return mapCoupon(created);
    } catch (err: unknown) {
      if (
        err instanceof Error &&
        'code' in err &&
        (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE'
      ) {
        throw new AppError(409, 'COUPON_ALREADY_EXISTS', `Cupom "${input.code}" já existe.`);
      }
      throw err;
    }
  }

  listCoupons(): CouponDTO[] {
    const rows = this.db
      .prepare('SELECT * FROM coupons ORDER BY id DESC')
      .all() as CouponRow[];
    return rows.map(mapCoupon);
  }

  getCouponByCode(rawCode: string): CouponDTO {
    const code = rawCode.trim().toUpperCase();
    const row = this.db
      .prepare('SELECT * FROM coupons WHERE code = ?')
      .get(code) as CouponRow | undefined;

    if (!row) {
      throw new AppError(404, 'COUPON_NOT_FOUND', `Cupom "${code}" não encontrado.`);
    }

    return mapCoupon(row);
  }

  listRedemptionsByCode(rawCode: string): RedemptionDTO[] {
    const coupon = this.getCouponByCode(rawCode);
    const rows = this.db
      .prepare(`
        SELECT r.*, c.code AS coupon_code, c.type AS coupon_type
        FROM redemptions r
        INNER JOIN coupons c ON c.id = r.coupon_id
        WHERE r.coupon_id = ?
        ORDER BY r.id DESC
      `)
      .all(coupon.id) as Array<
      RedemptionRow & { coupon_code: string; coupon_type: CouponType }
    >;

    return rows.map((row) => ({
      id: row.id,
      couponCode: row.coupon_code,
      couponType: row.coupon_type,
      orderId: row.order_id,
      userId: row.user_id,
      orderAmount: fromCents(row.order_amount_cents),
      discountApplied: fromCents(row.discount_cents),
      finalAmount: fromCents(row.final_amount_cents),
      redeemedAt: row.redeemed_at,
    }));
  }

  redeemCoupons(input: RedeemCouponsInput): RedeemResult {
    const now = this.now();
    const nowIso = now.toISOString();
    const orderAmountCents = toCents(input.orderAmount);

    // Impede códigos duplicados na mesma chamada.
    const uniqueCodes = new Set(input.couponCodes);
    if (uniqueCodes.size !== input.couponCodes.length) {
      throw new AppError(
        400,
        'DUPLICATE_COUPON_IN_REQUEST',
        'Não é permitido informar o mesmo cupom mais de uma vez no mesmo pedido.',
      );
    }

    const selectCoupon = this.db.prepare('SELECT * FROM coupons WHERE code = ?');
    const selectUserUses = this.db.prepare(
      'SELECT COUNT(*) AS count FROM redemptions WHERE coupon_id = ? AND user_id = ?',
    );
    const selectExistingOrderCoupons = this.db.prepare(`
      SELECT c.id, c.code, c.type, r.discount_cents
      FROM redemptions r
      INNER JOIN coupons c ON c.id = r.coupon_id
      WHERE r.order_id = ?
    `);
    const incrementCouponUsage = this.db.prepare(`
      UPDATE coupons
      SET used_count = used_count + 1
      WHERE id = ? AND used_count < max_uses
    `);
    const insertRedemption = this.db.prepare(`
      INSERT INTO redemptions (
        coupon_id, order_id, user_id, order_amount_cents, discount_cents, final_amount_cents, redeemed_at
      )
      VALUES (
        @couponId, @orderId, @userId, @orderAmountCents, @discountCents, @finalAmountCents, @redeemedAt
      )
    `);

    // BEGIN IMMEDIATE adquire lock de escrita no início da transação,
    // serializando resgates concorrentes (inclusive entre múltiplas conexões/processos).
    const execute = this.db.transaction(() => {
      const existingOrderCoupons = selectExistingOrderCoupons.all(input.orderId) as Array<{
        id: number;
        code: string;
        type: CouponType;
        discount_cents: number;
      }>;

      const existingIds = new Set(existingOrderCoupons.map((c) => c.id));
      const existingHasPercentage = existingOrderCoupons.some(
        (c) => c.type === 'percentage',
      );
      const previouslyDiscountedCents = existingOrderCoupons.reduce(
        (acc, c) => acc + c.discount_cents,
        0,
      );

      const coupons: CouponRow[] = [];
      for (const code of input.couponCodes) {
        const coupon = selectCoupon.get(code) as CouponRow | undefined;
        if (!coupon) {
          throw new AppError(404, 'COUPON_NOT_FOUND', `Cupom "${code}" não encontrado.`);
        }

        if (Date.parse(coupon.expires_at) <= now.getTime()) {
          throw new AppError(422, 'COUPON_EXPIRED', `Cupom "${code}" está expirado.`);
        }

        if (existingIds.has(coupon.id)) {
          throw new AppError(
            409,
            'COUPON_ALREADY_APPLIED_TO_ORDER',
            `Cupom "${code}" já foi aplicado ao pedido "${input.orderId}".`,
          );
        }

        if (coupon.used_count >= coupon.max_uses) {
          throw new AppError(
            409,
            'COUPON_USAGE_LIMIT_REACHED',
            `Cupom "${code}" atingiu o limite total de usos.`,
          );
        }

        const { count: userUses } = selectUserUses.get(coupon.id, input.userId) as {
          count: number;
        };
        if (userUses >= coupon.max_uses_per_user) {
          throw new AppError(
            409,
            'COUPON_USER_LIMIT_REACHED',
            `Usuário "${input.userId}" atingiu o limite de usos do cupom "${code}".`,
          );
        }

        coupons.push(coupon);
      }

      const incomingPercentageCount = coupons.filter((c) => c.type === 'percentage').length;
      if (
        incomingPercentageCount > 1 ||
        (existingHasPercentage && incomingPercentageCount >= 1)
      ) {
        throw new AppError(
          409,
          'PERCENTAGE_COUPON_COMBINATION_NOT_ALLOWED',
          'Não é permitido combinar dois ou mais cupons do tipo percentual no mesmo pedido.',
        );
      }

      // Aplica primeiro o cupom percentual (se houver) e depois os fixos,
      // garantindo que o total nunca fique negativo.
      const orderedCoupons = [...coupons].sort((a, b) => {
        if (a.type === b.type) return 0;
        return a.type === 'percentage' ? -1 : 1;
      });

      let remainingCents = Math.max(0, orderAmountCents - previouslyDiscountedCents);
      let batchDiscountCents = 0;
      const appliedCoupons: RedeemResult['appliedCoupons'] = [];

      for (const coupon of orderedCoupons) {
        const updateInfo = incrementCouponUsage.run(coupon.id);
        if (updateInfo.changes !== 1) {
          throw new AppError(
            409,
            'COUPON_USAGE_LIMIT_REACHED',
            `Cupom "${coupon.code}" atingiu o limite total de usos.`,
          );
        }

        const rawDiscountCents =
          coupon.type === 'percentage'
            ? Math.round((remainingCents * coupon.value) / 100)
            : toCents(coupon.value);

        const appliedDiscountCents = Math.min(rawDiscountCents, remainingCents);
        remainingCents -= appliedDiscountCents;
        batchDiscountCents += appliedDiscountCents;

        insertRedemption.run({
          couponId: coupon.id,
          orderId: input.orderId,
          userId: input.userId,
          orderAmountCents,
          discountCents: appliedDiscountCents,
          finalAmountCents: remainingCents,
          redeemedAt: nowIso,
        });

        appliedCoupons.push({
          code: coupon.code,
          type: coupon.type,
          value: coupon.value,
          discountApplied: fromCents(appliedDiscountCents),
        });
      }

      return {
        orderId: input.orderId,
        userId: input.userId,
        orderAmount: fromCents(orderAmountCents),
        totalDiscount: fromCents(previouslyDiscountedCents + batchDiscountCents),
        finalAmount: fromCents(remainingCents),
        appliedCoupons,
        redeemedAt: nowIso,
      };
    });

    return execute.immediate();
  }
}
