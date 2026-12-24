import { z } from 'zod';

const normalizeCode = (value: string) => value.trim().toUpperCase();

export const createCouponSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(2, 'Código deve ter ao menos 2 caracteres')
      .max(64, 'Código deve ter no máximo 64 caracteres')
      .regex(/^[A-Za-z0-9_-]+$/, 'Código deve conter apenas letras, números, "-" ou "_"')
      .transform(normalizeCode),
    type: z.enum(['percentage', 'fixed']),
    value: z.number().finite().positive('Valor do desconto deve ser maior que zero'),
    expiresAt: z.string().refine((val) => !Number.isNaN(Date.parse(val)), {
      message: 'expiresAt deve ser uma data ISO 8601 válida',
    }),
    maxUses: z.number().int().min(1, 'maxUses deve ser no mínimo 1'),
    maxUsesPerUser: z.number().int().min(1, 'maxUsesPerUser deve ser no mínimo 1'),
  })
  .superRefine((data, ctx) => {
    if (data.type === 'percentage' && data.value > 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['value'],
        message: 'Cupom percentual não pode ser maior que 100',
      });
    }
    if (data.maxUsesPerUser > data.maxUses) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['maxUsesPerUser'],
        message: 'maxUsesPerUser não pode ser maior que maxUses',
      });
    }
  });

export const redeemCouponsSchema = z.object({
  orderId: z.string().trim().min(1, 'orderId é obrigatório').max(128),
  userId: z.string().trim().min(1, 'userId é obrigatório').max(128),
  orderAmount: z.number().finite().positive('orderAmount deve ser maior que zero'),
  couponCodes: z
    .array(
      z
        .string()
        .trim()
        .min(1, 'Código de cupom inválido')
        .transform(normalizeCode),
    )
    .min(1, 'Informe ao menos um código de cupom')
    .max(10, 'Máximo de 10 cupons por requisição'),
});

export type CreateCouponInput = z.infer<typeof createCouponSchema>;
export type RedeemCouponsInput = z.infer<typeof redeemCouponsSchema>;
