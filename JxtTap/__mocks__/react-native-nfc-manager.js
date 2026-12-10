module.exports = {
  __esModule: true,
  default: {
    isSupported: jest.fn().mockResolvedValue(false),
    start: jest.fn().mockResolvedValue(undefined),
    requestTechnology: jest.fn().mockResolvedValue(undefined),
    getTag: jest.fn().mockResolvedValue(null),
    cancelTechnologyRequest: jest.fn().mockResolvedValue(undefined),
  },
  NfcTech: { Ndef: 'Ndef', NfcA: 'NfcA', IsoDep: 'IsoDep' },
  TagEvent: {},
};
