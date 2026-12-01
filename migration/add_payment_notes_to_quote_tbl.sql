-- Migration: Add payment_notes column to quote_tbl
ALTER TABLE quote_tbl
ADD COLUMN payment_notes TEXT NULL AFTER adminnotes;
