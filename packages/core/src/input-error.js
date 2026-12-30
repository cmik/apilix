'use strict';

/**
 * Represents a client input error that should map to HTTP 400.
 * Thrown for missing/invalid fields of a payload.
 */
class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

module.exports = { InputError };
