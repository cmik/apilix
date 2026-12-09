'use strict';

// Performance budgets for a run: a ceiling on each response time (`maxMs`) and on the 95th
// percentile of all response times (`p95Ms`). Pure functions, no Node API.

const MAX_BUDGET_MS = 3600000;

class BudgetError extends Error {}

function normalizeLimit(value, label) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : (/^\d+(\.\d+)?$/.test(String(value).trim()) ? Number(value) : NaN);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_BUDGET_MS) {
    throw new BudgetError(`"${label}" must be a number of milliseconds between 1 and ${MAX_BUDGET_MS}`);
  }
  return n;
}

/** Validate `{ maxMs?, p95Ms? }`. Returns undefined when no budget is set. Throws BudgetError. */
function normalizeBudgets(budgets) {
  if (budgets === undefined || budgets === null) return undefined;
  if (typeof budgets !== 'object' || Array.isArray(budgets)) throw new BudgetError('"budgets" must be an object');
  const maxMs = normalizeLimit(budgets.maxMs, 'budgets.maxMs');
  const p95Ms = normalizeLimit(budgets.p95Ms, 'budgets.p95Ms');
  if (maxMs === undefined && p95Ms === undefined) return undefined;
  return { ...(maxMs !== undefined ? { maxMs } : {}), ...(p95Ms !== undefined ? { p95Ms } : {}) };
}

function budgetTestName(maxMs) {
  return `Budget: response time <= ${maxMs} ms`;
}

/**
 * The synthetic test added to a request result, or null when there is nothing to judge
 * (the request failed to get a response, or no time was measured).
 */
function buildBudgetTest(result, maxMs) {
  if (!maxMs || !result || result.error || typeof result.responseTime !== 'number') return null;
  const name = budgetTestName(maxMs);
  if (result.responseTime <= maxMs) return { name, passed: true, error: null, synthetic: true, budget: true };
  return {
    name,
    passed: false,
    error: `Response time ${Math.round(result.responseTime)} ms exceeds the budget of ${maxMs} ms`,
    synthetic: true,
    budget: true,
  };
}

/** Nearest-rank percentile (p in 0..100) of a list of numbers; undefined for an empty list. */
function percentile(values, p) {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1];
}

/** Response times of every request that got a response (errors excluded), child requests excluded. */
function responseTimes(iterations) {
  const times = [];
  for (const iteration of iterations || []) {
    for (const result of iteration.results || []) {
      if (!result.error && typeof result.responseTime === 'number') times.push(result.responseTime);
    }
  }
  return times;
}

/**
 * Judge a finished run. `maxMs` breaches are read from the synthetic budget tests already in the
 * results; the p95 is computed here.
 * Returns { maxMs, p95Ms, p95ValueMs, maxBreaches, p95Breached }.
 */
function evaluateBudgets(iterations, budgets) {
  const b = budgets || {};
  const maxBreaches = [];
  for (const iteration of iterations || []) {
    for (const result of iteration.results || []) {
      const failedBudget = (result.testResults || []).find(t => t && t.budget && t.passed === false);
      if (failedBudget) {
        maxBreaches.push({ iteration: iteration.iteration, name: result.name, method: result.method, responseTime: result.responseTime, limitMs: b.maxMs });
      }
    }
  }
  const p95ValueMs = b.p95Ms !== undefined ? percentile(responseTimes(iterations), 95) : undefined;
  return {
    ...(b.maxMs !== undefined ? { maxMs: b.maxMs } : {}),
    ...(b.p95Ms !== undefined ? { p95Ms: b.p95Ms } : {}),
    p95ValueMs,
    maxBreaches,
    p95Breached: b.p95Ms !== undefined && p95ValueMs !== undefined && p95ValueMs > b.p95Ms,
  };
}

module.exports = { BudgetError, normalizeBudgets, buildBudgetTest, budgetTestName, percentile, responseTimes, evaluateBudgets };
