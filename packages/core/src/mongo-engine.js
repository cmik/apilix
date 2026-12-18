/**
 * MongoDB Query Execution Engine
 * Handles connection management, collection discovery, and query execution
 */

// Loaded on first use (large driver).
const mongodb = () => require('mongodb');
const { parseExtendedJson } = require('./mongo-json');
const { getSystemCAs } = require('./tls-utils');

class MongoEngine {
  constructor() {
    this.clients = new Map(); // connectionId -> MongoClient
  }

  /**
   * Test a MongoDB connection
   * @param {string} connectionUri - MongoDB connection string
   * @returns {Promise<boolean>} true if connection succeeds
   */
  async testConnection(connectionUri) {
    const client = new (mongodb().MongoClient)(connectionUri, {
      ...mongoCaOptions(connectionUri),
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
    });

    try {
      await client.connect();
      await client.db('admin').command({ ping: 1 });
      await client.close();
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * Get or create a cached MongoDB client
   * @param {string} connectionUri - MongoDB connection string
   * @returns {Promise<MongoClient>}
   */
  async getClient(connectionUri) {
    if (this.clients.has(connectionUri)) {
      return this.clients.get(connectionUri);
    }

    const client = new (mongodb().MongoClient)(connectionUri, {
      ...mongoCaOptions(connectionUri),
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
      maxPoolSize: 5,
    });

    try {
      await client.connect();
      this.clients.set(connectionUri, client);
      return client;
    } catch (error) {
      throw new Error(`Failed to connect to MongoDB: ${error.message}`);
    }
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
            const stats = await db.collection(col.name).stats();
            return {
              name: col.name,
              count: stats.count || 0,
              avgSize: stats.avgObjSize || 0,
              totalSize: stats.size || 0,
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
    const client = this.clients.get(connectionUri);
    if (client) {
      await client.close();
      this.clients.delete(connectionUri);
    }
  }

  /**
   * Close all cached connections
   */
  async closeAll() {
    for (const [, client] of this.clients) {
      try {
        await client.close();
      } catch {
        // Ignore errors on close
      }
    }
    this.clients.clear();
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

// CA certificates from the app settings (Settings -> Requests), shared by every Mongo connection.
let customCAs = '';
function setCustomCAs(pem) {
  const next = typeof pem === 'string' ? pem : '';
  if (next === customCAs) return;
  customCAs = next;
  // Cached clients keep the trust they were created with.
  engine.closeAll().catch(() => {});
}

/** Certificates from the file named by NODE_EXTRA_CA_CERTS: an explicit `ca` replaces what Node adds from it. */
function extraCaFromEnv() {
  const file = process.env.NODE_EXTRA_CA_CERTS;
  if (!file) return '';
  try { return require('fs').readFileSync(file, 'utf8'); } catch { return ''; }
}

/**
 * Driver option `ca` for a connection: the system trust (Node's bundle plus, on Windows, the
 * certificate store) and the CA certificates from the app settings, like HTTP requests.
 * Nothing is added on other systems without custom CAs, and a tlsCAFile in the URI wins.
 */
function mongoCaOptions(uri) {
  if (typeof uri === 'string' && /[?&]tlsCAFile=/i.test(uri)) return {};
  if (!customCAs && process.platform !== 'win32') return {};
  const extra = extraCaFromEnv();
  return { ca: [...getSystemCAs(), ...(extra ? [extra] : []), ...(customCAs ? [customCAs] : [])] };
}

// Export singleton instance
const engine = new MongoEngine();
engine.applyTlsToUri = applyTlsToUri;
engine.setCustomCAs = setCustomCAs;
engine.mongoCaOptions = mongoCaOptions;
module.exports = engine;
