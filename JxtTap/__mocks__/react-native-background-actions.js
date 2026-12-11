module.exports = {
  __esModule: true,
  default: {
    isRunning: jest.fn().mockReturnValue(false),
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    updateNotification: jest.fn().mockResolvedValue(undefined),
  },
};
