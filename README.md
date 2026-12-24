# Cupons API

API REST em **Node.js + TypeScript + Fastify + SQLite** (`better-sqlite3`) para gerenciamento e resgate de cupons de desconto.

## Regras implementadas

- Cupom possui: `code` (único, normalizado para maiúsculas), `type` (`percentage` ou `fixed`), `value`, `expiresAt`, `maxUses` e `maxUsesPerUser`.
- Não permite combinar dois ou mais cupons do tipo `percentage` no mesmo pedido (na mesma requisição ou em chamadas separadas para o mesmo `orderId`).
- Permite combinar 1 cupom `percentage` com cupons `fixed` (percentual aplicado primeiro).
- O desconto nunca deixa o total negativo (`finalAmount >= 0`).
- Resgates são atômicos e seguros contra concorrência usando **SQLite em modo WAL**, transação **`BEGIN IMMEDIATE`**, `UPDATE` condicional (`used_count < max_uses`) e restrição `CHECK (used_count <= max_uses)`.

## Como rodar

```bash
npm install
npm run dev
```

O servidor inicia em `http://localhost:3000` (configurável por `PORT`, `HOST` e `DB_PATH`).

### Build e produção

```bash
npm run build
npm start
```

### Testes e checagem de tipos

```bash
npm run typecheck
npm test
```

## Endpoints

- `GET /health` — status da API
- `POST /coupons` — cria cupom
- `GET /coupons` — lista cupons
- `GET /coupons/:code` — consulta cupom por código
- `GET /coupons/:code/redemptions` — lista resgates de um cupom
- `POST /coupons/redeem` — resgata um ou mais cupons para um pedido

### Exemplos

Criar cupom:

```bash
curl -X POST http://localhost:3000/coupons \
  -H "Content-Type: application/json" \
  -d '{
    "code": "NATAL10",
    "type": "percentage",
    "value": 10,
    "expiresAt": "2027-01-31T23:59:59.000Z",
    "maxUses": 100,
    "maxUsesPerUser": 1
  }'
```

Resgatar cupom:

```bash
curl -X POST http://localhost:3000/coupons/redeem \
  -H "Content-Type: application/json" \
  -d '{
    "orderId": "order-123",
    "userId": "user-456",
    "orderAmount": 200,
    "couponCodes": ["NATAL10"]
  }'
```
