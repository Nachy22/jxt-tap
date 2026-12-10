process.env.DATABASE_URL ||= 'postgres://localhost/jxttap_test';

const test = require('node:test');
const assert = require('node:assert/strict');
const congestion = require('../src/services/congestion');
const network = require('../src/services/network');

test('moderate/severe congestion has separate raise and clear thresholds', () => {
  let result = congestion.nextCongestionState({ previousState: 'cleared', ratio: 0.54, quorumOrSustained: true });
  assert.deepEqual(result, { state: 'active', severity: 'moderate' });

  result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'moderate', ratio: 0.6, quorumOrSustained: true });
  assert.equal(result.state, 'active');

  result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'moderate', ratio: 0.69, quorumOrSustained: true });
  assert.equal(result.state, 'active');

  result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'moderate', ratio: congestion.CLEAR_RATIO, quorumOrSustained: true });
  assert.equal(result.state, 'cleared');
});

test('hysteresis test: noisy ratio crossings do not flap', () => {
  let state = { state: 'active', severity: 'moderate' };
  const noisyRatios = [0.56, 0.53, 0.58, 0.52, 0.57, 0.54, 0.59, 0.53, 0.69, 0.56, 0.68];
  const states = [];
  for (const ratio of noisyRatios) {
    state = congestion.nextCongestionState({
      previousState: state.state,
      previousSeverity: state.severity,
      ratio,
      quorumOrSustained: true,
    });
    states.push(state.state);
  }
  assert.equal(states[0], 'active');
  assert.equal(states.slice(1).includes('cleared'), false);

  state = congestion.nextCongestionState({ ...state, ratio: 0.8, quorumOrSustained: true });
  assert.equal(state.state, 'cleared');
});

test('severity escalates, de-escalates, then clears', () => {
  let result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'moderate', ratio: 0.3, quorumOrSustained: true });
  assert.equal(result.severity, 'severe');

  result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'severe', ratio: 0.55, quorumOrSustained: true });
  assert.equal(result.severity, 'moderate');

  result = congestion.nextCongestionState({ previousState: 'active', previousSeverity: 'moderate', ratio: 0.7, quorumOrSustained: true });
  assert.equal(result.state, 'cleared');
});

test('quorum can be replaced by sustained slowdown', () => {
  const result = congestion.nextCongestionState({ previousState: 'cleared', ratio: 0.3, quorumOrSustained: true });
  assert.equal(result.state, 'active');
  const noQuorum = congestion.nextCongestionState({ previousState: 'cleared', ratio: 0.3, quorumOrSustained: false });
  assert.equal(noQuorum.state, 'cleared');
});

test('SMS is single-segment GSM-7 ASCII and includes delay + ETA', () => {
  const message = congestion.congestionSmsMessage({
    where: 'Bole-Megenagna',
    severity: 'severe',
    estimatedDelayMin: 12,
    nextStopEtaMin: 8,
  });
  assert.ok(message.length <= 160);
  assert.equal(/[^\x20-\x7E]/.test(message), false);
  assert.ok(message.includes('~12m delay'));
  assert.ok(message.includes('Next stop ETA +8m'));
  assert.ok(message.includes('Bole-Megenagna'));
  assert.equal(congestion.gsm7('Amharic አማርኛ — test'), 'Amharic   test');
});

test('stop geofence check finds pings inside a GTFS-style stop', () => {
  network.load();
  const route = network.getRoute('R1');
  assert.ok(route?.stops.length);
  const stop = route.stops[0];
  assert.equal(congestion.nearAnyStop('R1', stop.lat, stop.lng), true);
});
