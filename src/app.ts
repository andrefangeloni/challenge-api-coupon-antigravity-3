import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { CouponService } from './coupon-service';
import { openDatabase, type DB } from './db';
import { AppError } from './errors';
import { createCouponSchema, redeemCouponsSchema } from './schemas';

export interface BuildAppOptions {
  dbPath?: string;
  db?: DB;
  now?: () => Date;
  logger?: boolean;
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const ownsDb = !options.db;
  const db = options.db ?? openDatabase(options.dbPath ?? './data/coupons.sqlite');
  const service = new CouponService(db, options.now);

  const app = Fastify({ logger: options.logger ?? false });

  if (ownsDb) {
    app.addHook('onClose', async () => {
      db.close();
    });
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
      });
    }

    if (error instanceof ZodError) {
      return reply.status(400).send({
        error: 'VALIDATION_ERROR',
        message: 'Dados inválidos na requisição.',
        details: error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }

    app.log.error(error);
    return reply.status(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Erro interno do servidor.',
    });
  });

  app.get('/health', async () => ({ status: 'ok' }));

  app.post('/coupons', async (request, reply) => {
    const input = createCouponSchema.parse(request.body);
    const coupon = service.createCoupon(input);
    return reply.status(201).send(coupon);
  });

  app.get('/coupons', async () => {
    return service.listCoupons();
  });

  app.get<{ Params: { code: string } }>('/coupons/:code', async (request) => {
    return service.getCouponByCode(request.params.code);
  });

  app.get<{ Params: { code: string } }>(
    '/coupons/:code/redemptions',
    async (request) => {
      return service.listRedemptionsByCode(request.params.code);
    },
  );

  app.post('/coupons/redeem', async (request) => {
    const input = redeemCouponsSchema.parse(request.body);
    return service.redeemCoupons(input);
  });

  return app;
}
