ALTER TABLE audit_logs DROP CHECK audit_logs_chk_4,
  ADD CONSTRAINT audit_logs_target_type_check CHECK (target_type IN (
    'classes', 'users', 'school_members', 'google_groups', 'google_group_sync_runs',
    'booths', 'booth_cashiers', 'menus', 'charge_requests', 'payments',
    'credit_ledger_entries', 'bazaar_settings', 'admin_accounts', 'deposit_imports'
  ));
