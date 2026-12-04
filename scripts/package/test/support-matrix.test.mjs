import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('support matrix and CEP manifest declare the same target host versions', () => {
  const matrix = JSON.parse(fs.readFileSync('packaging/support-matrix.json', 'utf8'));
  const manifest = fs.readFileSync('plugin/CSXS/manifest.xml', 'utf8');
  assert.deepEqual(matrix, {
    schemaVersion: 1,
    platforms: {
      'macos-arm64': {
        minOsVersion: '14.0', arch: 'arm64', rosetta: false,
      },
      'windows-x64': {
        minOsVersion: '11.0.26100', arch: 'x64',
      },
    },
    afterEffects: {
      // #215 code side widened the promise to the AE 2023 baseline together
      // with the helper major gate and identity policy majors.
      majors: [23, 24, 25, 26, 27],
      manifestRange: '[23.0,27.9]',
    },
  });
  const schema = JSON.parse(fs.readFileSync('packaging/schemas/support-matrix.schema.json', 'utf8'));
  const constraints = schema.properties.afterEffects.properties;
  assert.deepEqual(constraints.majors.const, matrix.afterEffects.majors);
  assert.equal(constraints.manifestRange.const, matrix.afterEffects.manifestRange);
  const hostList = manifest.match(/<HostList\b[^>]*>([\s\S]*?)<\/HostList>/);
  assert.ok(hostList, 'manifest must contain a HostList');
  assert.equal(
    hostList[1].trim(),
    '<Host Name="AEFT" Version="[23.0,27.9]" />',
    'HostList must contain only the supported AE host range',
  );
});
