'use strict';

/**
 * @apilix/core — public API barrel
 *
 * All public exports from the core package are re-exported here.
 * Consumers can import from the package root or from a specific module.
 */

const requestEngine = require('./request-engine');
const scriptRuntime = require('./script-runtime');
const collectionRunner = require('./collection-runner');
const oauth = require('./oauth');
const oauthRenewal = require('./oauth-renewal');
const tlsUtils = require('./tls-utils');
const tlsTrust = require('./tls-trust');
const runnerReporters = require('./runner-reporters');
const variableResolver = require('./variable-resolver');
const domainAllowlist = require('./domain-allowlist');
const docs = require('./docs');
const schemaInference = require('./schema-inference');
const schemaValidator = require('./schema-validator');
const schemaGuard = require('./schema-guard');
const schemaLink = require('./schema-link');
const openapiMock = require('./openapi-mock');
const xmlObject = require('./xml-object');
const loadRunner = require('./load-runner');
// the gRPC libraries load on first use, not at every start of the CLI / server
const grpcEngine = {
  reflectGrpc: (...a) => require('./grpc-reflection').reflect(...a),
  callGrpc: (...a) => require('./grpc-engine').callGrpc(...a),
  loadProto: (...a) => require('./grpc-engine').loadProto(...a),
  listServices: (...a) => require('./grpc-engine').listServices(...a),
  exampleMessage: (...a) => require('./grpc-engine').exampleMessage(...a),
  get GrpcError() { return require('./grpc-engine').GrpcError; },
};
const loadReportHtml = require('./load-report-html');
const runDiff = require('./run-diff');
const runFlaky = require('./run-flaky');
const assertions = require('./assertions');
const assertionConvert = require('./assertion-convert');
const openapiCoverage = require('./openapi-coverage');
const openapiCoverageHtml = require('./openapi-coverage-html');
const openapiDiff = require('./openapi-diff');
const openapiConformance = require('./openapi-conformance');
const budgets = require('./budgets');
const runPresets = require('./run-presets');
const flowModel = require('./flow-model');
const flowRunner = require('./flow-runner');
const flowData = require('./flow-data');
const flowDataRunner = require('./flow-data-runner');
const runTags = require('./run-tags');
const runReportHtml = require('./run-report-html');
const inheritAuth = require('./inherit-auth');

module.exports = {
  // certificate checks
  checksCertificate: tlsTrust.checksCertificate,
  certificateError: tlsTrust.certificateError,
  buildAgentExtra: requestEngine.buildAgentExtra,
  redirectingConnections: require('./connections').redirectingConnections,
  readCaFile: tlsUtils.readCaFile,

  // request engine
  executeRequest: requestEngine.executeRequest,
  flattenItems: requestEngine.flattenItems,
  flattenItemsWithScripts: requestEngine.flattenItemsWithScripts,
  setExecutorConfig: requestEngine.setExecutorConfig,
  buildBody: requestEngine.buildBody,
  buildProxyOption: requestEngine.buildProxyOption,
  applyAuth: requestEngine.applyAuth,
  resolveHeaderPairs: requestEngine.resolveHeaderPairs,
  resolveParamPairs: requestEngine.resolveParamPairs,
  executeMongoTest: requestEngine.executeMongoTest,
  executeMongoIntrospect: requestEngine.executeMongoIntrospect,

  // script runtime
  runScript: scriptRuntime.runScript,
  createSandbox: require('./sandbox/host').createSandbox,

  // collection runner
  InputError: collectionRunner.InputError,
  prepareCollectionRun: collectionRunner.prepareCollectionRun,
  executePreparedCollectionRun: collectionRunner.executePreparedCollectionRun,
  isResultFailed: collectionRunner.isResultFailed,
  collectFailedPairs: collectionRunner.collectFailedPairs,
  diffRuns: runDiff.diffRuns,
  analyzeFlakiness: runFlaky.analyzeFlakiness,
  prepareFlowRun: flowRunner.prepareFlowRun,
  executePreparedFlowRun: flowRunner.executePreparedFlowRun,
  readFlowData: flowData.readFlowData,
  executeFlowDataRun: flowDataRunner.executeFlowDataRun,
  checkFlow: flowModel.checkFlow,
  findFlow: flowModel.findFlow,
  readFlows: flowModel.readFlows,
  evaluateAssertions: assertions.evaluateAssertions,
  sanitizeAssertions: assertions.sanitizeAssertions,
  convertScript: assertionConvert.convertScript,
  analyzeCoverage: openapiCoverage.analyzeCoverage,
  buildCoverageHtml: openapiCoverageHtml.buildCoverageHtml,
  diffSpecs: openapiDiff.diffSpecs,
  checkConformance: openapiConformance.checkConformance,
  compactRun: runFlaky.compactRun,
  normalizeBudgets: budgets.normalizeBudgets,
  applyInheritedAuth: inheritAuth.applyInheritedAuth,
  readPresets: runPresets.readPresets,
  sanitizePreset: runPresets.sanitizePreset,
  findPreset: runPresets.findPreset,
  parseTagFilter: runTags.parseTagFilter,
  hasTagFilter: runTags.hasTagFilter,
  selectRequestsByTags: runTags.selectRequestsByTags,
  listTags: runTags.listTags,
  evaluateBudgets: budgets.evaluateBudgets,
  BudgetError: budgets.BudgetError,

  // oauth
  generatePKCEVerifier: oauth.generatePKCEVerifier,
  generatePKCEChallenge: oauth.generatePKCEChallenge,
  verifyPKCEChallenge: oauth.verifyPKCEChallenge,
  refreshOAuth2Token: oauth.refreshOAuth2Token,
  exchangeAuthorizationCodeForToken: oauth.exchangeAuthorizationCodeForToken,
  validateOAuth2Config: oauth.validateOAuth2Config,
  renewOAuth2Token: oauthRenewal.renewOAuth2Token,
  latestOAuth2Tokens: oauthRenewal.latestOAuth2Tokens,

  // TLS utils
  getSystemCAs: tlsUtils.getSystemCAs,
  makeHttpsAgent: tlsUtils.makeHttpsAgent,
  dbTlsOptions: tlsUtils.dbTlsOptions,
  mysqlKeyOptions: tlsUtils.mysqlKeyOptions,

  // runner reporters
  summarizeRun: runnerReporters.summarizeRun,
  buildJsonReport: runnerReporters.buildJsonReport,
  buildJUnitReport: runnerReporters.buildJUnitReport,
  buildFlowJUnitReport: runnerReporters.buildFlowJUnitReport,
  buildHtmlReport: runReportHtml.buildHtmlReport,
  redactReport: runReportHtml.redactReport,

  // variable resolver — single canonical export
  resolveVariables: variableResolver.resolveVariables,

  // allowed domains
  normalizePattern: domainAllowlist.normalizePattern,
  isDomainAllowed: domainAllowlist.isDomainAllowed,
  checkDomain: domainAllowlist.checkDomain,

  // response schemas
  inferSchema: schemaInference.inferSchema,
  inferFromSamples: schemaInference.inferFromSamples,
  mergeSchemas: schemaInference.mergeSchemas,
  validateAgainstSchema: schemaValidator.validateAgainstSchema,
  createSchemaValidator: schemaValidator.createSchemaValidator,
  validateWithTimeout: schemaGuard.validateWithTimeout,
  setSchemaValidationTimeoutMs: schemaGuard.setSchemaValidationTimeoutMs,
  getSchemaTimeoutWarning: schemaGuard.getTimeoutWarning,
  getSchemaValidationTimeoutMs: schemaGuard.getSchemaValidationTimeoutMs,
  createSchemaChecker: schemaLink.createSchemaChecker,
  buildMockRoutes: openapiMock.buildMockRoutes,
  callGrpc: grpcEngine.callGrpc,
  loadGrpcProto: grpcEngine.loadProto,
  listGrpcServices: grpcEngine.listServices,
  grpcExampleMessage: grpcEngine.exampleMessage,
  get GrpcError() { return grpcEngine.GrpcError; },
  runLoad: loadRunner.runLoad,
  selectLoadItems: loadRunner.selectItems,
  buildLoadProfile: loadRunner.buildProfile,
  parseLoadDuration: loadRunner.parseDuration,
  classifyLoadHost: loadRunner.classifyHost,
  evaluateLoadThresholds: loadRunner.evaluateLoadThresholds,
  LoadInputError: loadRunner.LoadInputError,
  LoadGuardError: loadRunner.LoadGuardError,
  buildLoadReportHtml: loadReportHtml.buildLoadReportHtml,
  xmlToObject: xmlObject.xmlToObject,
  looksLikeXml: xmlObject.looksLikeXml,
  widenInferredSchema: xmlObject.widenInferredSchema,
  schemaStatus: schemaLink.schemaStatus,

  // API documentation export
  generateDocs: docs.generateDocs,
  generateFlowDocs: docs.generateFlowDocs,
  buildDocModel: docs.buildDocModel,
};
