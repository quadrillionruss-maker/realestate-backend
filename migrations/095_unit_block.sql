-- ============================================================
-- UNITS: OPTIONAL BLOCK
--
-- Nigerian estates are laid out in blocks ("Block C, Unit 12"), and the
-- CSV import wizard (MW-1, POST /units/import) maps a "block" column. Free
-- text and optional: plenty of developments have no blocks at all, and the
-- ones that do name them every way imaginable (C, Block C, C-Wing).
-- unit_number stays the unit's identifier within its project; block is
-- descriptive, so it carries no index or uniqueness rule.
-- ============================================================

alter table re_units add column if not exists block text;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('095_unit_block.sql')
  on conflict (filename) do nothing;
