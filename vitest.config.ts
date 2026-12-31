import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // 覆盖率只做基线看趋势：不设阈值卡构建，避免把现有大模块变成红灯。
    // 报告第 22 条指出的问题就是「改了多少、被测到多少」两个数都没有。
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'html'],
      reportsDirectory: 'coverage',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/**/fixtures/**'],
    },
  },
});
