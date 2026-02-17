-- Migration script for existing installations
-- Adds equipo_id to identify each device sending data

USE hmi_data;

ALTER TABLE mediciones
  ADD COLUMN IF NOT EXISTS equipo_id INT NOT NULL DEFAULT 0 COMMENT 'Identificador del equipo emisor';

-- Create index only if it does not exist
SET @idx_exists = (
  SELECT COUNT(*)
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'mediciones'
    AND index_name = 'idx_mediciones_equipo_id'
);

SET @create_idx_sql = IF(
  @idx_exists = 0,
  'CREATE INDEX idx_mediciones_equipo_id ON mediciones (equipo_id)',
  'SELECT ''idx_mediciones_equipo_id already exists'''
);

PREPARE stmt FROM @create_idx_sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

DESCRIBE mediciones;
