'use strict';

const fs   = require('fs');
const path = require('path');

/** Default application settings. */
const DEFAULTS = {
  autoScan:             false,
  trashBuffer:          true,
  lowDiskAlert:         true,
  lowDiskThresholdGB:   20,
  startWithWindows:     false,
  closeToTray:          true,
  weeklyReminder:       false,
  // renderer-facing keys
  notifications:        true,
  darkMode:             false,
  safeDelete:           true,
  whitelist:            [],
};

/**
 * Persist-to-disk settings manager.
 * Reads and writes a JSON file at `<appDataPath>/settings.json`.
 */
class Settings {
  /**
   * @param {string} appDataPath  Electron app.getPath('userData') or any writable directory.
   */
  constructor(appDataPath) {
    this._file = path.join(appDataPath, 'settings.json');
    this._data = this._load();
  }

  /** Load from disk, returning defaults merged with any saved values. */
  _load() {
    try {
      const raw  = fs.readFileSync(this._file, 'utf8');
      const saved = JSON.parse(raw);
      delete saved.restorePoint;
      delete saved.reportHistory;
      return Object.assign({}, DEFAULTS, saved);
    } catch {
      return Object.assign({}, DEFAULTS);
    }
  }

  /** Persist current state to disk. */
  _save() {
    try {
      const dir = path.dirname(this._file);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this._file, JSON.stringify(this._data, null, 2), 'utf8');
    } catch (err) {
      console.error('[settings] save error:', err.message);
    }
  }

  /**
   * Return all settings with defaults applied to any missing keys.
   * @returns {Object}
   */
  getAll() {
    return Object.assign({}, DEFAULTS, this._data);
  }

  /**
   * Get a single setting value.
   * @param {string} key
   * @returns {*}
   */
  get(key) {
    return key in this._data ? this._data[key] : DEFAULTS[key];
  }

  /**
   * Set a single setting value and save immediately.
   * @param {string} key
   * @param {*}      value
   */
  set(key, value) {
    this._data[key] = value;
    this._save();
  }
}

module.exports = Settings;
