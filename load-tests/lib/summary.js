import { textSummary } from 'https://jslib.k6.io/k6-summary/0.1.0/index.js';

// Builds a handleSummary that writes the run summary to load-tests/results/<scenario>-<timestamp>.json
// and keeps k6's text summary on the console. `report(data)`, if given, returns extra text printed after it.
export function summaryFor(scenario, report) {
  return function handleSummary(data) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const text = textSummary(data, { indent: ' ', enableColors: false });
    return {
      stdout: report ? `${text}\n\n${report(data)}\n` : text,
      [`/load-tests/results/${scenario}-${timestamp}.json`]: JSON.stringify(data, null, 2),
    };
  };
}
