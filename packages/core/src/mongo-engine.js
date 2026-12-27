/**
 * MongoDB Query Execution Engine
 * Handles connection management, collection discovery, and query execution
 */

// Loaded on first use (large driver).
const mongodb = () => require('mongodb');
const { parseExtendedJson } = require('./mongo-json');
const tlsUtils = require('./tls-utils');

class MongoEngine {
  constructor() {
    this.clients = new Map(); // connection URI -> MongoClient
    this.connecting = new Map(); // connection URI -> promise of its client
  }

  /**
   * Test a MongoDB connection
   * @param {string} connectionUri - MongoDB connection string
   * @returns {Promise<boolean>} true if connection succeeds
   */
  async testConnection(connectionUri) {
    const client = createClient(connectionUri, {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
    });

    try {
      await client.connect();
      await client.db('admin').command({ ping: 1 });
      return true;
    } catch (error) {
      return false;
    } finally {
      await client.close().catch(() => {});
    }
  }

  /**
   * Get or create a cached MongoDB client
   * @param {string} connectionUri - MongoDB connection string
   * @returns {Promise<MongoClient>}
   */
  async getClient(connectionUri) {
    if (this.clients.has(connectionUri)) return this.clients.get(connectionUri);
    // two calls at the same time share one connection: a second client could never be closed
    if (!this.connecting.has(connectionUri)) {
      const current = () => this.connecting.get(connectionUri) === pending;
      const pending = this.connect(connectionUri, current).finally(() => {
        if (current()) this.connecting.delete(connectionUri);
      });
      this.connecting.set(connectionUri, pending);
    }
    try {
      return await this.connecting.get(connectionUri);
    } catch (error) {
      if (error.abandoned) return this.getClient(connectionUri); // e.g. the trusted certificates changed meanwhile
      throw error;
    }
  }

  /** `current` tells whether the connection is still wanted: not once closeConnection or closeAll was called. */
  async connect(connectionUri, current) {
    const client = createClient(connectionUri, {
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
      maxPoolSize: 5,
    });

    try {
      await client.connect();
      if (current()) {
        this.clients.set(connectionUri, client);
        return client;
      }
    } catch (error) {
      await client.close().catch(() => {});
      throw Object.assign(new Error(`Failed to connect to MongoDB: ${error.message}`), { abandoned: !current() });
    }
    await client.close().catch(() => {});
    throw Object.assign(new Error('The MongoDB connection was closed'), { abandoned: true });
  }

  /**
   * List all collections in a database
   * @param {string} connectionUri - MongoDB connection string
   * @param {string} database - Database name
   * @returns {Promise<Array>} Array of collection names with metadata
   */
  async listCollections(connectionUri, database) {
    const client = await this.getClient(connectionUri);

    try {
      const db = client.db(database);
      const collections = await db.listCollections().toArray();

      // Fetch additional metadata for each collection
      const result = await Promise.all(
        collections.map(async (col) => {
          try {
            // one document per shard
            const shards = await db.collection(col.name).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
            const sum = (key) => shards.reduce((total, { storageStats: s }) => total + (Number(s[key]) || 0), 0);
            const count = sum('count');
            const size = sum('size');
            return {
              name: col.name,
              count,
              avgSize: count ? Math.round(size / count) : 0,
              totalSize: size,
            };
          } catch {
            // If stats fail, return basic info
            return {
              name: col.name,
              count: 0,
            };
          }
        })
      );

      return result.sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      throw new Error(`Failed to list collections: ${error.message}`);
    }
  }

  /**
   * Execute a MongoDB query (find operation)
   * @param {string} connectionUri - MongoDB connection string
   * @param {string} database - Database name
   * @param {string} collection - Collection name
   * @param {string} query - MongoDB filter as JSON string
   * @param {number} limit - Result limit (default 100)
   * @returns {Promise<Object>} Query result
   */
  async executeQuery(connectionUri, database, collection, query, limit = 100) {
    const client = await this.getClient(connectionUri);
    const startTime = Date.now();

    try {
      // Parse the query filter
      let filter = {};
      if (query && query.trim()) {
        try {
          filter = parseExtendedJson(query);
        } catch (e) {
          return {
            success: false,
            error: `Invalid query JSON: ${e.message}`,
            executionTime: Date.now() - startTime,
          };
        }
      }

      const db = client.db(database);
      const coll = db.collection(collection);

      // Execute the find query with limit
      const results = await coll
        .find(filter)
        .limit(Math.min(limit, 1000))
        .toArray();

      // Get the total count without limit for reference
      const count = await coll.countDocuments(filter);

      return {
        success: true,
        data: results,
        documentCount: results.length,
        totalMatching: count,
        executionTime: Date.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error.message,
        executionTime: Date.now() - startTime,
      };
    }
  }

  /**
   * Execute an aggregation pipeline
   * @param {string} connectionUri - MongoDB connection string
   * @param {string} database - Database name
   * @param {string} collection - Collection name
   * @param {string} pipelineJson - MongoDB aggregation pipeline as JSON string
   * @returns {Promise<Object>} Query result
   */
  async executeAggregation(connectionUri, database, collection, pipelineJson) {
    const client = await this.getClient(connectionUri);
    const startTime = Date.now();

    try {
      let pipeline = [];
      if (pipelineJson && pipelineJson.trim()) {
        try {
          const parsed = parseExtendedJson(pipelineJson);
          pipeline = Array.isArray(parsed) ? parsed : [parsed];
        } catch (e) {
          return {
            success: false,
            error: `Invalid pipeline JSON: ${e.message}`,
            executionTime: Date.now() - startTime,
          };
        }
      }

      const db = client.db(database);
      const coll = db.collection(collection);

      // Execute aggregation
      const results = await coll.aggregate(pipeline).limit(1000).toArray();

      return {
        success: true,
        data: results,
        documentCount: results.length,
        executionTime: Date.now() - startTime,
      };
    } catch (error) {
      return {
        success: false,
        error: error.message,
        executionTime: Date.now() - startTime,
      };
    }
  }

  /**
   * List all databases on a MongoDB server
   * @param {string} connectionUri - MongoDB connection string
   * @returns {Promise<Array>} Array of database names
   */
  async listDatabases(connectionUri) {
    const client = await this.getClient(connectionUri);

    try {
      const result = await client.db('admin').admin().listDatabases();
      return result.databases
        .map(db => db.name)
        .filter(name => !['admin', 'config', 'local'].includes(name))
        .sort();
    } catch (error) {
      throw new Error(`Failed to list databases: ${error.message}`);
    }
  }

  /**
   * Close a cached client connection
   * @param {string} connectionUri - MongoDB connection string
   */
  async closeConnection(connectionUri) {
    this.connecting.delete(connectionUri);
    const client = this.clients.get(connectionUri);
    if (client) {
      this.clients.delete(connectionUri);
      await client.close();
    }
  }

  /**
   * Close all cached connections
   */
  async closeAll() {
    const open = [...this.clients.values()];
    this.clients.clear();
    this.connecting.clear();
    for (const client of open) {
      try {
        await client.close();
      } catch {
        // Ignore errors on close
      }
    }
  }
}

/**
 * Add the TLS settings of a stored Database connection to its URI, so every path
 * that only receives the URI (requests, introspection, pools) behaves the same.
 * Options already written in the URI win: the settings only fill what is missing.
 * @param {string} uri
 * @param {{ ssl?: boolean, sslRejectUnauthorized?: boolean, sslCAPath?: string, sslCertPath?: string, sslKeyPath?: string }} cfg
 */
function applyTlsToUri(uri, cfg) {
  if (typeof uri !== 'string' || !cfg || typeof cfg !== 'object') return uri;
  const wanted = [];
  const caPath = typeof cfg.sslCAPath === 'string' && cfg.sslCAPath.trim();
  const keyPath = (typeof cfg.sslKeyPath === 'string' && cfg.sslKeyPath.trim()) || (typeof cfg.sslCertPath === 'string' && cfg.sslCertPath.trim());
  // Certificate settings are only honoured by the driver when TLS is on: they imply it.
  if (cfg.ssl === true || cfg.sslRejectUnauthorized === false || caPath || keyPath) wanted.push(['tls', 'true']);
  if (cfg.sslRejectUnauthorized === false) wanted.push(['tlsAllowInvalidCertificates', 'true']);
  if (caPath) wanted.push(['tlsCAFile', caPath]);
  if (keyPath) wanted.push(['tlsCertificateKeyFile', keyPath]);
  if (!wanted.length) return uri;

  // Not parsed with URL (a replica-set URI is not a valid URL), and the existing query is kept
  // byte for byte: re-serialising it would encode any {{variable}} it still contains.
  const hash = uri.indexOf('#');
  const noHash = hash < 0 ? uri : uri.slice(0, hash);
  const q = noHash.indexOf('?');
  let base = q < 0 ? noHash : noHash.slice(0, q);
  const query = q < 0 ? '' : noHash.slice(q + 1);
  const keys = new Set(query.split('&').map(pair => pair.split('=')[0].toLowerCase()).filter(Boolean));
  // tls and ssl are the same option; tlsInsecure already covers invalid certificates.
  const present = (name) => keys.has(name.toLowerCase())
    || (name === 'tls' && keys.has('ssl'))
    || (name === 'tlsAllowInvalidCertificates' && keys.has('tlsinsecure'));
  const add = [];
  for (const [name, value] of wanted) {
    if (!present(name)) add.push(`${name}=${encodeURIComponent(value)}`);
  }
  if (!add.length) return uri;
  const authorityStart = base.indexOf('://');
  if (authorityStart >= 0 && base.indexOf('/', authorityStart + 3) < 0) base += '/';
  return `${base}?${query ? `${query}&` : ''}${add.join('&')}`;
}

// CA certificates from the app settings (Settings -> Requests): shared with the other database types (tls-utils).
function setCustomCAs(pem) {
  const next = typeof pem === 'string' ? pem : '';
  if (next === tlsUtils.getAppCAs()) return;
  tlsUtils.setAppCAs(next);
  // Cached clients keep the trust they were created with.
  engine.closeAll().catch(() => {});
}

/**
 * Driver option `ca` for a connection: the system trust and the CA certificates from the app
 * settings, like HTTP requests (see tls-utils caOption). A tlsCAFile in the URI wins.
 */
function mongoCaOptions(uri) {
  if (typeof uri === 'string' && /[?&]tlsCAFile=/i.test(uri)) return {};
  return tlsUtils.caOption();
}

// No effect since the driver 4, and refused by the driver 7. Many saved connection strings still have them.
// timeoutMS is applied by replyTimeout.
const LEGACY_URI_OPTIONS = new Set(['usenewurlparser', 'useunifiedtopology', 'timeoutms']);
const isLegacyOption = (pair) => LEGACY_URI_OPTIONS.has(pair.split('=')[0].toLowerCase());

/** The URI without the options the driver no longer knows; the rest is kept byte for byte. */
function dropLegacyUriOptions(uri) {
  if (typeof uri !== 'string') return uri;
  const q = uri.indexOf('?');
  if (q < 0) return uri;
  const pairs = uri.slice(q + 1).split('&');
  const kept = pairs.filter(pair => !isLegacyOption(pair));
  if (kept.length === pairs.length) return uri;
  return kept.length ? `${uri.slice(0, q)}?${kept.join('&')}` : uri.slice(0, q);
}

/**
 * The longest wait for a reply: the shortest of what the caller asks and of the URI (socketTimeoutMS, or timeoutMS,
 * which no longer has an effect in the driver).
 */
function replyTimeout(uri, asked) {
  const read = (name) => {
    const found = new RegExp(`[?&]${name}=(\\d{1,9})(?=&|#|$)`, 'i').exec(String(uri));
    return found ? Number(found[1]) : undefined;
  };
  const limits = [asked, read('socketTimeoutMS') ?? read('timeoutMS')].filter((ms) => ms > 0); // 0: no limit
  return limits.length ? { socketTimeoutMS: Math.min(...limits) } : {};
}

/**
 * The driver gives the position of the options it refuses, not their name: it can be a piece of a password that was not
 * encoded. Count the positions in the URI as the user wrote it, with the options dropped above.
 */
function refusedInOriginal(err, uri) {
  const at = /^(.*unsupported options, at position: )([\d, ]+)$/.exec((err && err.message) || '');
  if (!at) return err;
  const kept = [];
  uri.slice(uri.indexOf('?') + 1).split('&').filter(Boolean).forEach((pair, i) => { if (!isLegacyOption(pair)) kept.push(i + 1); });
  return new Error(at[1] + at[2].split(',').map((n) => kept[Number(n) - 1] || Number(n)).join(', '));
}

/** Every MongoClient of the app is created here: same trusted certificates, same accepted URIs, same time limit. */
function createClient(uri, options = {}) {
  const accepted = dropLegacyUriOptions(uri);
  try {
    return new (mongodb().MongoClient)(accepted, { ...mongoCaOptions(uri), ...options, ...replyTimeout(uri, options.socketTimeoutMS) });
  } catch (err) { throw accepted === uri ? err : refusedInOriginal(err, uri); }
}

// Export singleton instance
const engine = new MongoEngine();
engine.applyTlsToUri = applyTlsToUri;
engine.setCustomCAs = setCustomCAs;
engine.mongoCaOptions = mongoCaOptions;
engine.createClient = createClient;
module.exports = engine;
