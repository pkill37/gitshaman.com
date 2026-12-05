import { defineConfig, devices } from '@playwright/test';
import { firefoxLaunchOptions } from '../../scripts/firefox-launch-options';

export default defineConfig({
  testDir: './tests',
  outputDir: '../../out/extension-test-results',
  reporter: 'list',
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'], launchOptions: firefoxLaunchOptions() },
    },
  ],
});
