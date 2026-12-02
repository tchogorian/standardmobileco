-- Card checkout: the agreed price and the payment record (Stripe session or bank-transfer request).
ALTER TABLE offers ADD COLUMN agreed_amount REAL;
ALTER TABLE offers ADD COLUMN payment TEXT;
CREATE INDEX IF NOT EXISTS idx_offers_status ON offers (status);
