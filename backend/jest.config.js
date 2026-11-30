module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  setupFilesAfterEnv: ['<rootDir>/tests/setup/memoryIsolation.cjs'],
  roots: ['<rootDir>/src', '<rootDir>/tests'],
  // __tests__ also contains imported helpers; select actual suite filenames.
  testMatch: [
    '**/?(*.)+(spec|test|eval).ts'
  ],
  // Exclude CLI command files that happen to contain "test" in their name
  testPathIgnorePatterns: [
    '/node_modules/',
    '/src/cli/commands/',
  ],
  // tsconfig.json sets isolatedModules, so ts-jest transpiles each file
  // without a per-file type check; `npm run typecheck` checks src and tests
  // as one program instead.
  transform: {
    '^.+\.ts$': 'ts-jest',
  },
  moduleNameMapper: {
    '^@anthropic-ai/claude-agent-sdk$': '<rootDir>/src/agentRuntime/engines/claude/__mocks__/claude-agent-sdk.ts',
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/index.ts',
  ],
  coverageDirectory: 'coverage',
  verbose: true,
  // Skill eval tests need longer timeout due to trace loading
  testTimeout: 60000,
  // Run skill-eval tests in band to avoid port conflicts
  maxWorkers: 1,
};
