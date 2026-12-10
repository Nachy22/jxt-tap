module.exports = {
  preset: '@react-native/jest-preset',
  moduleNameMapper: {
    '\\.(png|jpg|jpeg|gif|webp)$': '<rootDir>/__mocks__/fileMock.js',
  },
  transformIgnorePatterns: [
    'node_modules/(?!(react-native|react-native-nfc-manager|react-native-background-actions|@react-native|@react-navigation)/)',
  ],
};
