/** Unit tests run anywhere. Files named *.emulator.test.ts need DynamoDB Local
 *  (DYNAMODB_ENDPOINT); without it they are skipped, and the skip is reported. */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/e1', '<rootDir>/j1', '<rootDir>/p1', '<rootDir>/e5'],
  testTimeout: 30000,
};
