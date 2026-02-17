-- MySQL schema for HMI Data API
CREATE DATABASE IF NOT EXISTS hmi_data CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE hmi_data;

CREATE TABLE IF NOT EXISTS mediciones (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    fecha_creacion TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    timestamp_hmi DATETIME NOT NULL COMMENT 'Timestamp enviado por HMI/Lua',
    equipo_id INT NOT NULL DEFAULT 0 COMMENT 'Identificador del equipo emisor',
    pozo VARCHAR(120) NOT NULL DEFAULT '' COMMENT 'Nombre o codigo del pozo',

    qm_liq DECIMAL(14,4) NULL DEFAULT NULL,
    qm_gas DECIMAL(14,4) NULL DEFAULT NULL,
    total_liq DECIMAL(14,4) NULL DEFAULT NULL,
    total_gas DECIMAL(14,4) NULL DEFAULT NULL,
    densidad_liq DECIMAL(14,4) NULL DEFAULT NULL,
    densidad_gas DECIMAL(14,4) NULL DEFAULT NULL,
    densidad_lab DECIMAL(14,4) NULL DEFAULT NULL,
    temp_liq DECIMAL(14,4) NULL DEFAULT NULL,
    temp_gas DECIMAL(14,4) NULL DEFAULT NULL,
    mA_pres_f_liq DECIMAL(14,4) NULL DEFAULT NULL,
    pres_f_liq DECIMAL(14,4) NULL DEFAULT NULL,
    mA_pres_f_gas DECIMAL(14,4) NULL DEFAULT NULL,
    pres_f_gas DECIMAL(14,4) NULL DEFAULT NULL,
    driv_gain_liq DECIMAL(14,4) NULL DEFAULT NULL,
    driv_gain_gas DECIMAL(14,4) NULL DEFAULT NULL,
    apr_valv DECIMAL(14,4) NULL DEFAULT NULL,
    sept_valv DECIMAL(14,4) NULL DEFAULT NULL,
    h2o_d DECIMAL(14,4) NULL DEFAULT NULL,
    h2o_f DECIMAL(14,4) NULL DEFAULT NULL,
    bsw_lab DECIMAL(14,4) NULL DEFAULT NULL,
    presion_cabezal DECIMAL(14,4) NULL DEFAULT NULL,
    presion_casing DECIMAL(14,4) NULL DEFAULT NULL,
    presion_linea DECIMAL(14,4) NULL DEFAULT NULL,
    presion_macolla DECIMAL(14,4) NULL DEFAULT NULL,
    inv_liq DECIMAL(14,4) NULL DEFAULT NULL,
    inv_gas DECIMAL(14,4) NULL DEFAULT NULL,
    ivo_liq_kg DECIMAL(14,4) NULL DEFAULT NULL,
    ivo_gas_kg DECIMAL(14,4) NULL DEFAULT NULL,
    diluente DECIMAL(14,4) NULL DEFAULT NULL,
    vdf_vel DECIMAL(14,4) NULL DEFAULT NULL,
    vdf_tor DECIMAL(14,4) NULL DEFAULT NULL,
    vdf_amp DECIMAL(14,4) NULL DEFAULT NULL,
    vdf_cons DECIMAL(14,4) NULL DEFAULT NULL,

    INDEX idx_mediciones_fecha_creacion (fecha_creacion),
    INDEX idx_mediciones_timestamp_hmi (timestamp_hmi),
    INDEX idx_mediciones_pozo (pozo),
    INDEX idx_mediciones_equipo_id (equipo_id),
    INDEX idx_mediciones_equipo_pozo_tiempo (equipo_id, pozo, timestamp_hmi)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Tabla de mediciones recibidas por la API desde HMI/Lua';
