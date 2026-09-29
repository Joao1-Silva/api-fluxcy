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
    qm_liq_2 DECIMAL(14,4) NULL DEFAULT NULL,
    qm_gas DECIMAL(14,4) NULL DEFAULT NULL,
    total_liq DECIMAL(14,4) NULL DEFAULT NULL,
    total_liq_2 DECIMAL(14,4) NULL DEFAULT NULL,
    total_gas DECIMAL(14,4) NULL DEFAULT NULL,
    densidad_liq DECIMAL(14,4) NULL DEFAULT NULL,
    densidad_liq_2 DECIMAL(14,4) NULL DEFAULT NULL,
    densidad_gas DECIMAL(14,4) NULL DEFAULT NULL,
    densidad_lab DECIMAL(14,4) NULL DEFAULT NULL,
    temp_liq DECIMAL(14,4) NULL DEFAULT NULL,
    temp_liq_2 DECIMAL(14,4) NULL DEFAULT NULL,
    temp_gas DECIMAL(14,4) NULL DEFAULT NULL,
    mA_pres_f_liq DECIMAL(14,4) NULL DEFAULT NULL,
    pres_f_liq DECIMAL(14,4) NULL DEFAULT NULL,
    mA_pres_f_gas DECIMAL(14,4) NULL DEFAULT NULL,
    pres_f_gas DECIMAL(14,4) NULL DEFAULT NULL,
    driv_gain_liq DECIMAL(14,4) NULL DEFAULT NULL,
    driv_gain_liq_2 DECIMAL(14,4) NULL DEFAULT NULL,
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
    inv_liq_2 DECIMAL(14,4) NULL DEFAULT NULL,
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

CREATE TABLE IF NOT EXISTS usuarios (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(80) NOT NULL,
    email VARCHAR(254) NULL,
    contact_number VARCHAR(30) NULL,
    password_hash VARCHAR(255) NOT NULL,
    display_name VARCHAR(120) NOT NULL,
    role ENUM('superadmin', 'supervisor', 'welltech') NOT NULL DEFAULT 'supervisor',
    api_profile ENUM('DEFAULT', 'WELLTECH') NOT NULL DEFAULT 'DEFAULT',
    allowed_equipo_ids JSON NOT NULL,
    default_equipo_id INT NOT NULL DEFAULT 1,
    password_change_required BOOLEAN NOT NULL DEFAULT TRUE,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    password_changed_at TIMESTAMP NULL DEFAULT NULL,
    last_login_at TIMESTAMP NULL DEFAULT NULL,

    UNIQUE KEY uq_usuarios_username (username),
    UNIQUE KEY uq_usuarios_email (email),
    INDEX idx_usuarios_active (active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Usuarios autorizados para FluxControl';

-- INSERT IGNORE evita restablecer claves que ya hayan sido cambiadas.
INSERT IGNORE INTO usuarios
    (username, email, contact_number, password_hash, display_name, role, api_profile,
     allowed_equipo_ids, default_equipo_id, password_change_required, active)
VALUES
    ('ramong', NULL, NULL, '$2b$12$OTCsxzrjmHNZtK8lsT2c.uK7L1nGKOKaKIjEKM2L8n16UNHUisFzm',
     'ramong', 'superadmin', 'DEFAULT', JSON_ARRAY(1, 2, 3), 1, TRUE, TRUE),
    ('shoaojs', NULL, NULL, '$2b$12$DLTL/U1M3Gfbx7nP3sf55eUJkQLgkbYGEebFblnwq4MNHlF6AQLTq',
     'shoaojs', 'superadmin', 'DEFAULT', JSON_ARRAY(1, 2, 3), 1, TRUE, TRUE),
    ('supv', NULL, NULL, '$2b$12$CwssjiZuyGbow0o2VkiXsu3sRAbOYRGS85bgk.c89PjhhHjWmzEl6',
     'Supervisor Sermaca', 'supervisor', 'DEFAULT', JSON_ARRAY(1, 3), 1, TRUE, TRUE);
