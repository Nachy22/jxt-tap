module.exports = {
  __esModule: true,
  default: {
    getCurrentPosition: jest.fn(),
    watchPosition: jest.fn(),
    clearWatch: jest.fn(),
    stopObserving: jest.fn(),
    requestAuthorization: jest.fn((success) => success && success()),
    setRNConfiguration: jest.fn(),
  },
};
