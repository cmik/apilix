'use strict';

const { createProvider } = require('./provider');
const { AiError, httpStatusFor } = require('./errors');
const { buildPreviewContext, buildShapeSchema } = require('./context');
const { redactContext, scrubSecretValues, redactScript } = require('./redact');
const { estimateTokens } = require('./budget');
const { getPrompt, isValidLanguage } = require('./prompts');
const { validateOutput } = require('./validate');
const { describeDocs, collectEntries } = require('./doc-describe');
const { suggestAssertions } = require('./assert-suggest');
const { explainFailure, describeExplainEvidence } = require('./explain-failure');
const { generateRequest } = require('./nl-generate');
const { scriptAssist, describeScriptAssist } = require('./script-assist');
const { convertPmToApx } = require('./script-convert');
const { summarizeRun, describeRunSummary } = require('./summarize-run');
const { dryRunScript } = require('./dry-run');
const { screenScript } = require('./script-screen');
const { generateData, describeDataGen } = require('./data-gen');
const { FLOW_RULES, buildFlowPrompt, runFlowPrompt } = require('./flow-prompt');
const { importDocs, describeImportDocs, endpointKey } = require('./import-docs');

module.exports = {
  createProvider,
  AiError,
  httpStatusFor,
  buildPreviewContext,
  buildShapeSchema,
  redactContext,
  scrubSecretValues,
  redactScript,
  estimateTokens,
  getPrompt,
  isValidLanguage,
  validateOutput,
  describeDocs,
  collectEntries,
  suggestAssertions,
  explainFailure,
  describeExplainEvidence,
  generateRequest,
  scriptAssist,
  describeScriptAssist,
  convertPmToApx,
  summarizeRun,
  describeRunSummary,
  dryRunScript,
  screenScript,
  generateData,
  describeDataGen,
  FLOW_RULES,
  buildFlowPrompt,
  runFlowPrompt,
  importDocs,
  describeImportDocs,
  endpointKey,
};
