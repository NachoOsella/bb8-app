import tseslint from 'typescript-eslint';

const layers = [
  'shared', 'protocol', 'transport', 'sim', 'controller',
  'brain', 'expression', 'recorder', 'runtime', 'ui',
];
// Match sibling layers in normalized relative paths or src-rooted specifiers.
const source = String.raw`^(?:(?:\.\./)+(?:src/)?|(?:\./|@/)?src/|@/)`;
const testingTransport = `${source}transport/testing(?:/|$)`;
const concreteTransport = `${source}transport(?:$|/(?!BleTransport(?:\\.[cm]?[jt]s)?$|testing/))`;
const external = String.raw`^(?!\.{1,2}/|src/|@/|bun:test$)`;
const bleLibrary = '^react-native-ble(?:-|$)';
const parentOtherThanShared = String.raw`^(?:\.\./)+(?!\.\./|shared(?:/|$))`;

function onlyLayers(...allowed) {
  const forbidden = layers.filter((layer) => !allowed.includes(layer));
  return `${source}(?:${forbidden.join('|')})(?:/|$)`;
}

function restrict(...patterns) {
  return ['error', { patterns: patterns.map((regex) => ({ regex })) }];
}

function boundary(folder, ...patterns) {
  return {
    files: [`src/${folder}/**/*.{ts,tsx}`],
    rules: { 'no-restricted-imports': restrict(testingTransport, ...patterns) },
  };
}

const controller = [onlyLayers('controller', 'shared', 'protocol', 'transport'), concreteTransport, external];

export default [
  { ignores: ['.expo/', 'android/', 'ios/', 'dist/', 'coverage/'] },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    rules: { 'no-restricted-imports': restrict(testingTransport) },
  },
  {
    files: ['src/{protocol,brain}/**/*.{ts,tsx}'],
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: { '@typescript-eslint/no-explicit-any': 'error' },
  },
  boundary('shared', onlyLayers('shared'), external),
  boundary('protocol', onlyLayers('protocol', 'shared'), external),
  boundary('transport', onlyLayers('transport', 'shared'), String.raw`^(?:\.\.?/)+testing(?:/|$)`),
  {
    files: ['src/transport/testing/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': restrict(
        onlyLayers('transport', 'shared', 'protocol', 'sim'),
        external,
        String.raw`^\.\./(?!(?:\.\./|BleTransport(?:\.[cm]?[jt]s)?$))`,
        `${source}transport(?:$|/(?!testing/|BleTransport(?:\\.[cm]?[jt]s)?$))`,
      ),
    },
  },
  boundary('sim', onlyLayers('sim', 'shared', 'protocol'), external),
  boundary('controller', ...controller),
  {
    files: ['src/controller/**/*.test.ts'],
    rules: { 'no-restricted-imports': restrict(...controller) },
  },
  boundary('brain', onlyLayers('brain', 'shared'), external),
  boundary('brain/ml', onlyLayers('shared'), external, parentOtherThanShared),
  boundary('brain/map/predicted', onlyLayers('shared'), external, parentOtherThanShared),
  boundary('expression', onlyLayers('expression', 'shared'), external),
  boundary('recorder', onlyLayers('recorder', 'shared'), external),
  boundary('runtime', `${source}(?:ui|sim)(?:/|$)`),
  boundary('ui', onlyLayers('ui', 'runtime', 'shared'), bleLibrary),
];
