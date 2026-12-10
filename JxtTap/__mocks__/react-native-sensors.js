const accelerometer = {
  subscribe: jest.fn(() => ({ unsubscribe: jest.fn() })),
};

module.exports = {
  __esModule: true,
  accelerometer,
  setUpdateIntervalForType: jest.fn(),
};
