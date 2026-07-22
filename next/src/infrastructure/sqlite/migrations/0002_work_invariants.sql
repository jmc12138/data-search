CREATE UNIQUE INDEX work_attempts_one_open_idx
  ON work_attempts(work_id)
  WHERE finished_at IS NULL;
