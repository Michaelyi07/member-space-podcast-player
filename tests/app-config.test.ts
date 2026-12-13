/**
 * Scope sentence: "configure requiredBackgroundModes in app.json to include audio".
 * Asserted against the actual configuration file in the repository.
 */
import * as fs from 'fs';
import * as path from 'path';

const appJsonPath = path.join(__dirname, '..', 'miniprogram', 'app.json');

describe('app.json background audio configuration', () => {
  test('requiredBackgroundModes includes "audio"', () => {
    const raw = fs.readFileSync(appJsonPath, 'utf-8');
    const config = JSON.parse(raw) as { requiredBackgroundModes?: string[] };
    expect(Array.isArray(config.requiredBackgroundModes)).toBe(true);
    expect(config.requiredBackgroundModes).toContain('audio');
  });

  test('the referenced page entry exists in the repository', () => {
    const config = JSON.parse(fs.readFileSync(appJsonPath, 'utf-8')) as { pages: string[] };
    for (const page of config.pages) {
      const tsPath = path.join(__dirname, '..', 'miniprogram', `${page}.ts`);
      const wxmlPath = path.join(__dirname, '..', 'miniprogram', `${page}.wxml`);
      expect(fs.existsSync(tsPath)).toBe(true);
      expect(fs.existsSync(wxmlPath)).toBe(true);
    }
  });
});
