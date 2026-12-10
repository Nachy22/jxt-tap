/**
 * @format
 */

import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';
import { isVerticalAccelerationSpike } from '../src/services/TrackingService';

test('renders correctly', async () => {
  let renderer!: ReactTestRenderer.ReactTestRenderer;

  await ReactTestRenderer.act(async () => {
    renderer = ReactTestRenderer.create(<App />);
  });

  await ReactTestRenderer.act(async () => {
    renderer.unmount();
  });
});

test('vertical acceleration detector rejects synthetic smooth road and flags bumps', () => {
  let falsePositives = 0;
  const smoothRoadSamples = 1000;
  for (let i = 0; i < smoothRoadSamples; i += 1) {
    const z = 9.80665 + Math.sin(i * 0.07) * 0.05;
    if (isVerticalAccelerationSpike({ x: 0.02, y: 0.03, z })) falsePositives += 1;
  }
  const falsePositiveRate = falsePositives / smoothRoadSamples;
  expect(falsePositiveRate).toBe(0);
  expect(isVerticalAccelerationSpike({ x: 0, y: 0, z: 12.5 })).toBe(true);
});
