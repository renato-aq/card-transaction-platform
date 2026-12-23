import { textSummary } from 'https://jslib.k6.io/k6-summary/0.1.0/index.js';

// Builds a handleSummary that writes the run summary to load-tests/results/<scenario>-<timestamp>.json
// and keeps k6's text summary on the console.
export function summaryFor(scenario) {
  return function handleSummary(data) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    return {
      stdout: textSummary(data, { indent: ' ', enableColors: false }),
      [`/load-tests/results/${scenario}-${timestamp}.json`]: JSON.stringify(data, null, 2),
    };
  };
}
