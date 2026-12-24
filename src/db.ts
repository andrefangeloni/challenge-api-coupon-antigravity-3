import Database from 'better-sqlite3';

export type DB = Database.Database;

export function openDatabase(dbPath: string): DB {
  const db = new Database(dbPath);

  // WAL melhora concorrência de leitura/escrita; busy_timeout evita SQLITE_BUSY imediato.
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  initSchema(db);
  return db;
}

export function initSchema(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coupons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK (type IN ('percentage', 'fixed')),
      value REAL NOT NULL CHECK (value > 0),
      expires_at TEXT NOT NULL,
      max_uses INTEGER NOT NULL CHECK (max_uses >= 1),
      max_uses_per_user INTEGER NOT NULL CHECK (max_uses_per_user >= 1),
      used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0 AND used_count <= max_uses),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS redemptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      coupon_id INTEGER NOT NULL,
      order_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      order_amount_cents INTEGER NOT NULL CHECK (order_amount_cents >= 0),
      discount_cents INTEGER NOT NULL CHECK (discount_cents >= 0),
      final_amount_cents INTEGER NOT NULL CHECK (final_amount_cents >= 0),
      redeemed_at TEXT NOT NULL,
      FOREIGN KEY (coupon_id) REFERENCES coupons(id) ON DELETE CASCADE,
      UNIQUE (order_id, coupon_id)
    );

    CREATE INDEX IF NOT EXISTS idx_redemptions_coupon_user
      ON redemptions (coupon_id, user_id);

    CREATE INDEX IF NOT EXISTS idx_redemptions_order
      ON redemptions (order_id);
  `);
}
